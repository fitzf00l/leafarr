import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leafarr-limit-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.LIBRARY_DIR = path.join(root, 'library');
process.env.AUDIOBOOK_DIR = path.join(root, 'audiobooks');
process.env.HARDCOVER_API_TOKEN = 'test-token';

// 1200 per minute refills one token every 50 ms.
const FAST = { burst: 5, perMinute: 1200, backoffBase: 40, backoffMax: 200, maxRetries: 4 };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

let calls = [];
let reply = null;
const ok = (variables, headers = {}) => new Response(JSON.stringify({
  data: { search: { results: { hits: [{ document: { id: 100 + calls.length, name: variables.q } }] } }, authors_by_pk: { id: variables.id, name: 'Someone' } },
}), { status: 200, headers });
const tooMany = (headers = {}) => new Response(JSON.stringify({ error: 'Throttled' }), { status: 429, headers });

globalThis.fetch = async (_url, opts) => {
  const body = JSON.parse(opts.body);
  calls.push({ ...body, at: Date.now() });
  return (reply && reply(body, calls.length)) || ok(body.variables);
};

const { loadState } = await import('../src/store.mjs');
await loadState();
const limit = await import('../src/hardcover-limit.mjs');
const { lookup, getAuthor } = await import('../src/hardcover.mjs');
const { background, cached } = await import('../src/util.mjs');
const library = await import('../src/library.mjs');

const reset = (overrides = {}) => {
  calls = [];
  reply = null;
  limit.resetHardcoverLimit({ ...FAST, ...overrides });
};

test('default pacing stays under 60 per minute and keeps burst room', () => {
  limit.resetHardcoverLimit();
  assert.equal(limit.backgroundWait(), 0);
  const now = Date.now();
  limit.spend(true);
  assert.ok(limit.backgroundWait(now) >= 1400);
  // Two interactive calls after that leave too little of the burst for background work.
  limit.spend(false);
  limit.spend(false);
  assert.ok(limit.backgroundWait(now) >= 1900);
});

test('background lookups send one search each and are spaced out', async () => {
  reset();
  await background(async () => {
    for (const q of ['A One', 'B Two', 'C Three']) await lookup('author', q);
  });
  assert.equal(calls.length, 3);
  for (const c of calls) assert.equal(c.query.match(/search\(/g).length, 1);
  assert.ok(calls[1].at - calls[0].at >= 70);
  assert.ok(calls[2].at - calls[1].at >= 70);
});

test('interactive requests run while background work waits', async () => {
  reset({ perMinute: 60 });
  await background(() => lookup('author', 'First Author'));
  const controller = new AbortController();
  const waiting = background(() => lookup('author', 'Second Author'), { signal: controller.signal });
  const started = Date.now();
  await getAuthor('HC1');
  assert.ok(Date.now() - started < 500);
  assert.equal(calls.length, 2);
  controller.abort();
  await assert.rejects(waiting, { code: 'cancelled' });
  assert.equal(calls.length, 2);
});

test('an interactive caller releases a waiting background fill', async () => {
  reset({ perMinute: 60 });
  await background(() => lookup('author', 'First Author'));
  const fill = background(() => cached('shared-fill', 1000, () => lookup('author', 'Shared Author')));
  await sleep(10);
  const started = Date.now();
  await cached('shared-fill', 1000, () => assert.fail('should share the fill'));
  await fill;
  assert.ok(Date.now() - started < 500);
});

test('a rate-limited background lookup backs off and continues', async () => {
  reset();
  reply = (_body, n) => (n <= 2 ? tooMany() : null);
  const hits = await background(() => lookup('author', 'Retry Author'));
  assert.equal(hits[0].name, 'Retry Author');
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.variables.q === 'Retry Author'));
});

