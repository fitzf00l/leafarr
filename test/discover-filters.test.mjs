import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyDiscoverFilters, catalogFiltersActive, discoverFilterKey, parseDiscoverFilters, publisherNameMatches,
} from '../src/discover-filters.mjs';

test('parses a date or year range and swaps reversed bounds', () => {
  assert.deepEqual(parseDiscoverFilters({ from: '2010', to: '2012-06' }), {
    from: '2010-01-01', to: '2012-06-30', publisher: '', genre: '', hideRead: false,
  });
  assert.deepEqual(parseDiscoverFilters({ from: '2020-05-02', to: '2019-01-01', publisher: ' Ace ', genre: 'Science Fiction', hideRead: '1' }), {
    from: '2019-01-01', to: '2020-05-02', publisher: 'Ace', genre: 'science_fiction', hideRead: true,
  });
  assert.equal(catalogFiltersActive(parseDiscoverFilters({})), false);
  assert.equal(discoverFilterKey(parseDiscoverFilters({})), '');
});

test('filters catalog items by date, publisher, genre, and already-read', () => {
  const items = [
    { id: 'HC1', year: 2011, publishers: ['Ace'], subjects: ['Fantasy'] },
    { id: 'HC2', year: 2014, publishers: ['Tor'], subjects: ['Horror'] },
    { id: 'HC3', year: 2011, publisher: 'Ace Books', subjects: ['science fiction'] },
    { id: 'HC4', year: null, publishers: ['Ace'], subjects: [] },
    { id: 'HC5', year: 2011, publishers: ['Ace'], subjects: ['Fantasy'], read: true },
  ];
  const filters = parseDiscoverFilters({ from: '2011-01-01', to: '2011-12-31', publisher: 'ace' });
  assert.deepEqual(applyDiscoverFilters(items, filters, { rowId: 'trending' }).map((item) => item.id), ['HC1', 'HC3', 'HC5']);
  assert.deepEqual(applyDiscoverFilters(items, parseDiscoverFilters({ genre: 'fantasy' }), { rowId: 'fantasy' }).map((item) => item.id), ['HC1', 'HC2', 'HC3', 'HC4', 'HC5']);
  assert.deepEqual(applyDiscoverFilters(items, parseDiscoverFilters({ genre: 'fantasy' }), { rowId: 'trending' }).map((item) => item.id), ['HC1', 'HC4', 'HC5']);
  assert.deepEqual(applyDiscoverFilters(items, parseDiscoverFilters({ hideRead: '1' })).map((item) => item.id), ['HC1', 'HC2', 'HC3', 'HC4']);
  assert.equal(publisherNameMatches('Tor Books', 'Tor'), true);
  assert.equal(publisherNameMatches('Editorial Planeta', 'Tor'), false);
  assert.deepEqual(
    applyDiscoverFilters(
      [...items, { id: 'HC6', year: 2011, publishers: ['Editorial Planeta'], subjects: ['Fantasy'] }],
      parseDiscoverFilters({ publisher: 'Tor' }),
    ).map((item) => item.id),
    ['HC2'],
  );
});

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leafarr-discover-filters-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.LIBRARY_DIR = path.join(root, 'library');
process.env.AUDIOBOOK_DIR = path.join(root, 'audiobooks');
process.env.HARDCOVER_API_TOKEN = 'test-token';
process.env.DISCOVER_GENRES = 'fantasy,romance';
process.env.HARDCOVER_PACING = 'off';

const calls = [];
const book = (id, extra = {}) => ({
  id,
  title: `Book number ${id}`,
  book_category_id: 1,
  pages: 300,
  release_year: extra.year ?? (id % 2 ? 2021 : 1999),
  rating: extra.rating ?? 4.2,
  cached_contributors: [{ author: { id: 7, name: 'Frank Herbert' } }],
  cached_tags: { Genre: [{ tag: extra.genre || (id % 3 ? 'Fantasy' : 'Romance') }] },
  default_ebook_edition: { isbn_13: '9780441172719', publisher: { name: extra.publisher || 'Ace' } },
  default_physical_edition: { isbn_13: '9780441172719', publisher: { name: extra.publisher || 'Ace' } },
});

