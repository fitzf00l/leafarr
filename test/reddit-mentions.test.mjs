import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const listing = (id, title, text, flair = 'Recommendation') => ({
  kind: 'Listing',
  data: { children: [{ kind: 't3', data: { id, title, selftext: text, link_flair_text: flair } }] },
});
const comments = (bodies) => ([
  listing('x', 'thread', ''),
  { kind: 'Listing', data: { children: bodies.map((body, i) => ({ kind: 't1', data: { id: `c${i}`, body, replies: '' } })) } },
]);

const reddit = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'POST' && url.pathname === '/api/v1/access_token') {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Basic ')) return send(401, { error: 'invalid_client' });
    return send(200, { access_token: 'bot-token', expires_in: 3600, token_type: 'bearer' });
  }
  if (req.headers.authorization !== 'Bearer bot-token') return send(401, { message: 'unauthorized' });
  if (url.pathname === '/r/Fantasy/hot' || url.pathname === '/r/Fantasy/new') {
    return send(200, listing('fan1', 'Best fantasy books?', 'Loved *The Lies of Locke Lamora* and The Name of the Wind.'));
  }
  if (url.pathname === '/r/printSF/hot' || url.pathname === '/r/printSF/new') {
    return send(200, listing('sf1', 'What SF should I read?', 'Hyperion by Dan Simmons is still the one. Also Blindsight.'));
  }
  if (url.pathname === '/comments/fan1') {
    return send(200, comments(['Read The Lies of Locke Lamora next.', 'The Name of the Wind if you want lyrical fantasy.']));
  }
  if (url.pathname === '/comments/sf1') {
    return send(200, comments(['Hyperion holds up.', 'Hyperion by Dan Simmons, then Blindsight.']));
  }
  return send(404, { error: 'not_found' });
});

await new Promise((ok) => reddit.listen(0, '127.0.0.1', ok));
const redditPort = reddit.address().port;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leafarr-reddit-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.LIBRARY_DIR = path.join(root, 'library');
process.env.AUDIOBOOK_DIR = path.join(root, 'audiobooks');
process.env.HARDCOVER_ENABLED = 'false';
process.env.REDDIT_CLIENT_ID = 'leafarr-bot';
process.env.REDDIT_CLIENT_SECRET = 'secret';
process.env.REDDIT_TOKEN_URL = `http://127.0.0.1:${redditPort}/api/v1/access_token`;
process.env.REDDIT_API_BASE = `http://127.0.0.1:${redditPort}`;
process.env.REDDIT_PACING = 'off';
process.env.REDDIT_COMMENT_THREADS = '2';
process.env.DISCOVER_GENRES = 'fantasy,science_fiction';

const books = {
  'the lies of locke lamora': { key: '/works/OL1W', title: 'The Lies of Locke Lamora', author_name: ['Scott Lynch'], first_publish_year: 2006, subject: ['Fantasy'] },
  'the name of the wind': { key: '/works/OL2W', title: 'The Name of the Wind', author_name: ['Patrick Rothfuss'], first_publish_year: 2007, subject: ['Fantasy'] },
  hyperion: { key: '/works/OL3W', title: 'Hyperion', author_name: ['Dan Simmons'], first_publish_year: 1989, subject: ['Science Fiction'] },
  blindsight: { key: '/works/OL4W', title: 'Blindsight', author_name: ['Peter Watts'], first_publish_year: 2006, subject: ['Science Fiction'] },
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const href = String(url);
  if (href.startsWith(`http://127.0.0.1:${redditPort}`)) return realFetch(url, opts);
  if (href.includes('openlibrary.org/search.json')) {
    const q = decodeURIComponent(new URL(href).searchParams.get('q') || '').toLowerCase();
    const hit = Object.entries(books).find(([title]) => q.includes(title))?.[1];
    return new Response(JSON.stringify({ docs: hit ? [hit] : [] }), { status: 200 });
  }
  throw new Error(`unexpected fetch ${href}`);
};

const { countMentions, extractMentions, refreshMentionIndex, mentionedTitles } = await import('../src/reddit-mentions.mjs');
const { loadState } = await import('../src/store.mjs');
await loadState();
const discover = await import('../src/discover.mjs');
const catalog = await import('../src/catalog.mjs');

test('extracts marked titles and counts each document once', () => {
  const docs = [
    { title: 'Weekly recommendations', text: 'I just finished *The Lies of Locke Lamora* by Scott Lynch.' },
    { title: 'What are you reading', text: 'Still on The Lies of Locke Lamora, and also "The Name of the Wind".' },
    { title: 'Review', text: '[Review] The Goblin Emperor by Katherine Addison' },
  ];
  const extracted = extractMentions(docs[0].text).map((hit) => hit.title);
  assert.ok(extracted.some((title) => /lies of locke lamora/i.test(title)));
  const ranked = countMentions(docs, ['The Lies of Locke Lamora', 'The Name of the Wind', 'The Goblin Emperor']);
  assert.equal(ranked[0].title, 'The Lies of Locke Lamora');
  assert.equal(ranked[0].mentions, 2);
  assert.ok(ranked.some((row) => row.title === 'The Name of the Wind' && row.mentions === 1));
  assert.ok(ranked.some((row) => row.title === 'The Goblin Emperor' && row.author === 'Katherine Addison'));
});

test('the Reddit bot reads both subreddits and Discover matches the counted books', async () => {
  const index = await refreshMentionIndex();
  assert.equal(index.source, 'reddit-bot');
  assert.ok(index.fantasy[0].mentions >= 1);
  assert.equal((await mentionedTitles('reddit-fantasy'))[0].title, 'The Lies of Locke Lamora');
  assert.equal((await mentionedTitles('reddit-printsf'))[0].title, 'Hyperion');

  const fantasy = await discover.discoverOne('reddit-fantasy');
  assert.ok(fantasy.items.some((book) => book.id === 'OL1W' && book.title === 'The Lies of Locke Lamora'));
  const scifi = await catalog.discoverRow('reddit-printsf', 12, {});
  assert.ok(scifi.some((book) => book.id === 'OL3W'));

  const filtered = await discover.discoverRowList({ filters: { genre: 'fantasy' } });
  assert.deepEqual(filtered.map((row) => row.id), ['trending', 'reddit-fantasy', 'goodreads-fantasy', 'fantasy']);
});

test.after(() => reddit.close());
