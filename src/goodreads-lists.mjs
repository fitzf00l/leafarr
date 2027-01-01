// Public Goodreads community lists for Discover fantasy and science fiction rows.
import { diskCache } from './disk-cache.mjs';
import { decodeXml, fetchText, logWarn, stripHtml } from './util.mjs';

export const COMMUNITY_ROWS = [
  {
    id: 'goodreads-fantasy',
    title: 'Popular fantasy on Goodreads',
    genre: 'fantasy',
    list: 'fantasy',
    url: () => process.env.GOODREADS_FANTASY_URL || 'https://www.goodreads.com/list/show/50.The_Best_Epic_Fantasy_fiction_',
  },
  {
    id: 'goodreads-scifi',
    title: 'Popular science fiction on Goodreads',
    genre: 'science_fiction',
    list: 'scifi',
    url: () => process.env.GOODREADS_SCIFI_URL || 'https://www.goodreads.com/list/show/19341.Best_Science_Fiction',
  },
];

const FRESH = 7 * 24 * 60 * 60e3;
const cache = diskCache('goodreads-lists', { max: 4 });
const UA = () => process.env.GOODREADS_USER_AGENT || 'Leafarr/0.6.10 (book request manager; public list reader)';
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
  if (title.length < 2 || title.length > 120) return '';
  return title;
}

export function parseGoodreadsList(html) {
  const found = [];
  const seen = new Set();
  for (const match of String(html || '').matchAll(BOOK)) {
    const title = cleanListTitle(match[1]);
    const author = textOf(match[2]);
    const key = `${title.toLowerCase()}|${author.toLowerCase()}`;
    if (!title || seen.has(key)) continue;
    seen.add(key);
    found.push({ title, author, mentions: found.length ? Math.max(1, 100 - found.length) : 100 });
  }
  return found;
}

function pack(fantasy, scifi, meta) {
  return {
    version: 1,
    countedAt: new Date().toISOString(),
    ...meta,
    fantasy: (fantasy || []).slice(0, 80),
    scifi: (scifi || []).slice(0, 80),
  };
}

async function readList(row) {
  const html = await fetchText(row.url(), {
    headers: { 'user-agent': UA(), accept: 'text/html' },
  }, 20000);
  const books = parseGoodreadsList(html);
  if (!books.length) throw new Error(`goodreads_${row.list}_empty`);
  return books;
}

export async function refreshCommunityIndex() {
  if (communityRefreshOff()) return communityIndex();
  const prev = cache.get('index')?.value || {};
  let fantasy = prev.fantasy || [];
  let scifi = prev.scifi || [];
  const errors = [];
  try { fantasy = await readList(COMMUNITY_ROWS[0]); } catch (e) {
    errors.push(e.message || 'fantasy');
    logWarn('Goodreads fantasy list failed:', e.code || e.message);
  }
  try { scifi = await readList(COMMUNITY_ROWS[1]); } catch (e) {
    errors.push(e.message || 'scifi');
    logWarn('Goodreads science fiction list failed:', e.code || e.message);
  }
  if (!fantasy.length && !scifi.length) throw new Error(errors[0] || 'goodreads_empty');
  const value = pack(fantasy, scifi, { source: 'goodreads', errors });
  cache.set('index', value);
  return value;
}

export async function communityIndex() {
  await cache.load();
  const hit = cache.get('index');
  if (hit?.value?.fantasy || hit?.value?.scifi) {
    if (Date.now() - hit.at > FRESH && !communityRefreshOff()) {
      cache.refresh('index', () => refreshCommunityIndex());
    }
    return hit.value;
  }
  if (communityRefreshOff()) return pack([], [], { source: 'empty' });
  cache.refresh('index', () => refreshCommunityIndex());
  return pack([], [], { source: 'pending' });
}

export async function communityTitles(rowId, limit = 72) {
  const row = communityRow(rowId);
  if (!row) return [];
  const index = await communityIndex();
  const list = row.list === 'fantasy' ? index.fantasy : index.scifi;
  return (list || []).slice(0, Math.max(1, limit));
}
