// Public book lists for Discover. Each source is a page that can be read without an account.
import { diskCache } from './disk-cache.mjs';
import { decodeXml, fetchText, logWarn, stripHtml } from './util.mjs';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

export const COMMUNITY_ROWS = [
  {
    id: 'goodreads-fantasy',
    title: 'Popular fantasy on Goodreads',
    genre: 'fantasy',
    url: () => process.env.GOODREADS_FANTASY_URL || 'https://www.goodreads.com/list/show/50.The_Best_Epic_Fantasy_fiction_',
    parse: (html) => parseGoodreadsList(html),
  },
  {
    id: 'goodreads-scifi',
    title: 'Popular science fiction on Goodreads',
    genre: 'science_fiction',
    url: () => process.env.GOODREADS_SCIFI_URL || 'https://www.goodreads.com/list/show/19341.Best_Science_Fiction',
    parse: (html) => parseGoodreadsList(html),
  },
  {
    id: 'portalist-fantasy',
    title: 'Best fantasy on The Portalist',
    genre: 'fantasy',
    url: () => process.env.PORTALIST_FANTASY_URL || 'https://theportalist.com/best-fantasy-books',
    parse: (html) => parsePortalistList(html),
  },
  {
    id: 'portalist-scifi',
    title: 'Best science fiction on The Portalist',
    genre: 'science_fiction',
    url: () => process.env.PORTALIST_SCIFI_URL || 'https://theportalist.com/best-science-fiction-books-ever',
    parse: (html) => parsePortalistList(html),
  },
  {
    id: 'nyt-fiction',
    title: 'New York Times fiction best sellers',
    genre: '',
    url: () => process.env.NYT_FICTION_URL || '',
    parse: (html) => parseNytList(html),
  },
  {
    id: 'amazon-books',
    title: 'Amazon best sellers in books',
    genre: '',
    url: () => process.env.AMAZON_BOOKS_URL || 'https://www.amazon.com/gp/bestsellers/books/',
    fallbackUrl: () => process.env.AMAZON_KINDLE_URL || 'https://www.amazon.com/gp/bestsellers/digital-text/',
    parse: (html) => parseAmazonList(html),
  },
  {
    id: 'bookbub-popular',
    title: 'Popular books on BookBub',
    genre: '',
    url: () => process.env.BOOKBUB_URL || 'https://www.bookbub.com/popular-and-trending',
    parse: (html) => parseBookBubList(html),
  },
  {
    id: 'npr-books',
    title: 'NPR Books We Love',
    genre: '',
    url: () => process.env.NPR_BOOKS_URL || 'https://apps.npr.org/best-books/',
    parse: (html) => parseNprList(html),
  },
  {
    id: 'pw-fiction',
    title: 'Publishers Weekly fiction best sellers',
    genre: '',
    url: () => process.env.PW_FICTION_URL || 'https://www.publishersweekly.com/pw/nielsen/hardcoverfiction.html',
    parse: (html) => parsePwList(html),
  },
];

const FRESH = 7 * 24 * 60 * 60e3;
const cache = diskCache('goodreads-lists', { max: 4 });
const BOOK = /class="bookTitle"[\s\S]*?<span[^>]*itemprop=['"]name['"][^>]*>([\s\S]*?)<\/span>[\s\S]*?class="authorName"[\s\S]*?<span[^>]*itemprop=['"]name['"][^>]*>([\s\S]*?)<\/span>/gi;

export const isCommunityRow = (id) => COMMUNITY_ROWS.some((row) => row.id === id);
export const communityRow = (id) => COMMUNITY_ROWS.find((row) => row.id === id) || null;
export const communityRefreshOff = () => process.env.GOODREADS_REFRESH === 'off';

function textOf(raw) {
  return decodeXml(stripHtml(String(raw || ''))).replace(/\s+/g, ' ').trim();
}

function cleanListTitle(raw) {
  let title = textOf(raw);
  title = title.replace(/\s*\([^)]*#\s*\d+[^)]*\)\s*$/g, '').trim();
  title = title.replace(/\s*\([^)]*(?:series|trilogy|cycle|saga)[^)]*\)\s*$/i, '').trim();
  if (/boxed set|box set|books? collection|\bomnibus\b|\b\d+\s*books?\b.*\b(set|lot)\b/i.test(title)) return '';
  if (title.length < 2 || title.length > 160) return '';
  return title;
}

