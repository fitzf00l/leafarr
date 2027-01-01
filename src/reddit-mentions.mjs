// Count book mentions from the Reddit bot and cache the ranked titles.
import { diskCache } from './disk-cache.mjs';
import { readSubredditDocs, redditBotEnabled } from './reddit-bot.mjs';
import { decodeXml, logWarn, norm } from './util.mjs';

export const REDDIT_ROWS = [
  { id: 'reddit-fantasy', title: 'Most mentioned on r/Fantasy', subreddit: 'Fantasy', genre: 'fantasy' },
  { id: 'reddit-printsf', title: 'Most mentioned on r/printSF', subreddit: 'printSF', genre: 'science_fiction' },
];

const FRESH = 7 * 24 * 60 * 60e3;
const cache = diskCache('reddit-mentions', { max: 8 });
const STOP = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'of', 'to', 'in', 'on', 'for', 'with', 'from', 'by',
  'this', 'that', 'these', 'those', 'it', 'its', 'i', 'me', 'my', 'you', 'your', 'we', 'they',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
  'not', 'no', 'yes', 'so', 'too', 'very', 'just', 'really', 'should', 'would', 'could', 'can',
  'edit', 'source', 'deleted', 'removed', 'spoiler', 'spoilers', 'thread', 'post', 'comment',
  'book', 'books', 'series', 'novel', 'novels', 'fantasy', 'scifi', 'sci fi', 'science fiction',
  'here', 'there', 'what', 'when', 'where', 'who', 'why', 'how', 'all', 'any', 'some', 'more',
  'one', 'two', 'first', 'last', 'new', 'old', 'good', 'best', 'read', 'reading', 'recommend',
]);
const SINGLE = new Set([
  'dune', 'mistborn', 'piranesi', 'hyperion', 'blindsight', 'foundation', 'neuromancer', 'anathem',
  'ubik', 'kindred', 'neverwhere', 'elantris', 'warbreaker', 'tigana', 'sabriel', 'circe',
  'uprooted', 'spin', 'armor', 'wool', 'solaris',
]);
const SEED = {
  Fantasy: [
    'The Lies of Locke Lamora', 'The Goblin Emperor', "Assassin's Apprentice", 'Kings of the Wyld',
    'The Way of Kings', 'The Name of the Wind', 'The Blade Itself', 'Gardens of the Moon',
    'Mistborn', 'The Fifth Season', 'Gideon the Ninth', 'Piranesi', 'The Hobbit',
    'A Game of Thrones', 'Jonathan Strange and Mr Norrell', 'The Curse of Chalion',
    'Jade City', 'The Poppy War', 'Uprooted', 'Circe', 'Dune',
  ],
  printSF: [
    'Dune', 'Hyperion', 'The Dispossessed', 'The Left Hand of Darkness', 'Children of Time',
    'Blindsight', 'A Fire Upon the Deep', 'The Quantum Thief', 'Neuromancer', 'The Forever War',
    'Project Hail Mary', 'The Martian', 'Ancillary Justice', 'Leviathan Wakes', 'House of Suns',
    'Revelation Space', 'The Three-Body Problem', 'Ender\'s Game', 'Snow Crash', 'Anathem',
  ],
};
const BAD_TITLE = /\b(thread|megathread|bingo|recommendation requests?|simple questions|weekly|daily|AMA|cover art|review thread)\b/i;

export const isRedditRow = (id) => REDDIT_ROWS.some((row) => row.id === id);
export const redditRow = (id) => REDDIT_ROWS.find((row) => row.id === id) || null;
export const redditRefreshOff = () => process.env.REDDIT_MENTIONS_REFRESH === 'off';

function decode(text) {
  return decodeXml(String(text || ''));
}

