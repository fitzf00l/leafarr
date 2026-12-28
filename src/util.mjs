// Shared helpers: logging, errors, text matching, cache, reverse-proxy awareness
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import pathMod from 'node:path';

const LOG_MAX = 3000;
const LOG_FILE_MAX = 2 * 1024 * 1024;
export const logBuffer = [];
let logFile = null;
let logChain = Promise.resolve();
const SECRET = /((?:api_?key|apikey|token|access_token|password|passwd|pass|secret|client_secret|nzbkey|webhook)=)[^&\s"']+/gi;
const BEARER = /\b(bearer|basic)\s+[a-z0-9._~+/=-]{6,}/gi;
const HOOK = /(discord(?:app)?\.com\/api\/webhooks\/\d+\/)[\w-]+/gi;
const PROBLEM = /\b(fail(?:ed|s|ure)?|errors?|could not|cannot|not reachable|unreachable|refused|timed? ?out|denied|invalid|EXDEV|ENOENT|EACCES|ECONN\w*)\b/i;

export const redact = (s) => String(s).replace(SECRET, '$1***').replace(BEARER, '$1 ***').replace(HOOK, '$1***');
const fmt = (args) => args.map((x) => (x instanceof Error ? (x.stack || x.message) : x && typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ');

function record(level, args) {
  const at = new Date().toISOString();
  const text = redact(fmt(args));
  const lvl = level || (PROBLEM.test(fmt(args.filter((x, i) => i === 0 || x instanceof Error))) ? 'error' : 'info');
  logBuffer.push({ at, level: lvl, text });
  if (logBuffer.length > LOG_MAX) logBuffer.splice(0, logBuffer.length - LOG_MAX);
  (lvl === 'info' ? console.log : console.error)(at, text);
  if (logFile) {
    const line = `${at} ${lvl} ${text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')}\n`;
    logChain = logChain.then(async () => {
      const st = await fsp.stat(logFile).catch(() => null);
      if (st && st.size > LOG_FILE_MAX) await fsp.rename(logFile, logFile + '.1').catch(() => {});
      await fsp.appendFile(logFile, line, { mode: 0o600 });
    }).catch(() => {});
  }
}

export async function flushLog() {
  for (let c; c !== logChain;) { c = logChain; await c; }
}
export const log = (...a) => record(null, a);
export const logWarn = (...a) => record('warn', a);
export const logError = (...a) => record('error', a);

const unescapeLine = (s) => s.replace(/\\(\\|n)/g, (_, c) => (c === 'n' ? '\n' : '\\'));

export async function initLog(dataDir) {
  const dir = pathMod.join(dataDir, 'logs');
  await fsp.mkdir(dir, { recursive: true });
  const file = pathMod.join(dir, 'leafarr.log');
  const old = [];
  for (const f of [file + '.1', file]) {
    const txt = await fsp.readFile(f, 'utf8').catch(() => '');
    for (const l of txt.split('\n')) {
      const m = l.match(/^(\S+) (info|warn|error) (.*)$/);
      if (m) old.push({ at: m[1], level: m[2], text: unescapeLine(m[3]) });
    }
  }
  logBuffer.unshift(...old.slice(-LOG_MAX));
  if (logBuffer.length > LOG_MAX) logBuffer.splice(0, logBuffer.length - LOG_MAX);
  logFile = file;
}

export class UserError extends Error {
  constructor(code, params = {}, status = 400) {
    super(code);
    this.code = code;
    this.params = params;
    this.status = status;
  }
}

export const GERMAN_TRANSLIT = (s) => s.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
  .replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue').replace(/ß/g, 'ss');
export const LATIN_FOLD = (s) => s.replace(/[øØ]/g, 'o').replace(/[æÆ]/g, 'ae').replace(/[œŒ]/g, 'oe')
  .replace(/[łŁ]/g, 'l').replace(/[đĐðÐ]/g, 'd').replace(/[þÞ]/g, 'th').replace(/ı/g, 'i');
export const WORD_SEP = /[^\p{L}\p{N}\p{M}]+/gu;
export const norm = (s) => LATIN_FOLD(GERMAN_TRANSLIT(String(s || '')).normalize('NFKD').replace(/[\u0300-\u036f]/g, ''))
  .toLowerCase().replace(WORD_SEP, ' ').trim();

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const VOLUME = /\b(?:book|band|teil|folge|volume|vol\.?|episode|tome|part|buch)\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b|#\s*(\d+)\b|\b(\d{1,2})\s+(?:of|von)\s+\d{1,2}\b/i;
export const volumeOf = (t) => {
  const m = VOLUME.exec(String(t || ''));
  if (!m) return null;
  const v = (m[1] || m[2] || m[3]).toLowerCase();
  return NUMBER_WORDS[v] ?? Number(v);
};

export const cleanTitle = (t) => String(t || '').replace(/\s*[([][^)\]]*[)\]]\s*/g, ' ').replace(/\s+/g, ' ').trim();
export const firstAuthor = (s) => String(s || '').split(/\s*(?:,|&|\bund\b)\s*/i).map((x) => x.trim()).filter(Boolean)[0] || '';
export const safeName = (s) => String(s || 'Unknown').replace(/[\/\\:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Unknown';
export const stripHtml = (s) => String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, '')
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\u00a0/g, ' ')
  .replace(/\n{3,}/g, '\n\n').trim();

const XML_NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const fromCode = (m, n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m);
export const decodeXml = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (m, hex, dec, name) =>
    (hex ? fromCode(m, parseInt(hex, 16)) : dec ? fromCode(m, Number(dec)) : XML_NAMED[name.toLowerCase()]))
  .trim();
