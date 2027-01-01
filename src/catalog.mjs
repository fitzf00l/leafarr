// Catalog facade: Hardcover when configured, otherwise Open Library
import crypto from 'node:crypto';
import { state } from './store.mjs';
import { cached, cleanTitle, fetchJson, isBackground, langName, norm, priorityQueue, stripHtml } from './util.mjs';
import { diskCache } from './disk-cache.mjs';
import * as hardcover from './hardcover.mjs';
import { backoffUntil, forgive } from './hardcover-limit.mjs';
import { isComicBook } from './hardcover.mjs';
import { applyDiscoverFilters, catalogFiltersActive } from './discover-filters.mjs';
import { COMMUNITY_ROWS, communityRow, communityTitles, isCommunityRow } from './goodreads-lists.mjs';

export const validBookId = (id) => /^(OL\d+W|HC\d+)$/.test(String(id || ''));
export const validAuthorId = (id) => /^(OL\d+A|HC\d+)$/.test(String(id || ''));
export const validSeriesId = (id) => /^HC\d+$/.test(String(id || ''));
export const catalogName = () => (hardcover.hardcoverEnabled() ? 'Hardcover' : 'Open Library');

export const catalogId = () => (hardcover.hardcoverEnabled()
  ? `hc-${crypto.createHash('sha256').update(String(state.settings.hardcover.apiToken).trim()).digest('hex').slice(0, 10)}`
  : 'ol');

const OL = 'https://openlibrary.org';
const UA = { 'User-Agent': 'Leafarr/0.4 (book request manager; +https://openlibrary.org)' };
const SEARCH_FIELDS = 'key,title,author_name,author_key,cover_i,first_publish_year,isbn,language,series_name,series_position,number_of_pages_median,subject,publisher';
const filterPart = (filters) => (catalogFiltersActive(filters)
  ? `:${filters.from || ''}:${filters.to || ''}:${String(filters.publisher || '').toLowerCase()}:${filters.genre || ''}`
  : '');

function olYearQuery(filters = {}) {
  if (!filters.from && !filters.to) return '';
  const from = (filters.from || '0').slice(0, 4);
  const to = (filters.to || '9999').slice(0, 4);
  return ` first_publish_year:[${from} TO ${to}]`;
}

