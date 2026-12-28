import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leafarr-loading-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.LIBRARY_DIR = path.join(root, 'library');
process.env.AUDIOBOOK_DIR = path.join(root, 'audiobooks');
process.env.HARDCOVER_API_TOKEN = 'test-token';
process.env.DISCOVER_GENRES = 'fantasy';

const calls = [];
let delay = 0;
const book = (id) => ({
  id, title: `Book number ${id}`, book_category_id: 1, pages: 300,
  cached_contributors: [{ author: { id: 7, name: 'Frank Herbert' } }],
  cached_tags: { Genre: [{ tag: 'Fantasy' }] },
  default_ebook_edition: { isbn_13: '9780441172719', publisher: { name: 'Ace' } },
});
globalThis.fetch = async (_url, opts) => {
  const { query, variables } = JSON.parse(opts.body);
  calls.push({ query, variables });
  if (delay) await new Promise((ok) => setTimeout(ok, delay));
  const data = {};
  for (const [, alias, v, type] of query.matchAll(/(\w+): search\(query: \$(\w+), query_type: "(\w+)"/g)) {
    const name = variables[v];
    const id = [...name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 100000, 7) + 1;
    data[alias] = { results: { hits: type === 'Author' ? [{ document: { id, name } }] : type === 'Series' ? [{ document: { id, name } }] : [] } };
  }
  if (query.includes('books_trending')) data.books_trending = { ids: Array.from({ length: 100 }, (_, i) => i + 1) };
  if (query.includes('user_books')) data.me = [{ user_books: [] }];
  if (query.includes('taggings')) data.books = Array.from({ length: variables.n }, (_, i) => book(variables.offset + i + 1));
  if (query.includes('_in: $ids')) data.books = variables.ids.map(book);
  return new Response(JSON.stringify({ data }), { status: 200 });
};

const { loadState, state } = await import('../src/store.mjs');
await loadState();
const { background, cached, priorityQueue } = await import('../src/util.mjs');
const { diskCache, flushCaches } = await import('../src/disk-cache.mjs');
const index = await import('../src/library-index.mjs');
const library = await import('../src/library.mjs');
const discover = await import('../src/discover.mjs');
const { statusResolver } = await import('../src/requests.mjs');

test('interactive catalog work runs before waiting background work', async () => {
  const queue = priorityQueue();
  const order = [];
  const job = (name) => queue(async () => { order.push(name); await new Promise((ok) => setTimeout(ok, 5)); });
  const first = background(() => job('running'));
  const later = background(() => job('background'));
  const now = job('interactive');
  await Promise.all([first, later, now]);
  assert.deepEqual(order, ['running', 'interactive', 'background']);
});

test('joining a background cache fill promotes it', async () => {
  const queue = priorityQueue();
  const order = [];
  const job = (name) => queue(async () => { order.push(name); await new Promise((ok) => setTimeout(ok, 5)); });
  const blocker = job('blocker');
  const other = background(() => job('other'));
  const fill = background(() => cached('promote', 1000, () => job('shared')));
  const joined = cached('promote', 1000, () => assert.fail('should share the fill'));
  await Promise.all([blocker, other, fill, joined]);
  assert.deepEqual(order, ['blocker', 'shared', 'other']);
});

test('disk cache survives a reload and keeps the old value when a refresh fails', async () => {
  const a = diskCache('sample');
  a.set('k', [1, 2]);
  await assert.rejects(a.refresh('k', async () => { throw new Error('down'); }));
  await a.flush();
  const b = diskCache('sample');
  await b.load();
  assert.deepEqual(b.get('k').value, [1, 2]);
  await fs.writeFile(path.join(process.env.DATA_DIR, 'cache', 'broken.json'), '{');
  const broken = diskCache('broken');
  await broken.load();
  assert.equal(broken.get('k'), null);
});

test('status does not wait for the library index, and the index is shared', async () => {
  for (const [author, title] of [['Frank Herbert', 'Dune'], ['Ursula Le Guin', 'The Dispossessed'], ['Octavia Butler', 'Kindred']]) {
    const dir = path.join(process.env.LIBRARY_DIR, author, title);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${title}.epub`), 'x');
  }
  const before = library.libraryStatus();
  assert.equal(before.indexing, true);
  assert.equal(before.fileCount, null);
  assert.equal(before.offerWizard, true);
  const [one, two] = await Promise.all([index.libraryIndex(), index.libraryIndex()]);
  assert.equal(one, two);
  assert.equal(library.libraryStatus().fileCount, 3);

  const st = await statusResolver();
  assert.equal(st({ id: 'HC1', title: 'Dune', authors: ['Frank Herbert'] })?.ebook?.state, 'available');
  assert.equal(st({ id: 'HC2', title: 'Dune', authors: ['Someone Else'] }), null);
  assert.equal(st({ id: 'HC3', title: 'The Disposessed', authors: ['Ursula Le Guin'] })?.ebook?.state, 'available');
  assert.equal(st({ id: 'HC4', title: 'Kindred', authors: [] })?.ebook?.state, 'available');
});

test('Discover fetches only the shown items and reuses stored rows', async () => {
  calls.length = 0;
  const rows = discover.storedDiscoverRows();
  assert.ok(rows.every((r) => r.items === null));
  const row = await discover.discoverRow('fantasy');
  assert.equal(row.items.length, 36);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].variables.n <= 48);
  assert.ok(!calls[0].query.includes('description'));
  await discover.discoverRow('trending');
  assert.ok(calls.at(-1).variables.ids.length <= 48);
  calls.length = 0;
  assert.equal(discover.storedDiscoverRows().find((r) => r.id === 'fantasy').items.length, 36);
  await discover.discoverRow('fantasy');
  assert.equal(calls.length, 0);
  await flushCaches();
  const saved = await fs.readFile(path.join(process.env.DATA_DIR, 'cache', 'discover.json'), 'utf8');
  assert.ok(saved.includes('fantasy'));
  assert.ok(!saved.includes('test-token'));
});

const settle = async () => {
  for (let i = 0; i < 200 && library.scanProgress().matching.state === 'running'; i++) await new Promise((ok) => setTimeout(ok, 10));
  return library.scanProgress();
};

test('wizard scan returns folders first, matches in the background, and reuses matches', async () => {
  calls.length = 0;
  delay = 20;
  const started = await library.startScan();
  assert.equal(started.matching.state, 'running');
  assert.equal(started.authors.length, 3);
  assert.ok(started.authors.every((a) => !a.matched));
  const done = await settle();
  assert.equal(done.matching.state, 'done');
  assert.ok(done.authors.every((a) => a.matched));
  assert.deepEqual(done.authors.map((a) => a.key), started.authors.map((a) => a.key));
  assert.equal(calls.filter((c) => c.query.includes('"Author"')).length, 1);
  assert.ok(!calls.some((c) => c.query.includes('contributions')));

  calls.length = 0;
  delay = 0;
  const again = await library.startScan();
  assert.ok(again.authors.every((a) => a.matched));
  await settle();
  assert.equal(calls.length, 0);

  const user = { id: 'u1', role: 'admin' };
  await library.addOwned(user, { authors: again.authors.map((a) => ({ ...a, add: true })) });
  assert.equal(calls.length, 0);
  assert.equal(state.library.authors.length, 3);
});

test('wizard matching can be cancelled', async () => {
  for (let i = 0; i < 12; i++) {
    const dir = path.join(process.env.LIBRARY_DIR, `New Writer${String.fromCharCode(97 + i)}`, 'Title');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'Title.epub'), 'x');
  }
  await index.refreshLibraryIndex();
  calls.length = 0;
  delay = 30;
  await library.startScan();
  const stopped = library.cancelScan();
  assert.equal(stopped.matching.state, 'cancelled');
  await new Promise((ok) => setTimeout(ok, 120));
  delay = 0;
  assert.ok(calls.length <= 1);
  assert.equal(library.scanProgress().matching.state, 'cancelled');
});