export const trimUrl = (u) => String(u || '').trim().replace(/\/+$/, '');
export const appUrl = (u) => {
  const s = String(u || '').trim();
  try {
    const x = new URL(s);
    if (x.protocol === 'http:' || x.protocol === 'https:') return trimUrl(x.origin + x.pathname);
  } catch { /* keep as typed */ }
  return trimUrl(s);
};

export function fitBytes(s, max) {
  let out = '';
  let size = 0;
  for (const ch of String(s)) {
    size += Buffer.byteLength(ch);
    if (size > max) return out.trimEnd();
    out += ch;
  }
  return out;
}

export async function fetchJson(url, opts = {}, timeout = 20000) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  if (!r.ok) {
    const e = new Error(`${new URL(url).host} responded ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return r.json();
}

export async function fetchText(url, opts = {}, timeout = 20000) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  if (!r.ok) {
    const e = new Error(`${new URL(url).host} responded ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return r.text();
}

const cacheMap = new Map();
const pending = new Map();
let cacheWrites = 0;
const sweepCache = () => {
  const now = Date.now();
  for (const [k, v] of cacheMap) if (v.until <= now) cacheMap.delete(k);
};
// Catalog work started inside background() queues behind interactive requests.
const lane = new AsyncLocalStorage();
export function background(fn, { signal } = {}) {
  const parent = lane.getStore();
  const ctx = { background: true, signal: signal || parent?.signal, promoted: false, parent };
  return lane.run(ctx, fn);
}
export function laneOf() { return lane.getStore() || null; }
export function isBackground(ctx = lane.getStore()) {
  if (!ctx?.background) return false;
  for (let c = ctx; c; c = c.parent) if (c.promoted) return false;
  return true;
}
export function promote(ctx) {
  if (!ctx) return;
  ctx.promoted = true;
  for (const wake of wakers) wake();
}
const wakers = new Set();
export function onPromote(fn) { wakers.add(fn); }
export function cancelled() {
  return Object.assign(new Error('cancelled'), { code: 'cancelled' });
}

// A queue with an interactive lane and a background lane.
export function priorityQueue({ concurrency = 1, gap = 0 } = {}) {
  const waiting = [];
  let active = 0;
  let lastStart = 0;
  let timer = null;
  const next = () => {
    if (active >= concurrency || !waiting.length) return;
    let i = waiting.findIndex((job) => !isBackground(job.ctx));
    if (i < 0) {
      const wait = lastStart + gap - Date.now();
      if (wait > 0) {
        if (!timer) timer = setTimeout(() => { timer = null; next(); }, wait);
        return;
      }
      i = 0;
    }
    const [job] = waiting.splice(i, 1);
    job.ctx?.signal?.removeEventListener('abort', job.abort);
    if (job.ctx?.signal?.aborted && isBackground(job.ctx)) {
      job.reject(cancelled());
      next();
      return;
    }
    active += 1;
    lastStart = Date.now();
    Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => { active -= 1; next(); });
    next();
  };
  onPromote(next);
  return (fn) => new Promise((resolve, reject) => {
    const ctx = lane.getStore() || null;
    const job = { fn, resolve, reject, ctx };
    waiting.push(job);
    if (ctx?.signal) {
      if (ctx.signal.aborted && isBackground(ctx)) {
        waiting.pop();
        reject(cancelled());
        return;
      }
      job.abort = () => {
        const i = waiting.indexOf(job);
        if (i >= 0 && isBackground(ctx)) { waiting.splice(i, 1); reject(cancelled()); }
      };
      ctx.signal.addEventListener('abort', job.abort, { once: true });
    }
    next();
  });
}