function olPublisherQuery(filters = {}) {
  const publisher = String(filters.publisher || '').replace(/["\\]/g, '').trim();
  return publisher ? ` publisher:"${publisher}"` : '';
}

export const GENRES = [
  { id: 'fantasy', name: 'Fantasy' },
  { id: 'science_fiction', name: 'Science fiction' },
  { id: 'mystery_and_detective_stories', name: 'Mystery' },
  { id: 'romance', name: 'Romance' },
  { id: 'thriller', name: 'Thriller' },
  { id: 'horror', name: 'Horror' },
  { id: 'history', name: 'History' },
  { id: 'biography', name: 'Biography' },
  { id: 'young_adult_fiction', name: 'Young adult' },
  { id: 'children', name: 'Children' },
  { id: 'poetry', name: 'Poetry' },
  { id: 'philosophy', name: 'Philosophy' },
  { id: 'cooking', name: 'Cooking' },
  { id: 'travel', name: 'Travel' },
];

const workId = (key) => String(key || '').replace(/^\/works\//, '').replace(/\/$/, '');
const coverUrl = (id, size = 'M') => (id ? `https://covers.openlibrary.org/b/id/${id}-${size}.jpg` : '');

function fromSearchDoc(d) {
  const id = workId(d.key);
  return {
    id,
    title: d.title || 'Untitled',
    authors: d.author_name || [],
    authorKeys: d.author_key || [],
    authorIds: (d.author_key || []).map((k) => String(k).replace(/^\/authors\//, '')),
    cover: coverUrl(d.cover_i),
    year: d.first_publish_year || null,
    isbn: (d.isbn || [])[0] || '',
    languages: (d.language || []).map(langName),
    series: d.series_name?.[0] ? { title: d.series_name[0], seq: d.series_position?.[0] || '' } : null,
    pages: d.number_of_pages_median || null,
    subjects: (d.subject || []).slice(0, 8),
    publisher: (d.publisher || [])[0] || '',
    publishers: d.publisher || [],
  };
}

function fromSubjectWork(w) {
  return {
    id: workId(w.key),
    title: w.title || 'Untitled',
    authors: (w.authors || []).map((a) => a.name).filter(Boolean),
    authorKeys: (w.authors || []).map((a) => String(a.key || '').replace(/^\/authors\//, '')),
    cover: coverUrl(w.cover_id),
    year: w.first_publish_year || null,
    isbn: '',
    languages: [],
    series: null,
    pages: null,
    subjects: [],
  };
}

const olBackground = priorityQueue({ gap: 300 });
function olFetch(url) {
  const run = () => fetchJson(url, { headers: UA }, 20000);
  return isBackground() ? olBackground(run) : run();
}

async function ol(path) {
  return olFetch(`${OL}${path}`);
}

export async function searchCatalog(q, { limit = 24 } = {}) {
  if (hardcover.hardcoverEnabled()) return hardcover.searchCatalog(q, { limit });
  const query = String(q || '').trim();
  if (!query) return [];
  return cached(`search:${query.toLowerCase()}:${limit}`, 10 * 60e3, async () => {
    const isbn = query.replace(/[-\s]/g, '');
    const url = /^\d{9}[\dXx]$|^\d{13}$/.test(isbn)
      ? `${OL}/search.json?isbn=${encodeURIComponent(isbn)}&limit=${limit}&fields=${SEARCH_FIELDS}`
      : `${OL}/search.json?q=${encodeURIComponent(query)}&limit=${limit}&fields=${SEARCH_FIELDS}`;
    const d = await olFetch(url);
    return (d.docs || []).map(fromSearchDoc).filter((b) => /^OL\d+W$/.test(b.id) && !isComicBook(b));
  });
}

export async function subjectBooks(subject, { limit = 18, offset = 0, row = false, filters } = {}) {
  if (hardcover.hardcoverEnabled()) return hardcover.subjectBooks(subject, { limit, offset, row, filters });
  const id = String(subject || '').trim().toLowerCase().replace(/\s+/g, '_');
  if (!id) return [];
  const start = Math.max(0, Number(offset) || 0);
  const filtered = catalogFiltersActive(filters);
  const want = filtered ? Math.min(100, Math.max(limit, limit * 2)) : limit;
  return cached(`subject:${id}:${want}:${start}${filterPart(filters)}`, 30 * 60e3, async () => {
    const q = `subject:${id.replace(/_/g, ' ')}${olYearQuery(filters)}${olPublisherQuery(filters)}`;
    const d = await olFetch(`${OL}/search.json?q=${encodeURIComponent(q)}&limit=${want}&offset=${start}&fields=${SEARCH_FIELDS}`);
    const items = applyDiscoverFilters(
      (d.docs || []).map(fromSearchDoc).filter((b) => /^OL\d+W$/.test(b.id) && !isComicBook(b)),
      filters,
      { rowId: id },
    );
    if (items.length) return items.slice(0, limit);
    const fallback = await ol(`/subjects/${encodeURIComponent(id)}.json?limit=${want}&offset=${start}`);
    return applyDiscoverFilters(
      (fallback.works || []).map(fromSubjectWork).filter((b) => b.id && !isComicBook(b)),
      filters,
      { rowId: id },
    ).slice(0, limit);
  });
}

async function enrichOlBooks(books) {
  const keys = [...new Set((books || []).map((b) => b.id).filter((id) => /^OL\d+W$/.test(id)))];
  if (!keys.length) return books;
  const q = `key:(${keys.map((id) => `/works/${id}`).join(' OR ')})`;
  const d = await olFetch(`${OL}/search.json?q=${encodeURIComponent(q)}&limit=${keys.length}&fields=${SEARCH_FIELDS}`);
  const byId = new Map((d.docs || []).map(fromSearchDoc).map((b) => [b.id, b]));
  return books.map((book) => {
    const extra = byId.get(book.id);
    return extra ? { ...book, ...extra, cover: book.cover || extra.cover, authors: book.authors?.length ? book.authors : extra.authors } : book;
  });
}

export async function trendingBooks({ limit = 18, filters } = {}) {
  if (hardcover.hardcoverEnabled()) return hardcover.trendingBooks({ limit, filters });
  const filtered = catalogFiltersActive(filters);
  const want = filtered ? Math.min(100, Math.max(limit, limit * 2)) : limit;
  return cached(`trending:${want}${filterPart(filters)}`, 30 * 60e3, async () => {
    const d = await ol(`/trending/daily.json?limit=${want}`);
    let items = (d.works || []).map((w) => fromSearchDoc({
      key: w.key, title: w.title, author_name: w.author_name, author_key: w.author_key,
      cover_i: w.cover_i, first_publish_year: w.first_publish_year, subject: w.subject,
      ratings_average: w.ratings_average, ratings_count: w.ratings_count, format: w.format, ebook_count_i: w.ebook_count_i,
    })).filter((b) => b.id && !isComicBook(b));
    if (filtered && (filters.genre || filters.publisher)) items = await enrichOlBooks(items);
    return applyDiscoverFilters(items, filters, { rowId: 'trending' }).slice(0, limit);
  });
}

export function discoverPlan(genres, filters) {
  const hc = hardcover.hardcoverEnabled();
  const rows = hc ? hardcover.SHELVES.map(({ id, title }) => ({ id, title })) : [];
  rows.push({ id: 'trending', title: hc ? 'Trending this week' : 'Trending today' });
  for (const row of COMMUNITY_ROWS) rows.push({ id: row.id, title: row.title });
  const genre = filters?.genre || '';
  const list = genre ? [genre] : (genres || []);
  for (const g of list) {
    if (rows.some((r) => r.id === g)) continue;
    const meta = GENRES.find((x) => x.id === g) || { id: g, name: g.replace(/_/g, ' ') };
    rows.push({ id: meta.id, title: meta.name });
  }
  if (!genre) return rows;
  return rows.filter((r) => r.id === 'trending' || r.id === genre || hardcover.SHELVES.some((s) => s.id === r.id) || communityRow(r.id)?.genre === genre);
}

const matchCache = diskCache('catalog-matches', { max: 4000 });
const MATCH_HIT = 7 * 24 * 60 * 60e3;
const MATCH_MISS = 24 * 60 * 60e3;

async function matchMentionedBook(hit) {
  const title = String(hit?.title || '').trim();
  if (!title) return null;
  await matchCache.load();
  const key = `${catalogId()}:${norm(cleanTitle(title))}:${norm(hit.author || '')}`;
  const stored = matchCache.get(key);
  if (stored && Date.now() - stored.at < (stored.value?.miss ? MATCH_MISS : MATCH_HIT)) {
    return stored.value?.miss ? null : { ...stored.value, mentions: hit.mentions || 0 };
  }
  const query = [title, hit.author].filter(Boolean).join(' ');
  const books = await searchCatalog(query, { limit: 6 }).catch(() => []);
  const want = norm(cleanTitle(title));
  const author = norm(hit.author || '');
  const scored = [];
  for (const book of books) {
    const got = norm(cleanTitle(book.title));
    let score = 0;
    if (got === want) score += 8;
    else if (got.startsWith(want) || want.startsWith(got)) score += 4;
    if (author && (book.authors || []).some((name) => {
      const have = norm(name);
      return have === author || have.includes(author) || author.includes(have);
    })) score += 3;
    if (score >= 4) scored.push({ book, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const match = scored[0]?.book;
  matchCache.set(key, match || { miss: true });
  return match ? { ...match, mentions: hit.mentions || 0 } : null;
}

async function rankedBooks(titles, limit, filters, rowId, onProgress) {
  const books = [];
  const seen = new Set();
  const lanes = hardcover.hardcoverEnabled() ? 1 : 4;
  let cursor = 0;
  let done = 0;
  const kept = () => applyDiscoverFilters(books, filters, { rowId });
  const enough = () => kept().length >= limit;
  const report = () => onProgress?.({
    stage: 'match',
    label: `Matching ${done} of ${titles.length}`,
    done,
    total: titles.length,
    matched: kept().length,
    books: kept().slice(0, limit),
  });
  const worker = async () => {
    while (cursor < titles.length && !enough()) {
      const hit = titles[cursor];
      cursor += 1;
      const book = await matchMentionedBook(hit);
      done += 1;
      if (book && !seen.has(book.id) && !isComicBook(book) && !/\b(boxed set|box set|omnibus|complete matching)\b/i.test(book.title || '')) {
        seen.add(book.id);
        books.push(book);
      }
      report();
      if (enough()) break;
    }
  };
  await Promise.all(Array.from({ length: Math.min(lanes, titles.length || 1) }, () => worker()));
  return kept().slice(0, limit);
}

async function communityBooks(id, limit, filters, onProgress) {
  onProgress?.({ stage: 'list', label: 'Reading the list…', done: 0, total: 0, matched: 0, books: [] });
  const titles = await communityTitles(id, Math.max(limit * 2, catalogFiltersActive(filters) ? 120 : 48));
  onProgress?.({ stage: 'match', label: `Matching 0 of ${titles.length}`, done: 0, total: titles.length, matched: 0, books: [] });
  return rankedBooks(titles, limit, filters, communityRow(id)?.genre || id, onProgress);
}

export const isShelf = (id) => hardcover.SHELVES.some((x) => x.id === id);

export async function discoverRow(id, limit, filters, onProgress) {
  if (id === 'trending') return trendingBooks({ limit, filters });
  if (isShelf(id)) return hardcover.hardcoverEnabled() ? hardcover.shelfRow(id, limit, filters) : [];
  if (isCommunityRow(id)) return communityBooks(id, limit, filters, onProgress);
  onProgress?.({ stage: 'catalog', label: 'Loading books…', done: 0, total: 0, matched: 0 });
  return subjectBooks(id, { limit, row: true, filters });
}

export async function readDiscoverIds() {
  return hardcover.hardcoverEnabled() ? hardcover.readBookIds() : [];
}

// Cheap wizard lookup: one search per query.
export async function lookupOne(kind, q) {
  if (hardcover.hardcoverEnabled()) return hardcover.lookup(kind, q);
  if (kind === 'author') return searchAuthors(q, { limit: 8 });
  if (kind === 'title') return searchCatalog(q, { limit: 8 });
  return [];
}
// When background catalog work will resume after being rate limited, or 0.
export const catalogBackoffUntil = () => (hardcover.hardcoverEnabled() ? backoffUntil() : 0);
export const retryCatalog = () => forgive();
export const canMatchSeries = () => hardcover.hardcoverEnabled();

export const ownedDiscoverBook = (book) =>
  book?.library?.ebook?.state === 'available' || book?.library?.audiobook?.state === 'available';

export function fillDiscoverRow(items, limit, hideOwned) {
  const kept = hideOwned ? (items || []).filter((book) => !ownedDiscoverBook(book)) : (items || []);
  return kept.slice(0, limit);
}

const descText = (d) => (typeof d === 'string' ? d : d?.value || '');

async function authorName(key) {
  const id = String(key || '').replace(/^\/authors\//, '');
  if (!id) return '';
  return cached(`author:${id}`, 24 * 60 * 60e3, async () => {
    const a = await ol(`/authors/${id}.json`).catch(() => null);
    return a?.name || '';
  });
}

function editionLang(ed) {
  const key = ed.languages?.[0]?.key || '';
  return langName(key.replace(/^\/languages\//, ''));
}

function isEbookFormat(fmt) {
  return /ebook|e-book|kindle|electronic|digital/i.test(String(fmt || ''));
}

function isAudiobookFormat(fmt) {
  return /audio|audible|mp3|m4b|spoken/i.test(String(fmt || ''));
}

export async function getBook(id) {
  if (/^HC\d+$/i.test(String(id || ''))) return hardcover.getBook(id);
  const workKey = workId(id);
  if (!/^OL\d+W$/.test(workKey)) throw Object.assign(new Error('invalid_book'), { code: 'invalid_book' });
  return cached(`book:${workKey}`, 30 * 60e3, async () => {
    const work = await ol(`/works/${workKey}.json`);
    const authors = [];
    const authorIds = [];
    for (const a of work.authors || []) {
      const key = String(a.author?.key || '').replace(/^\/authors\//, '');
      const name = await authorName(a.author?.key);
      if (name) authors.push(name);
      if (/^OL\d+A$/.test(key)) authorIds.push(key);
    }
    const editionsRaw = await ol(`/works/${workKey}/editions.json?limit=40`).catch(() => ({ entries: [] }));
    const editions = (editionsRaw.entries || []).map((ed) => ({
      id: String(ed.key || '').replace(/^\/books\//, ''),
      title: ed.title || work.title,
      language: editionLang(ed),
      format: ed.physical_format || '',
      ebook: isEbookFormat(ed.physical_format),
      audiobook: isAudiobookFormat(ed.physical_format),
      isbn: (ed.isbn_13 || ed.isbn_10 || [])[0] || '',
      publisher: (ed.publishers || [])[0] || '',
      year: String(ed.publish_date || '').match(/\d{4}/)?.[0] || '',
      pages: ed.number_of_pages || null,
      cover: coverUrl(ed.covers?.[0], 'L'),
    }));
    const want = langName(state.settings?.general?.contentLanguage || 'english');
    const langScore = (e) => (e.language === want ? 4 : e.language === 'english' ? 2 : 0) + (e.ebook ? 2 : 0) + (e.isbn ? 1 : 0);
    editions.sort((a, b) => langScore(b) - langScore(a));
    const pick = editions[0] || null;
    const book = {
      id: workKey,
      title: work.title || 'Untitled',
      authors,
      authorIds,
      description: stripHtml(descText(work.description)),
      subjects: (work.subjects || []).filter((s) => !/^nyt:|^award:|^series:/i.test(s)).slice(0, 12),
      cover: coverUrl(work.covers?.find((c) => c > 0), 'L') || pick?.cover || '',
      year: pick?.year || null,
      isbn: pick?.isbn || '',
      language: pick?.language || 'english',
      pages: pick?.pages || null,
      series: null,
      editions: [
        ...editions.filter((e) => e.ebook).slice(0, 12),
        ...editions.filter((e) => e.audiobook).slice(0, 8),
        ...editions.filter((e) => !e.ebook && !e.audiobook).slice(0, 8),
      ],
    };
    if (isComicBook({ title: work.title, subjects: work.subjects || [] })) {
      throw Object.assign(new Error('invalid_book'), { code: 'invalid_book' });
    }
    return book;
  });
}

export async function searchAuthors(q, { limit = 12 } = {}) {
  if (hardcover.hardcoverEnabled()) return hardcover.searchAuthors(q, { limit });
  const query = String(q || '').trim();
  if (!query) return [];
  return cached(`ol:authors:${query.toLowerCase()}:${limit}`, 10 * 60e3, async () => {
    const d = await olFetch(`${OL}/search/authors.json?q=${encodeURIComponent(query)}&limit=${limit}`);
    return (d.docs || []).map((a) => ({
      foreignId: String(a.key || '').replace(/^\/authors\//, ''),
      name: a.name || 'Unknown',
      image: '',
      booksCount: a.work_count || 0,
      overview: '',
    })).filter((a) => /^OL\d+A$/.test(a.foreignId));
  });
}

export async function getAuthor(id) {
  if (/^HC\d+$/i.test(String(id || ''))) return hardcover.getAuthor(id);
  const key = String(id || '').replace(/^\/authors\//, '');
  if (!/^OL\d+A$/.test(key)) throw Object.assign(new Error('invalid_author'), { code: 'invalid_author' });
  return cached(`ol:author:${key}`, 30 * 60e3, async () => {
    const a = await ol(`/authors/${key}.json`);
    return {
      foreignId: key,
      name: a.name || 'Unknown',
      image: a.photos?.[0] > 0 ? `https://covers.openlibrary.org/a/id/${a.photos[0]}-M.jpg` : '',
      booksCount: 0,
      overview: stripHtml(descText(a.bio)),
      series: [],
    };
  });
}

export async function authorBooks(id, { limit = 200 } = {}) {
  if (/^HC\d+$/i.test(String(id || ''))) return hardcover.authorBooks(id, { limit });
  const key = String(id || '').replace(/^\/authors\//, '');
  if (!/^OL\d+A$/.test(key)) throw Object.assign(new Error('invalid_author'), { code: 'invalid_author' });
  return cached(`ol:authorbooks:${key}:${limit}`, 30 * 60e3, async () => {
    const d = await ol(`/authors/${key}/works.json?limit=${Math.min(200, limit)}`);
    const author = await getAuthor(key);
    return (d.entries || []).map((w) => ({
      id: workId(w.key),
      title: w.title || 'Untitled',
      authors: [author.name],
      authorIds: [key],
      cover: coverUrl(w.covers?.find((c) => c > 0)),
      year: null,
      isbn: '',
      series: null,
    })).filter((b) => /^OL\d+W$/.test(b.id) && !isComicBook(b));
  });
}

export async function searchSeries(q, { limit = 12 } = {}) {
  if (hardcover.hardcoverEnabled()) return hardcover.searchSeries(q, { limit });
  return [];
}

export async function getSeries(id) {
  if (/^HC\d+$/i.test(String(id || ''))) return hardcover.getSeries(id);
  throw Object.assign(new Error('invalid_series'), { code: 'invalid_series' });
}

export async function seriesBooks(id, { limit = 80 } = {}) {
  if (/^HC\d+$/i.test(String(id || ''))) return hardcover.seriesBooks(id, { limit });
  throw Object.assign(new Error('invalid_series'), { code: 'invalid_series' });
}

export function applyEdition(book, editionId) {
  if (!editionId) return book;
  const ed = (book.editions || []).find((e) => e.id === editionId);
  if (!ed) return book;
  return {
    ...book,
    title: ed.title || book.title,
    language: ed.language || book.language,
    isbn: ed.isbn || book.isbn,
    year: ed.year || book.year,
    pages: ed.pages || book.pages,
    cover: ed.cover || book.cover,
    editionId: ed.id,
    format: ed.format,
    publisher: ed.publisher,
  };
}