test('backoff grows with each consecutive 429 and honors Retry-After', () => {
  reset({ backoffBase: 1000, backoffMax: 10000 });
  const now = Date.now();
  limit.throttled(new Headers());
  assert.ok(limit.backoffUntil() - now < 1500);
  limit.throttled(new Headers());
  limit.throttled(new Headers());
  assert.ok(limit.backoffUntil() - now >= 4000);
  limit.throttled(new Headers({ 'retry-after': '8' }));
  assert.ok(limit.backoffUntil() - now >= 8000);
  assert.equal(limit.throttled(new Headers({ 'retry-after': '3600' })), false);
  assert.ok(limit.dailyExhausted());
});

test('persistent rate limiting eventually gives up', async () => {
  reset({ maxRetries: 2, perMinute: 6000, backoffBase: 10 });
  reply = (_body, n) => tooMany(n === 3 ? { 'retry-after': '1' } : {});
  await assert.rejects(background(() => lookup('author', 'Never Author')), { code: 'hardcover_rate_limited' });
  assert.equal(calls.length, 3);
  // Other background work fails fast instead of starting its own round of retries.
  await assert.rejects(background(() => lookup('author', 'Other Author')), { code: 'hardcover_rate_limited' });
  assert.equal(calls.length, 3);
  limit.forgive();
  assert.equal(limit.gaveUp(), false);
  reply = null;
  assert.equal((await background(() => lookup('author', 'Other Author')))[0].name, 'Other Author');
});

test('rate limit headers adjust the budget', async () => {
  reset({ perMinute: 60 });
  assert.deepEqual(limit.parseRateLimit('"Free";q=60;w=60;burst=10, "daily";q=5000;w=86400'), [
    { name: 'Free', q: 60, w: 60, burst: 10 }, { name: 'daily', q: 5000, w: 86400 },
  ]);
  limit.observe(new Headers({ 'ratelimit-policy': '"Free";q=60;w=60;burst=5, "daily";q=5000;w=86400', ratelimit: '"Free";r=1;t=0, "daily";r=4000;t=5000' }));
  assert.ok(limit.backgroundWait() >= 2900);

  reset();
  reply = (body) => ok(body.variables, { ratelimit: '"daily";r=0;t=5000' });
  await background(() => lookup('author', 'Last Author'));
  await assert.rejects(background(() => lookup('author', 'Tomorrow Author')), { code: 'hardcover_rate_limited' });
  assert.equal(calls.length, 1);
});

test('wizard matching reports the pause and finishes after a 429', async () => {
  reset({ backoffBase: 400, backoffMax: 400 });
  for (const name of ['Frank Herbert', 'Octavia Butler']) {
    const dir = path.join(process.env.LIBRARY_DIR, name, 'Some Title');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'Some Title.epub'), 'x');
  }
  reply = (_body, n) => (n === 1 ? tooMany() : null);
  await library.startScan();
  let seen = null;
  for (let i = 0; i < 50 && !seen; i++) {
    await sleep(10);
    seen = library.scanProgress().matching.retryAt;
  }
  assert.ok(seen);
  assert.equal(library.scanProgress().matching.state, 'running');
  await library.scanFinished();
  const done = library.scanProgress();
  assert.equal(done.matching.state, 'done');
  assert.equal(done.matching.error, null);
  assert.equal(done.matching.retryAt, null);
  assert.ok(done.authors.every((a) => a.matched));
});

test('stopping the wizard during a backoff sends nothing more', async () => {
  reset({ backoffBase: 5000, backoffMax: 5000 });
  const dir = path.join(process.env.LIBRARY_DIR, 'Ursula Le Guin', 'Other Title');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'Other Title.epub'), 'x');
  const { refreshLibraryIndex } = await import('../src/library-index.mjs');
  await refreshLibraryIndex();
  reply = () => tooMany();
  await library.startScan();
  for (let i = 0; i < 100 && !library.scanProgress().matching.retryAt; i++) await sleep(10);
  assert.ok(library.scanProgress().matching.retryAt);
  const stopped = await library.cancelScan();
  assert.equal(stopped.matching.state, 'cancelled');
  assert.equal(stopped.matching.retryAt, null);
  await library.scanFinished();
  assert.equal(calls.length, 1);
  assert.equal(library.scanProgress().matching.error, null);
});