globalThis.fetch = async (_url, opts) => {
  const { query, variables } = JSON.parse(opts.body);
  calls.push({ query, variables });
  const data = {};
  if (query.includes('status_id: { _eq: 3 }')) {
    data.me = [{ user_books: [{ book_id: 2 }, { book_id: 4 }] }];
  } else if (query.includes('user_books')) {
    data.me = [{ user_books: [{ book: book(11, { genre: 'Fantasy', year: 2020, publisher: 'Ace' }) }] }];
  }
  if (query.includes('books_trending')) data.books_trending = { ids: Array.from({ length: 100 }, (_, i) => i + 1) };
  if (query.includes('taggings')) {
    data.books = Array.from({ length: variables.n }, (_, i) => book(variables.offset + i + 1, {
      genre: 'Fantasy',
      year: query.includes('release_year') ? 2021 : (i % 2 ? 2021 : 1999),
      publisher: query.includes('_ilike') ? 'Ace' : (i % 2 ? 'Ace' : 'Tor'),
    }));
  }
  if (query.includes('_in: $ids')) data.books = variables.ids.map((id) => book(id, { genre: id % 2 ? 'Fantasy' : 'Romance' }));
  return new Response(JSON.stringify({ data }), { status: 200 });
};

const { loadState } = await import('../src/store.mjs');
await loadState();
const discover = await import('../src/discover.mjs');
const catalog = await import('../src/catalog.mjs');

test('Discover date and publisher filters stay on the same row requests', async () => {
  calls.length = 0;
  const dates = parseDiscoverFilters({ from: '2020', to: '2024' });
  const row = await discover.discoverOne('fantasy', { filters: dates });
  assert.ok(row.items.length);
  assert.ok(row.items.every((b) => b.year >= 2020 && b.year <= 2024));
  assert.equal(calls.length, 1);
  assert.match(calls[0].query, /release_year: \{_gte: 2020, _lte: 2024\}/);
  assert.ok(calls[0].variables.n <= 100);

  calls.length = 0;
  const published = await discover.discoverOne('fantasy', { filters: parseDiscoverFilters({ publisher: 'Ace' }) });
  assert.ok(published.items.every((b) => (b.publishers || []).some((name) => /ace/i.test(name))));
  assert.equal(calls.length, 1);
  assert.match(calls[0].query, /_ilike: "%Ace%"/);
});

test('genre filter keeps shelves and trending, and only the chosen genre row', async () => {
  const rows = await discover.discoverRowList({ filters: parseDiscoverFilters({ genre: 'fantasy' }) });
  assert.deepEqual(rows.map((r) => r.id), ['want-to-read', 'currently-reading', 'trending', 'goodreads-fantasy', 'portalist-fantasy', 'fantasy']);
  assert.deepEqual(catalog.discoverPlan(['fantasy', 'romance'], parseDiscoverFilters({ genre: 'fantasy' })).map((r) => r.id), ['want-to-read', 'currently-reading', 'trending', 'goodreads-fantasy', 'portalist-fantasy', 'fantasy']);
});

test('hide-read uses the Hardcover Read list and fills from the wider row', async () => {
  calls.length = 0;
  const fantasy = await discover.discoverOne('fantasy', { filters: parseDiscoverFilters({ hideRead: '1' }) });
  assert.ok(fantasy.items.length);
  assert.ok(fantasy.items.every((b) => b.id !== 'HC2' && b.id !== 'HC4'));
  assert.ok(fantasy.items.every((b) => b.read !== true));
  assert.ok(calls.some((c) => c.query.includes('status_id: { _eq: 3 }')));
  const readCalls = calls.filter((c) => c.query.includes('status_id: { _eq: 3 }')).length;
  await discover.discoverOne('trending', { filters: parseDiscoverFilters({ hideRead: '1' }) });
  assert.equal(calls.filter((c) => c.query.includes('status_id: { _eq: 3 }')).length, readCalls);
  const rows = await discover.discoverRowList({ filters: parseDiscoverFilters({ hideRead: '1' }) });
  assert.ok(rows.find((r) => r.id === 'fantasy')?.items?.every((b) => b.id !== 'HC2'));
});

test('unfiltered Discover still fetches only the shown items', async () => {
  calls.length = 0;
  const row = await discover.discoverOne('romance');
  assert.equal(row.items.length, 36);
  assert.equal(calls.filter((c) => c.query.includes('taggings')).length, 1);
  assert.ok(!calls.some((c) => c.query.includes('status_id: { _eq: 3 }')));
  assert.ok(!calls[0].query.includes('release_year: {'));
});
