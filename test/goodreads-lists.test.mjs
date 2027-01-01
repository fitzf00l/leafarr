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

const lists = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (code, body) => {
    res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  };
  if (url.pathname === '/fantasy') {
    send(200, `<html><body>
      ${bookHtml('The Lies of Locke Lamora (Gentleman Bastard, #1)', 'Scott Lynch')}
      ${bookHtml("J.R.R. Tolkien 4-Book Boxed Set: The Hobbit and The Lord of the Rings", 'J.R.R. Tolkien')}
      ${bookHtml('The Chronicles of Narnia C.S.Lewis 7 Book Complete Matching Box Set PB LOT', 'C.S. Lewis')}
      ${bookHtml('The Chronicles of Narnia', 'C.S. Lewis')}
      ${bookHtml('The Name of the Wind (The Kingkiller Chronicle, #1)', 'Patrick Rothfuss')}
    </body></html>`);
    return;
  }
  if (url.pathname === '/scifi') {
    send(200, `<html><body>
      ${bookHtml('Hyperion (Hyperion Cantos, #1)', 'Dan Simmons')}
      ${bookHtml('Blindsight', 'Peter Watts')}
    </body></html>`);
    return;
  }
  if (url.pathname === '/portalist-fantasy') {
    send(200, `<html><body>
      <h3 class="afb__title"><span>The Name of the Wind</span></h3>
      <p class="afb__author"><span>By</span> Patrick Rothfuss</p>
    </body></html>`);
    return;
  }
  if (url.pathname === '/nyt') {
    send(200, `<html><body>
      <p class="t-title"><a href="/book/the-name-of-the-wind/">The Name of the Wind</a></p>
      <p class="t-by">Patrick Rothfuss</p>
      <a href="/book/hyperion/">Hyperion</a>
      <span class="t-rest-by">Dan Simmons</span>
    </body></html>`);
    return;
  }
  if (url.pathname === '/amazon') {
    send(200, `<html><body>
      <div class="zg-grid-general-faceout"><div class="line-clamp-2">Hyperion</div><div class="line-clamp-1">Dan Simmons</div></div>
    </body></html>`);
    return;
  }
  if (url.pathname === '/bookbub') {
    send(403, 'blocked');
    return;
  }
  if (url.pathname === '/npr') {
    send(200, `<html><body><script type="application/ld+json">{"@context": "https://schema.org","@type": "ItemList","itemListElement":[{"@type":"ListItem","item":{"@type":"Book","name":"Blindsight","author":"Peter Watts"}}]}</script></body></html>`);
    return;
  }
  if (url.pathname === '/pw') {
    send(200, `<html><body><div class="nielsen-booktitle"><a href="/1">The Lies of Locke Lamora</a></div><div>Scott Lynch, Author</div></body></html>`);
    return;
  }
  send(404, 'missing');
});

await new Promise((ok) => lists.listen(0, '127.0.0.1', ok));
const listPort = lists.address().port;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leafarr-goodreads-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.LIBRARY_DIR = path.join(root, 'library');
process.env.AUDIOBOOK_DIR = path.join(root, 'audiobooks');
process.env.HARDCOVER_ENABLED = 'false';
process.env.GOODREADS_FANTASY_URL = `http://127.0.0.1:${listPort}/fantasy`;
process.env.GOODREADS_SCIFI_URL = `http://127.0.0.1:${listPort}/scifi`;
process.env.PORTALIST_FANTASY_URL = `http://127.0.0.1:${listPort}/portalist-fantasy`;
process.env.PORTALIST_SCIFI_URL = `http://127.0.0.1:${listPort}/missing`;
process.env.NYT_FICTION_URL = `http://127.0.0.1:${listPort}/nyt`;
process.env.AMAZON_BOOKS_URL = `http://127.0.0.1:${listPort}/amazon`;
process.env.AMAZON_KINDLE_URL = `http://127.0.0.1:${listPort}/missing`;
process.env.BOOKBUB_URL = `http://127.0.0.1:${listPort}/bookbub`;
process.env.NPR_BOOKS_URL = `http://127.0.0.1:${listPort}/npr`;
process.env.PW_FICTION_URL = `http://127.0.0.1:${listPort}/pw`;
process.env.DISCOVER_GENRES = 'fantasy,science_fiction';

