import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const bookHtml = (title, author) => `
  <a class="bookTitle" itemprop="url" href="/book/show/1">
    <span itemprop='name' role='heading'>${title}</span>
  </a>
  <a class="authorName" itemprop="url" href="/author/show/1"><span itemprop="name">${author}</span></a>
`;

const titles = [
  ['Old One', 'Ann Author', 2004],
  ['Match One', 'Bea Author', 2011],
  ['Old Two', 'Cara Author', 2005],
  ['Match Two', 'Dee Author', 2012],
  ['Old Three', 'Eve Author', 2003],
  ['Old Four', 'Fay Author', 2002],
];

const lists = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<html><body>${titles.map(([title, author]) => bookHtml(title, author)).join('')}</body></html>`);
});
await new Promise((ok) => lists.listen(0, '127.0.0.1', ok));
const listPort = lists.address().port;
const missing = `http://127.0.0.1:${listPort}/missing`;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leafarr-discover-match-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.LIBRARY_DIR = path.join(root, 'library');
process.env.AUDIOBOOK_DIR = path.join(root, 'audiobooks');
process.env.HARDCOVER_API_TOKEN = 'test-token';
process.env.HARDCOVER_PACING = 'off';
process.env.DISCOVER_GENRES = 'fantasy';
for (const key of [
  'GOODREADS_FANTASY_URL', 'GOODREADS_SCIFI_URL', 'PORTALIST_FANTASY_URL', 'PORTALIST_SCIFI_URL',
  'NYT_FICTION_URL', 'AMAZON_BOOKS_URL', 'AMAZON_KINDLE_URL', 'BOOKBUB_URL', 'NPR_BOOKS_URL', 'PW_FICTION_URL',
]) process.env[key] = key === 'GOODREADS_FANTASY_URL' ? `http://127.0.0.1:${listPort}/fantasy` : missing;

const searches = [];
let inflight = 0;
let maxInflight = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const href = String(url);
  if (href.startsWith(`http://127.0.0.1:${listPort}`)) return realFetch(url, opts);
  const { query, variables } = JSON.parse(opts.body);
  if (query.includes('search(')) {
    searches.push(variables.q);
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    await new Promise((ok) => setTimeout(ok, 25));
    inflight -= 1;
    const hit = titles.find(([title]) => String(variables.q).toLowerCase().includes(title.toLowerCase()));
    const id = hit ? titles.indexOf(hit) + 1 : 0;
    return new Response(JSON.stringify({
      data: { search: { results: { hits: id ? [{ document: { id, title: hit[0], author_names: [hit[1]], release_year: hit[2] } }] : [] } } },
    }), { status: 200 });
  }
  if (query.includes('_in: $ids')) {
    const books = variables.ids.map((id) => {
      const hit = titles[id - 1];
      return {
        id,
        title: hit[0],
        release_year: hit[2],
        pages: 300,
        book_category_id: 1,
        cached_contributors: [{ author: { id: 7, name: hit[1] } }],
        cached_tags: { Genre: [{ tag: 'Fantasy' }] },
        default_ebook_edition: { isbn_13: '9780441172719', publisher: { name: 'Ace' } },
      };
    });
    return new Response(JSON.stringify({ data: { books } }), { status: 200 });
  }
  return new Response(JSON.stringify({ data: {} }), { status: 200 });
};

const { loadState } = await import('../src/store.mjs');
await loadState();
const { refreshCommunityIndex } = await import('../src/goodreads-lists.mjs');
const catalog = await import('../src/catalog.mjs');
const discover = await import('../src/discover.mjs');
await refreshCommunityIndex();

test('Hardcover matching stays one search at a time and reports progress', async () => {
  searches.length = 0;
  maxInflight = 0;
  const pending = discover.discoverOne('goodreads-fantasy');
  await new Promise((ok) => setTimeout(ok, 40));
  const mid = discover.discoverProgress('goodreads-fantasy');
  assert.equal(mid.stage, 'match');
  assert.ok(mid.total >= titles.length);
  const row = await pending;
  assert.equal(row.items.length, titles.length);
  assert.equal(maxInflight, 1);
  assert.equal(discover.discoverProgress('goodreads-fantasy').stage, 'done');
});

test('a date filter stops matching once the Discover row is full', async () => {
  searches.length = 0;
  const row = await catalog.discoverRow('goodreads-fantasy', 1, { from: '2011-01-01', to: '2011-12-31' });
  assert.deepEqual(row.map((book) => book.title), ['Match One']);
  assert.ok(!searches.some((q) => /Old Four/i.test(q)));
});

test.after(() => lists.close());