export async function cached(key, ttlMs, fn) {
  const hit = cacheMap.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  if (hit) cacheMap.delete(key);
  const running = pending.get(key);
  if (running) {
    if (isBackground()) return running;
    promote(running.ctx);
    return running.catch((e) => (e?.code === 'cancelled' ? cached(key, ttlMs, fn) : Promise.reject(e)));
  }
  const outer = lane.getStore();
  const ctx = outer ? { background: true, signal: outer.signal, promoted: false, parent: outer } : null;
  const p = lane.run(ctx, async () => {
    try {
      const value = await fn();
      if (++cacheWrites % 100 === 0) sweepCache();
      cacheMap.set(key, { value, until: Date.now() + ttlMs });
      return value;
    } finally {
      pending.delete(key);
    }
  });
  p.ctx = ctx;
  pending.set(key, p);
  return p;
}
export const uncache = (prefix) => { for (const k of cacheMap.keys()) if (k.startsWith(prefix)) cacheMap.delete(k); };
export const randomId = (bytes = 6) => crypto.randomBytes(bytes).toString('hex');

const PRIVATE = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i;
const peer = (req) => String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
export function trustedProxy(req) {
  const mode = String(process.env.TRUST_PROXY || 'auto').toLowerCase();
  if (mode === 'true' || mode === '1') return true;
  if (mode === 'false' || mode === '0') return false;
  return PRIVATE.test(peer(req));
}
export function clientIp(req) {
  if (trustedProxy(req)) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd.replace(/^::ffff:/, '');
  }
  return peer(req);
}
export const isHttps = (req) => !!req.socket?.encrypted
  || (trustedProxy(req) && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');

export const LANG_NAMES = {
  eng: 'english', en: 'english', english: 'english',
  ger: 'german', deu: 'german', de: 'german', german: 'german',
  fre: 'french', fra: 'french', fr: 'french', french: 'french',
  ita: 'italian', it: 'italian', italian: 'italian',
  spa: 'spanish', es: 'spanish', spanish: 'spanish',
  jpn: 'japanese', ja: 'japanese', japanese: 'japanese',
  dut: 'dutch', nld: 'dutch', nl: 'dutch', dutch: 'dutch',
  pol: 'polish', pl: 'polish', polish: 'polish',
  rus: 'russian', ru: 'russian', russian: 'russian',
  por: 'portuguese', pt: 'portuguese', portuguese: 'portuguese',
  swe: 'swedish', sv: 'swedish', swedish: 'swedish',
  tur: 'turkish', tr: 'turkish', turkish: 'turkish',
};
export const langName = (code) => LANG_NAMES[String(code || '').toLowerCase()] || String(code || '').toLowerCase();