const books = {
  'the lies of locke lamora': { key: '/works/OL1W', title: 'The Lies of Locke Lamora', author_name: ['Scott Lynch'], first_publish_year: 2006, subject: ['Fantasy'], publisher: ['Gollancz'] },
  'the name of the wind': { key: '/works/OL2W', title: 'The Name of the Wind', author_name: ['Patrick Rothfuss'], first_publish_year: 2007, subject: ['Fantasy'], publisher: ['DAW'] },
  hyperion: { key: '/works/OL3W', title: 'Hyperion', author_name: ['Dan Simmons'], first_publish_year: 1989, subject: ['Science Fiction'], publisher: ['Doubleday'] },
  'the chronicles of narnia': { key: '/works/OL9W', title: 'The Chronicles of Narnia Box Set', author_name: ['C.S. Lewis'], first_publish_year: 1956, subject: ['Fantasy'], publisher: ['Harper'] },
  blindsight: { key: '/works/OL4W', title: 'Blindsight', author_name: ['Peter Watts'], first_publish_year: 2006, subject: ['Science Fiction'], publisher: ['Tor'] },
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const href = String(url);
  if (href.startsWith(`http://127.0.0.1:${listPort}`)) return realFetch(url, opts);
  if (href.includes('openlibrary.org/search.json')) {
    const q = decodeURIComponent(new URL(href).searchParams.get('q') || '').toLowerCase();
    const hit = Object.entries(books).find(([title]) => q.includes(title))?.[1];
    return new Response(JSON.stringify({ docs: hit ? [hit] : [] }), { status: 200 });
  }
  throw new Error(`unexpected fetch ${href}`);
};

const {
  parseGoodreadsList, parsePortalistList, parseNytList, parseAmazonList, parseNprList, parsePwList,
  refreshCommunityIndex, communityTitles,
} = await import('../src/goodreads-lists.mjs');
const { loadState } = await import('../src/store.mjs');
await loadState();
const discover = await import('../src/discover.mjs');
const catalog = await import('../src/catalog.mjs');

test('parses Goodreads list titles and drops boxed sets', () => {
  const parsed = parseGoodreadsList(`
    ${bookHtml('The Lies of Locke Lamora (Gentleman Bastard, #1)', 'Scott Lynch')}
    ${bookHtml('A Name Boxed Set', 'Someone')}
    ${bookHtml('The Chronicles of Narnia C.S.Lewis 7 Book Complete Matching Box Set PB LOT', 'C.S. Lewis')}
  `);
  assert.deepEqual(parsed.map((row) => row.title), ['The Lies of Locke Lamora']);
  assert.equal(parsed[0].author, 'Scott Lynch');
});

test('parses the other public book lists', () => {
  assert.equal(parsePortalistList('<h3 class="afb__title"><span>Hyperion</span></h3><p class="afb__author"><span>By</span> Dan Simmons</p>')[0].title, 'Hyperion');
  assert.deepEqual(parseNytList('<p class="t-title"><a href="/book/x/">Hyperion</a></p><p class="t-by">Dan Simmons</p><a href="/book/y/">Blindsight</a><span class="t-rest-by">Peter Watts</span>').map((row) => row.title), ['Hyperion', 'Blindsight']);
  assert.equal(parseAmazonList('<div class="zg-grid-general-faceout"><div class="line-clamp-2">Hyperion</div><div class="line-clamp-1">Dan Simmons</div></div>')[0].author, 'Dan Simmons');
  assert.equal(parseNprList('{"@context": "https://schema.org","@type": "ItemList","itemListElement":[{"item":{"name":"Blindsight","author":"Peter Watts"}}]}')[0].title, 'Blindsight');
  assert.equal(parsePwList('<div class="nielsen-booktitle"><a href="/1">Hyperion</a></div><div>Dan Simmons, Author</div>')[0].author, 'Dan Simmons');
});

test('public Goodreads lists fill Discover fantasy and science fiction rows', async () => {
  const index = await refreshCommunityIndex();
  assert.equal(index.source, 'ready');
  assert.equal((await communityTitles('goodreads-fantasy'))[0].title, 'The Lies of Locke Lamora');
  assert.equal((await communityTitles('goodreads-scifi'))[0].title, 'Hyperion');
  assert.equal((await communityTitles('portalist-fantasy'))[0].title, 'The Name of the Wind');
  assert.equal((await communityTitles('nyt-fiction'))[0].title, 'The Name of the Wind');
  assert.match(index.errors['bookbub-popular'], /BookBub/);

  const fantasy = await discover.discoverOne('goodreads-fantasy');
  assert.ok(fantasy.items.some((book) => book.id === 'OL1W' && book.title === 'The Lies of Locke Lamora'));
  assert.ok(!fantasy.items.some((book) => /box set/i.test(book.title)));
  const scifi = await catalog.discoverRow('goodreads-scifi', 12, {});
  assert.ok(scifi.some((book) => book.id === 'OL3W'));
  await assert.rejects(() => discover.discoverOne('bookbub-popular'), (err) => err.code === 'list_failed');

  const filtered = await discover.discoverRowList({ filters: { genre: 'fantasy' } });
  assert.deepEqual(filtered.map((row) => row.id), ['trending', 'goodreads-fantasy', 'portalist-fantasy', 'fantasy']);

  const dated = await discover.discoverOne('goodreads-fantasy', { filters: { from: '2007', to: '2007' } });
  assert.ok(dated.items.every((book) => book.year === 2007));
  assert.ok(dated.items.some((book) => book.title === 'The Name of the Wind'));
  assert.ok(!dated.items.some((book) => book.title === 'The Lies of Locke Lamora'));
});

test.after(() => lists.close());