function collect(pairs) {
  const found = [];
  const seen = new Set();
  for (const [rawTitle, rawAuthor] of pairs) {
    const title = cleanListTitle(rawTitle);
    const author = textOf(rawAuthor).replace(/^by\s+/i, '').replace(/,\s*Author$/i, '').trim();
    const key = `${title.toLowerCase()}|${author.toLowerCase()}`;
    if (!title || /^\[.*\]$/.test(title) || seen.has(key)) continue;
    seen.add(key);
    found.push({ title, author, mentions: found.length ? Math.max(1, 100 - found.length) : 100 });
  }
  return found;
}

export function parseGoodreadsList(html) {
  return collect([...String(html || '').matchAll(BOOK)].map((match) => [match[1], match[2]]));
}

export function parsePortalistList(html) {
  const pairs = [...String(html || '').matchAll(/<h3[^>]*afb__title[^>]*>\s*<span>([\s\S]*?)<\/span>\s*<\/h3>\s*<p[^>]*afb__author[^>]*>[\s\S]*?<\/span>\s*(?:<!-- -->)?([\s\S]*?)<\/p>/gi)];
  return collect(pairs.map((match) => [match[1], match[2]]));
}

export function parseNytList(html) {
  const text = String(html || '');
  const pairs = [];
  const first = text.match(/class="t-title"[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="t-by"[^>]*>([\s\S]*?)<\/p>/i);
  if (first) pairs.push([first[1], first[2]]);
  for (const match of text.matchAll(/<a href="\/book\/[^"]+">([^<]+)<\/a>\s*<span class="t-rest-by">([^<]+)<\/span>/gi)) {
    pairs.push([match[1], match[2]]);
  }
  return collect(pairs);
}

export function parseAmazonList(html) {
  const text = String(html || '');
  if (/captcha|robot check|enter the characters/i.test(text) && !/zg-grid-general-faceout/.test(text)) {
    throw new Error('Amazon did not return the bestseller list.');
  }
  const pairs = [];
  for (const block of text.split(/zg-grid-general-faceout|p13n-sc-uncoverable-faceout/).slice(1)) {
    const texts = [...block.matchAll(/line-clamp[^"]*"[^>]*>([^<]+)</g)]
      .map((match) => textOf(match[1]))
      .filter((value) => value && !value.includes('{'));
    if (texts.length >= 2) pairs.push([texts[0], texts[1]]);
    else if (texts.length === 1) pairs.push([texts[0], '']);
  }
  return collect(pairs);
}

export function parseBookBubList(html) {
  const text = String(html || '');
  if (/just a moment|cf-browser-verification|challenge-platform/i.test(text)) {
    throw new Error('BookBub blocked this list request.');
  }
  const pairs = [];
  for (const match of text.matchAll(/"title"\s*:\s*"([^"]+)"\s*,\s*"author"\s*:\s*"([^"]+)"/g)) {
    pairs.push([match[1], match[2]]);
  }
  for (const match of text.matchAll(/<(?:h2|h3|a)[^>]*>([^<]{2,120})<\/(?:h2|h3|a)>\s*<(?:p|span|div)[^>]*>\s*(?:by\s+)?([^<]{2,80})</gi)) {
    pairs.push([match[1], match[2]]);
  }
  return collect(pairs);
}

export function parseNprList(html) {
  const text = String(html || '');
  const block = text.match(/\{"@context":\s*"https:\/\/schema.org","@type":\s*"ItemList"[\s\S]*?\}\]\}/);
  if (!block) return [];
  try {
    const data = JSON.parse(block[0]);
    return collect((data.itemListElement || []).map((entry) => [entry?.item?.name, entry?.item?.author]));
  } catch {
    return [];
  }
}

export function parsePwList(html) {
  const pairs = [...String(html || '').matchAll(/class="nielsen-booktitle">\s*([\s\S]*?)<\/div>\s*<div>\s*([\s\S]*?)<\/div>/gi)];
  return collect(pairs.map((match) => [match[1], match[2]]));
}