function cleanCandidate(raw) {
  let title = decode(String(raw || ''))
    .replace(/^[\s"'“”‘’*]+|[\s"'“”‘’*.,;:!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  title = title.replace(/\s+\((?:book|series|novel)[^)]*\)\s*$/i, '').trim();
  if (title.length < 3 || title.length > 80) return '';
  if (BAD_TITLE.test(title)) return '';
  if (/^https?:/i.test(title) || /reddit\.com/i.test(title)) return '';
  const key = norm(title);
  if (!key || STOP.has(key)) return '';
  const words = key.split(' ').filter(Boolean);
  if (!words.length || words.length > 12) return '';
  if (words.length === 1 && !SINGLE.has(key) && (key.length < 6 || STOP.has(key))) return '';
  if (words.every((w) => STOP.has(w))) return '';
  if (/\b(came|ranked|equal|field|movies|overlayed|politics|year|place|list)\b/.test(key)) return '';
  return title;
}

function addCandidate(out, raw, author = '') {
  const title = cleanCandidate(raw);
  if (!title) return;
  const key = norm(title);
  const prev = out.get(key);
  if (!prev) out.set(key, { title, author: String(author || '').trim() });
  else if (!prev.author && author) prev.author = String(author).trim();
}

export function extractMentions(input) {
  const text = decode(String(input || ''));
  const found = new Map();
  for (const match of text.matchAll(/goodreads\.com\/book\/show\/\d+[.-]([A-Za-z0-9_'-]+)/gi)) {
    addCandidate(found, match[1].replace(/[_-]+/g, ' '));
  }
  for (const match of text.matchAll(/openlibrary\.org\/works\/OL\d+W\/([A-Za-z0-9_'-]+)/gi)) {
    addCandidate(found, match[1].replace(/[_-]+/g, ' '));
  }
  for (const match of text.matchAll(/(?:^|[\s(])\*([^*\n]{3,80})\*(?=[\s).,;:!?]|$)/g)) addCandidate(found, match[1]);
  for (const match of text.matchAll(/(?:^|[\s(])_([^_\n]{3,80})_(?=[\s).,;:!?]|$)/g)) addCandidate(found, match[1]);
  for (const match of text.matchAll(/[“"]([^”"\n]{3,80})[”"]/g)) addCandidate(found, match[1]);
  for (const match of text.matchAll(/\b([A-Z][\w'’:-]*(?:\s+[A-Z0-9][\w'’:-]*){0,10})\s+by\s+([A-Z][\w.'’-]+(?:\s+[A-Z][\w.'’-]+){0,4})/g)) {
    addCandidate(found, match[1], match[2]);
  }
  for (const match of text.matchAll(/\[(?:review|reviewed)\]\s*([^|\n]+?)(?:\s+by\s+([^|\n]+))?$/gim)) {
    addCandidate(found, match[1], match[2] || '');
  }
  for (const match of text.matchAll(/(?:^|[\s>])(?:\[\d+\]|\d+[.)])\s*([A-Z][^\[\]\n]{2,70}?)(?=\s*(?:\[\d+\]|\d+[.)]|$))/g)) {
    addCandidate(found, match[1]);
  }
  return [...found.values()];
}

function phraseHit(hay, title) {
  const needle = norm(title);
  if (!needle || needle.length < 3) return false;
  return ` ${hay} `.includes(` ${needle} `);
}

export function countMentions(docs, vocab = []) {
  const counts = new Map();
  const known = [];
  const seenVocab = new Set();
  for (const item of vocab || []) {
    const title = cleanCandidate(item.title || item);
    const key = norm(title);
    if (!title || !key || seenVocab.has(key)) continue;
    seenVocab.add(key);
    known.push({ title, author: item.author || '', key });
  }
  for (const doc of docs || []) {
    const seen = new Set();
    const text = [doc.title, doc.text].filter(Boolean).join('\n');
    const hay = norm(text);
    const hits = extractMentions(text);
    for (const word of known) {
      if (phraseHit(hay, word.title)) hits.push(word);
    }
    for (const hit of hits) {
      const key = norm(hit.title);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const prev = counts.get(key) || { title: hit.title, author: hit.author || '', mentions: 0 };
      prev.mentions += 1;
      if (!prev.author && hit.author) prev.author = hit.author;
      counts.set(key, prev);
    }
  }
  return [...counts.values()].sort((a, b) => b.mentions - a.mentions || a.title.localeCompare(b.title));
}

function pack(fantasy, printsf, meta) {
  return {
    version: 1,
    countedAt: new Date().toISOString(),
    ...meta,
    fantasy: (fantasy || []).slice(0, 80),
    printsf: (printsf || []).slice(0, 80),
  };
}

export async function refreshMentionIndex() {
  if (redditRefreshOff() || !redditBotEnabled()) return mentionIndex();
  const prev = cache.get('index')?.value || {};
  const fantasyDocs = await readSubredditDocs('Fantasy');
  const printsfDocs = await readSubredditDocs('printSF');
  const value = pack(
    countMentions(fantasyDocs, [...SEED.Fantasy, ...(prev.fantasy || [])]),
    countMentions(printsfDocs, [...SEED.printSF, ...(prev.printsf || [])]),
    {
      source: 'reddit-bot',
      documents: { fantasy: fantasyDocs.length, printsf: printsfDocs.length },
    },
  );
  if (!value.fantasy.length && !value.printsf.length) throw new Error('no_mentions');
  cache.set('index', value);
  return value;
}

export async function mentionIndex() {
  await cache.load();
  const hit = cache.get('index');
  if (hit?.value?.fantasy || hit?.value?.printsf) {
    if (Date.now() - hit.at > FRESH && redditBotEnabled() && !redditRefreshOff()) {
      cache.refresh('index', () => refreshMentionIndex());
    }
    return hit.value;
  }
  if (!redditBotEnabled() || redditRefreshOff()) return pack([], [], { source: 'empty' });
  cache.refresh('index', () => refreshMentionIndex());
  return pack([], [], { source: 'pending' });
}

export async function mentionedTitles(rowId, limit = 72) {
  const row = redditRow(rowId);
  if (!row) return [];
  const index = await mentionIndex();
  const list = row.subreddit === 'Fantasy' ? index.fantasy : index.printsf;
  return (list || []).slice(0, Math.max(1, limit));
}
