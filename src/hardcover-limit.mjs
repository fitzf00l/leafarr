// Hardcover rate budget: a token bucket where each top-level GraphQL field costs one token
import { cancelled, isBackground, onPromote } from './util.mjs';

const DEFAULTS = {
  burst: 5,
  perMinute: 60,
  // Background work uses at most two thirds of the per-minute rate and leaves most of the burst free.
  backgroundShare: 2 / 3,
  reserveShare: 0.6,
  backoffBase: 2000,
  backoffMax: 60e3,
  maxRetries: 8,
  // A longer Retry-After means the daily limit, which is not worth waiting out.
  maxRetryAfter: 5 * 60e3,
  enabled: true,
};

let conf = { ...DEFAULTS };
let budget;
const sleepers = new Set();

export function resetHardcoverLimit(overrides = {}) {
  conf = { ...DEFAULTS, ...overrides };
  budget = {
    owner: '',
    burst: conf.burst,
    perMinute: conf.perMinute,
    tokens: conf.burst,
    at: Date.now(),
    nextBackground: 0,
    blockedUntil: 0,
    dailyEmptyUntil: 0,
    strikes: 0,
    gaveUpUntil: 0,
  };
}

resetHardcoverLimit(process.env.HARDCOVER_PACING === 'off' ? { enabled: false } : {});

const refillMs = () => 60e3 / budget.perMinute;
const spacing = () => refillMs() / conf.backgroundShare;
const reserve = () => Math.max(0, Math.min(budget.burst - 1, Math.round(budget.burst * conf.reserveShare)));

function refill(now = Date.now()) {
  budget.tokens = Math.min(budget.burst, budget.tokens + Math.max(0, now - budget.at) / refillMs());
  budget.at = now;
}

export function useOwner(owner) {
  if (budget.owner === owner) return;
  const known = budget.owner;
  if (known) resetHardcoverLimit(conf);
  budget.owner = owner;
}

export const dailyExhausted = () => conf.enabled && Date.now() < budget.dailyEmptyUntil;
// True for a while after background retries ran out, so other background work does not repeat them all.
export const gaveUp = () => conf.enabled && Date.now() < budget.gaveUpUntil;
// Let a scan the user just started try again.
export function forgive() {
  if (!budget.gaveUpUntil) return;
  budget.gaveUpUntil = 0;
  budget.strikes = 0;
}
export const backoffUntil = () => (Date.now() < budget.blockedUntil ? budget.blockedUntil : 0);

// Milliseconds a background request has to wait before it may be sent.
export function backgroundWait(now = Date.now()) {
  if (!conf.enabled) return 0;
  refill(now);
  const need = 1 + reserve();
  const forTokens = budget.tokens >= need ? 0 : Math.ceil((need - budget.tokens) * refillMs());
  return Math.max(forTokens, budget.nextBackground - now, budget.blockedUntil - now, 0);
}

export function spend(background) {
  if (!conf.enabled) return;
  const now = Date.now();
  refill(now);
  budget.tokens = Math.max(0, budget.tokens - 1);
  // Interactive calls often come in chains, so background work also waits after those.
  budget.nextBackground = Math.max(budget.nextBackground, now + (background ? spacing() : refillMs()));
}

export function parseRateLimit(header) {
  const out = [];
  for (const part of String(header || '').split(',')) {
    const [name, ...params] = part.split(';').map((x) => x.trim());
    if (!name) continue;
    const entry = { name: name.replace(/^"|"$/g, '') };
    for (const p of params) {
      const [k, v] = p.split('=');
      if (k && v !== undefined && Number.isFinite(Number(v))) entry[k.trim()] = Number(v);
    }
    out.push(entry);
  }
  return out;
}

const isDaily = (e) => /daily/i.test(e.name) || e.w >= 3600;

export function observe(headers) {
  if (!conf.enabled || !headers?.get) return;
  const now = Date.now();
  refill(now);
  const policy = parseRateLimit(headers.get('ratelimit-policy')).find((e) => !isDaily(e));
  if (policy?.burst > 0) budget.burst = policy.burst;
  if (policy?.q > 0 && policy?.w > 0) budget.perMinute = (policy.q * 60) / policy.w;
  budget.tokens = Math.min(budget.tokens, budget.burst);

  const state = parseRateLimit(headers.get('ratelimit'));
  const daily = state.find(isDaily);
  const minute = state.find((e) => !isDaily(e));
  // The per-minute count is capped by what is left today, so stop background work before that runs out.
  if (daily && daily.r !== undefined && daily.r <= reserve()) budget.dailyEmptyUntil = now + (daily.t || 3600) * 1000;
  else if (daily) budget.dailyEmptyUntil = 0;
  if (minute && minute.r !== undefined) {
    // The reported count is rounded down and includes other apps sharing the token.
    if (minute.r < Math.floor(budget.tokens)) budget.tokens = minute.r;
    else if (minute.r > budget.tokens) budget.tokens = Math.min(budget.burst, minute.r);
    if (minute.r === 0 && minute.t > 0) budget.nextBackground = Math.max(budget.nextBackground, now + minute.t * 1000);
  } else if (!state.length) {
    const left = headers.get('x-ratelimit-remaining');
    if (left !== null && left !== '' && Number.isFinite(Number(left))) budget.tokens = Math.min(budget.tokens, Number(left));
  }
}

export function retryAfterMs(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return 0;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

export function succeeded() {
  budget.strikes = 0;
  budget.gaveUpUntil = 0;
}

// Record a 429. Returns false when waiting it out is not reasonable.
export function throttled(headers, { background = true } = {}) {
  const now = Date.now();
  const asked = retryAfterMs(headers);
  refill(now);
  budget.tokens = 0;
  if (dailyExhausted()) return false;
  if (asked > conf.maxRetryAfter) {
    budget.dailyEmptyUntil = now + asked;
    return false;
  }
  const delay = Math.max(asked, Math.min(conf.backoffMax, conf.backoffBase * 2 ** budget.strikes));
  budget.blockedUntil = Math.max(budget.blockedUntil, now + delay);
  if (background) {
    budget.strikes += 1;
    if (budget.strikes > conf.maxRetries) {
      budget.gaveUpUntil = budget.blockedUntil;
      return false;
    }
  }
  return true;
}

onPromote(() => { for (const wake of [...sleepers]) wake(); });

// Sleep outside the request queue. Ends early on cancellation or when an interactive caller joins.
export function pause(ms, ctx) {
  return new Promise((resolve, reject) => {
    const signal = ctx?.signal;
    if (signal?.aborted && isBackground(ctx)) { reject(cancelled()); return; }
    const done = (err) => {
      clearTimeout(timer);
      sleepers.delete(wake);
      signal?.removeEventListener('abort', stop);
      if (err) reject(err); else resolve();
    };
    const wake = () => { if (!isBackground(ctx)) done(); };
    const stop = () => { if (isBackground(ctx)) done(cancelled()); };
    const timer = setTimeout(() => done(), ms);
    sleepers.add(wake);
    signal?.addEventListener('abort', stop, { once: true });
  });
}