function pack(lists, errors, meta = {}) {
  return {
    version: 2,
    countedAt: new Date().toISOString(),
    source: 'ready',
    lists,
    errors,
    ...meta,
  };
}

function fromCache(value) {
  if (value?.lists) return value;
  if (value?.fantasy || value?.scifi) {
    return pack({
      'goodreads-fantasy': value.fantasy || [],
      'goodreads-scifi': value.scifi || [],
    }, {}, { source: value.source === 'pending' ? 'pending' : 'ready' });
  }
  return null;
}

const indexComplete = (hit) => hit?.lists && COMMUNITY_ROWS.every((row) => Array.isArray(hit.lists[row.id]));

async function fetchHtml(url) {
  return fetchText(url, {
    headers: { 'user-agent': BROWSER_UA, accept: 'text/html,application/xhtml+xml' },
  }, 20000);
}

async function nytUrl() {
  if (process.env.NYT_FICTION_URL) return process.env.NYT_FICTION_URL;
  const home = await fetchHtml('https://bestsellers.io/');
  const weeks = [...home.matchAll(/\/week\/(\d{4}-\d{2}-\d{2})\//g)].map((match) => match[1]).sort();
  const latest = weeks.at(-1);
  if (!latest) throw new Error('The New York Times list page could not be found.');
  return `https://bestsellers.io/week/${latest}/`;
}

async function readRow(row) {
  const urls = [];
  if (row.id === 'nyt-fiction') urls.push(await nytUrl());
  else urls.push(row.url());
  if (row.fallbackUrl) urls.push(row.fallbackUrl());
  let last = 'This list could not be read.';
  for (const url of urls) {
    if (!url) continue;
    try {
      const html = await fetchHtml(url);
      const books = row.parse(html);
      if (books.length) return books;
      last = `${row.title} returned no titles.`;
    } catch (e) {
      last = e.status ? `${row.title} could not be read.` : (e.message || last);
    }
  }
  throw new Error(last);
}

export async function refreshCommunityIndex() {
  if (communityRefreshOff()) return communityIndex();
  const prev = fromCache(cache.get('index')?.value) || pack({}, {});
  const lists = { ...(prev.lists || {}) };
  const errors = {};
  await Promise.all(COMMUNITY_ROWS.map(async (row) => {
    try {
      lists[row.id] = await readRow(row);
    } catch (e) {
      errors[row.id] = e.message || `${row.title} could not be read.`;
      logWarn(`${row.title} failed:`, e.code || e.message);
      if (!lists[row.id]?.length) lists[row.id] = [];
    }
  }));
  const any = COMMUNITY_ROWS.some((row) => lists[row.id]?.length);
  if (!any) throw new Error(Object.values(errors)[0] || 'lists_empty');
  const value = pack(lists, errors);
  cache.set('index', value);
  return value;
}

export async function communityIndex({ wait = false } = {}) {
  await cache.load();
  const hit = fromCache(cache.get('index')?.value);
  if (indexComplete(hit) && Object.values(hit.lists).some((list) => list?.length)) {
    if (Date.now() - (cache.get('index')?.at || 0) > FRESH && !communityRefreshOff()) {
      cache.refresh('index', () => refreshCommunityIndex());
    }
    return hit;
  }
  if (communityRefreshOff()) return hit || pack({}, {}, { source: 'empty' });
  const pending = cache.refresh('index', () => refreshCommunityIndex());
  if (!wait) return hit?.lists ? { ...hit, source: indexComplete(hit) ? hit.source : 'pending' } : pack({}, {}, { source: 'pending' });
  await pending;
  return fromCache(cache.get('index')?.value) || pack({}, Object.fromEntries(COMMUNITY_ROWS.map((row) => [row.id, 'This list could not be read.'])), { source: 'empty' });
}

export async function communityTitles(rowId, limit = 72) {
  const row = communityRow(rowId);
  if (!row) return [];
  let index = await communityIndex();
  if (!(index.lists?.[rowId] || []).length && !index.errors?.[rowId]) {
    index = await communityIndex({ wait: true });
  }
  const titles = index.lists?.[rowId] || [];
  if (!titles.length && index.errors?.[rowId]) {
    throw Object.assign(new Error(index.errors[rowId]), { code: 'list_failed' });
  }
  return titles.slice(0, Math.max(1, limit));
}
