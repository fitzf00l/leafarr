import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leafarr-scan-cap-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.LIBRARY_DIR = path.join(root, 'library');
process.env.AUDIOBOOK_DIR = path.join(root, 'audiobooks');
process.env.HARDCOVER_API_TOKEN = 'test-token';

// Like the defaults, sped up: 1200 per minute refills one token every 50 ms, so background work runs every 75 ms.
const FAST = { burst: 5, perMinute: 1200 };
const AUTHORS = 130;

const calls = [];
globalThis.fetch = async (_url, opts) => {
  const { query, variables } = JSON.parse(opts.body);
  calls.push({ type: query.match(/query_type: "(\w+)"/)?.[1], q: variables.q, at: Date.now() });
  const id = [...variables.q].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 100000, 7) + 1;
  const hits = query.includes('"Author"') ? [{ document: { id, name: variables.q } }] : [];
  return new Response(JSON.stringify({ data: { search: { results: { hits } } } }), { status: 200 });
};

for (let i = 0; i < AUTHORS; i++) {
  // Titles name no series, so matching also looks them up.
  const dir = path.join(process.env.LIBRARY_DIR, `Author ${String(i).padStart(3, '0')}`, `Book ${i}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `Book ${i}.epub`), 'x');
}

const { loadState } = await import('../src/store.mjs');
await loadState();
const limit = await import('../src/hardcover-limit.mjs');
const library = await import('../src/library.mjs');

test('a wizard scan matches every author it finds and paces each lookup', async () => {
  limit.resetHardcoverLimit(FAST);
  const started = await library.startScan();
  assert.equal(started.authors.length, AUTHORS);
  // Series are planned after the title lookups, so the total grows once they finish.
  assert.equal(started.matching.total, AUTHORS + 40);
  await library.scanFinished();
  const done = library.scanProgress();
  assert.equal(done.matching.state, 'done');
  assert.equal(done.matching.error, null);
  assert.equal(done.matching.done, done.matching.total);
  assert.equal(done.authors.filter((a) => a.matched).length, AUTHORS);
  const authors = calls.filter((c) => c.type === 'Author');
  assert.equal(authors.length, AUTHORS);
  assert.equal(calls.filter((c) => c.type === 'Book').length, 40);
  assert.equal(done.matching.total, AUTHORS + 40);
  const gaps = calls.slice(1).map((c, i) => c.at - calls[i].at);
  assert.ok(Math.min(...gaps) >= 60, `lookups ${Math.min(...gaps)} ms apart`);

  // A later scan reuses the matches and looks up only what is still missing.
  calls.length = 0;
  const again = await library.startScan();
  assert.ok(again.authors.every((a) => a.matched));
  await library.scanFinished();
  assert.ok(!calls.some((c) => c.type === 'Author'));
  assert.equal(library.scanProgress().authors.filter((a) => a.matched).length, AUTHORS);
});
