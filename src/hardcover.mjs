// Hardcover GraphQL catalog: search, discover rows, shelves, book and edition details
import * as limit from './hardcover-limit.mjs';
import { publisherNameMatches } from './discover-filters.mjs';
import { state } from './store.mjs';
import { cached, cancelled, isBackground, laneOf, langName, logWarn, priorityQueue, stripHtml, UserError } from './util.mjs';

const API = String(process.env.HARDCOVER_API || 'https://api.hardcover.app/v1/graphql').trim();
const UA = 'Leafarr/0.4 (book request manager)';

export const GENRE_SLUGS = {
  fantasy: 'fantasy',
  science_fiction: 'science-fiction',
  mystery_and_detective_stories: 'mystery',
  romance: 'romance',
  thriller: 'thriller',
  horror: 'horror',
  history: 'history',
  biography: 'biography',
  young_adult_fiction: 'young-adult',
  children: 'childrens',
  poetry: 'poetry',
  philosophy: 'philosophy',
  cooking: 'cooking',
  travel: 'travel',
};

const GENRE_NAMES = {
  fantasy: 'Fantasy',
  science_fiction: 'Science Fiction',
  mystery_and_detective_stories: 'Mystery',
  romance: 'Romance',
  thriller: 'Thriller',
  horror: 'Horror',
  history: 'History',
  biography: 'Biography',
  young_adult_fiction: 'Young Adult',
  children: 'Children',
  poetry: 'Poetry',
  philosophy: 'Philosophy',
  cooking: 'Cooking',
  travel: 'Travel',
};

const BOOK_CORE = `
  id title slug subtitle description release_year pages rating ratings_count users_count
  book_category_id cached_image cached_contributors cached_featured_series cached_tags
  default_physical_edition { isbn_13 isbn_10 publisher { name } }
  default_ebook_edition { isbn_13 isbn_10 publisher { name } }
  default_audio_edition { id }
`;
const BOOK_FIELDS = `${BOOK_CORE}
  editions(limit: 6, order_by: { users_count: desc }) { isbn_13 isbn_10 publisher { name } }
`;
const BOOK_LIST_FIELDS = `${BOOK_FIELDS}
  book_series(limit: 4) { series { name } }
`;
// Discover rows only need what a card and the comic filter use.
const BOOK_ROW_FIELDS = `
  id title release_year pages rating ratings_count
  book_category_id cached_image cached_contributors cached_featured_series cached_tags
  default_physical_edition { isbn_13 isbn_10 publisher { name } }
  default_ebook_edition { isbn_13 isbn_10 publisher { name } }
  default_audio_edition { id }
`;
const COMIC_LABEL = /\b(comic books?|graphic novels?|manga|manhwa|manhua|webcomics?|strips)\b|comics?\s*&\s*graphic novels?/i;
const COMIC_WEAK = /\bcomics?\b/i;
const COMIC_SERIES = /\b(single issues|collected editions?|one[- ]shots?|batman|superman|wonder woman|spider-?man|x-men|justice league|dc universe|vampirella|american vampire|judge dredd|tank girl|hellboy|watchmen|sandman)\b/i;
const NOVEL_PROSE = /\b(novelization|novelisation|novels)\b/i;
const COMIC_ISSUE = /#\s*\d+/;
const COMIC_VOLUME = /(?:,\s*|\b)vol\.\s*\d+|,\s*volume\s+\d+/i;
const COMIC_PUBLISHER = /\b(dc comics|marvel comics|marvel|image comics|dark horse|idw publishing|boom! studios|viz media|kodansha|yen press|oni press|dynamite entertainment)\b/i;
const COMIC_ISBN = /^(?:978|979)?(?:14012|156389|07851|087135|13029|160706|163215|15343|159307|150670|150671|161377|168405|160886|14215|19747|163236|161262|184856|177950|177951)/;

const isbnDigits = (value) => String(value || '').replace(/[^0-9X]/gi, '');
const comicIsbn = (value) => COMIC_ISBN.test(isbnDigits(value));
const bookIsbns = (book) => [
  book?.isbn,
  ...(book?.isbns || []),
  book?.default_physical_edition?.isbn_13,
  book?.default_physical_edition?.isbn_10,
  book?.default_ebook_edition?.isbn_13,
  book?.default_ebook_edition?.isbn_10,
  ...(book?.editions || []).flatMap((ed) => [ed.isbn, ed.isbn_13, ed.isbn_10]),
].filter(Boolean);
const bookPublishers = (book) => [
  ...(book?.publishers || []),
  book?.default_physical_edition?.publisher?.name,
  book?.default_ebook_edition?.publisher?.name,
  ...(book?.editions || []).map((ed) => ed.publisher?.name || ed.publisher),
].filter(Boolean);

function hasProseSignal(book) {
  if (bookIsbns(book).some((isbn) => isbnDigits(isbn) && !comicIsbn(isbn))) return true;
  return (book.subjects || []).some((subject) => {
    const label = String(subject || '');
    return label && !COMIC_LABEL.test(label) && !COMIC_WEAK.test(label) && !COMIC_PUBLISHER.test(label);
  });
}

const novelProse = (book) => [book?.title, book?.series?.title, ...(book?.seriesNames || []), ...(book?.subjects || [])]
  .some((label) => NOVEL_PROSE.test(String(label || '')) && !/graphic novels?/i.test(String(label || '')));

export function isComicBook(book) {
  if (!book) return false;
  if (Number(book.bookCategoryId ?? book.book_category_id) === 4) return true;
  if (novelProse(book)) return false;
  const labels = [
    ...(book.subjects || []),
    ...(book.genres || []),
    ...(book.tags || []),
    ...(book.moods || []),
    book.series?.title,
    ...(book.seriesNames || []),
    ...bookPublishers(book),
  ];
  if (bookIsbns(book).some(comicIsbn)) return true;
  if (labels.some((label) => COMIC_LABEL.test(String(label || '')) || COMIC_PUBLISHER.test(String(label || '')) || COMIC_SERIES.test(String(label || '')))) return true;
  const title = String(book.title || '');
  if (COMIC_ISSUE.test(title) || COMIC_VOLUME.test(title) || /\b(batman|spider-?man|x-men|justice league|dc universe|vampirella|judge dredd|tank girl|hellboy)\b/i.test(title)) return true;
  if (!labels.some((label) => COMIC_WEAK.test(String(label || '')))) return false;
  const pages = Number(book.pages);
  if (!Number.isFinite(pages) || pages <= 0) return true;
  return !hasProseSignal(book) || pages <= 320;
}

function unclassifiedBook(book) {
  return !isComicBook(book) && !hasProseSignal(book);
}

function comicMajority(books) {
  const comics = books.filter(isComicBook).length;
  const prose = books.filter((book) => !isComicBook(book) && hasProseSignal(book)).length;
  return comics >= 3 && comics > prose;
}

function keepCatalogBook(book, comicContext) {
  if (!keepBook(book)) return false;
  return !(comicContext && unclassifiedBook(book));
}

const keepBook = (book) => book && !isComicBook(book);

const enqueue = priorityQueue();

export const hardcoverEnabled = (conf = state.settings?.hardcover) =>
  !!conf && conf.enabled !== false && !!String(conf.apiToken || '').trim();

const tokenOf = (conf = state.settings?.hardcover) => {
  const raw = String(conf?.apiToken || '').trim();
  return raw.replace(/^Bearer\s+/i, '');
};

async function send(token, query, variables) {
  try {
    return await fetch(API, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'user-agent': UA,
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new UserError('hardcover_unreachable');
  }
}

async function readData(r) {
  if (r.status === 401 || r.status === 403) throw new UserError('hardcover_bad_key');
  const d = await r.json().catch(() => null);
  if (!r.ok || !d) throw new UserError('hardcover_error', { status: r.status });
  if (d.error === 'invalid_token' || d.error === 'insufficient_scope') throw new UserError('hardcover_bad_key');
  if (d.errors?.length) throw new UserError('hardcover_error', { message: d.errors[0].message });
  return d.data;
}

// Interactive requests go straight out. Background requests wait for spare budget outside the queue
// and retry after a 429, so they never hold up an interactive request while waiting.
async function gql(query, variables = {}, conf = state.settings?.hardcover) {
  const token = tokenOf(conf);
  if (!token) throw new UserError('hardcover_not_configured');
  const ctx = laneOf();
  const shared = token === tokenOf();
  if (shared) limit.useOwner(token);
  let warned = false;
  for (;;) {
    if (isBackground(ctx)) {
      if (ctx.signal?.aborted) throw cancelled();
      if (limit.dailyExhausted()) throw new UserError('hardcover_rate_limited', { window: 'daily' });
      if (limit.gaveUp()) throw new UserError('hardcover_rate_limited');
      const wait = limit.backgroundWait();
      if (wait > 0) { await limit.pause(wait, ctx); continue; }
    }
    const out = await enqueue(async () => {
      if (isBackground(ctx)) {
        if (ctx.signal?.aborted) throw cancelled();
        if (limit.gaveUp() || limit.dailyExhausted() || limit.backgroundWait() > 0) return { again: true };
        limit.spend(true);
        const r = await send(token, query, variables);
        limit.observe(r.headers);
        if (r.status !== 429) {
          if (r.ok) limit.succeeded();
          return { data: await readData(r) };
        }
        if (!limit.throttled(r.headers)) throw new UserError('hardcover_rate_limited', limit.dailyExhausted() ? { window: 'daily' } : {});
        return { throttled: true };
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        if (shared) limit.spend(false);
        const r = await send(token, query, variables);
        if (shared) limit.observe(r.headers);
        if (shared && r.ok) limit.succeeded();
        if (r.status === 429) {
          if (shared) limit.throttled(r.headers, { background: false });
          const wait = Math.min(8, Number(r.headers.get('retry-after')) || 1 + attempt);
          await new Promise((ok) => setTimeout(ok, wait * 1000));
          continue;
        }
        return { data: await readData(r) };
      }
      throw new UserError('hardcover_rate_limited');
    });
    if (out.again) continue;
    if (!out.throttled) return out.data;
    if (!warned) logWarn('Hardcover rate limit reached; background work will wait and continue');
    warned = true;
  }
}

const coverOf = (img) => img?.url || img?.image?.url || '';
const authorsOf = (book) => {
  const rows = book.cached_contributors || book.contributions || [];
  const names = rows.map((c) => c.author?.name).filter(Boolean);
  if (names.length) return [...new Set(names)];
  return book.author_names || [];
};
const authorIdsOf = (book) => {
  const rows = book.contributions || book.cached_contributors || [];
  const ids = rows.map((c) => c.author?.id).filter(Boolean).map((id) => `HC${id}`);
  if (ids.length) return [...new Set(ids)];
  return (book.author_ids || []).map((id) => `HC${id}`);
};
const seriesOf = (book) => {
  const s = book.cached_featured_series || book.featured_series;
  const featured = (book.book_series || []).find((row) => row.featured) || (book.book_series || [])[0];
  const id = s?.series?.id || featured?.series?.id || null;
  const title = s?.series?.name || featured?.series?.name || book.series_names?.[0] || '';
  if (!title && !id) return null;
  return {
    id: id ? `HC${id}` : '',
    title,
    seq: s?.position != null ? String(s.position) : (featured?.position != null ? String(featured.position) : (book.featured_series_position != null ? String(book.featured_series_position) : '')),
  };
};
const skipTitle = (title) => /summary|study guide|workbook|sparknotes|cliffsnotes|collection|box\s*set|\bomnibus\b|\btrilogy\b|graphic novel|anthology|collected stories|unpublished|magazine|part \d+ of \d+|\(\d+ of \d+\)|books? \d+\s*[-–]\s*\d+|\d+\s*to\s*\d+|two pack|complete novels|interview|commentary/i.test(String(title || ''));
const titleKey = (title) => String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const tagsOf = (book) => {
  const cached = book.cached_tags || {};
  const fromCache = [...(cached.Genre || []), ...(cached.Tag || []), ...(cached.Mood || [])].map((t) => t.tag || t).filter(Boolean);
  return [...new Set([...(book.genres || []), ...(book.moods || []), ...fromCache])].slice(0, 12);
};
const isbnOf = (book) => (book.isbns || []).find((x) => /^\d{13}$/.test(x)) || (book.isbns || [])[0] || '';

export function fromSearchDoc(d) {
  return {
    id: `HC${d.id}`,
    title: d.title || 'Untitled',
    authors: d.author_names || authorsOf(d),
    authorIds: authorIdsOf(d),
    cover: coverOf(d.image),
    year: d.release_year || null,
    isbn: isbnOf(d),
    languages: [],
    series: seriesOf(d),
    pages: d.pages || null,
    bookCategoryId: Number(d.book_category_id) || null,
    seriesNames: d.series_names || [],
    subjects: [...new Set([...(d.genres || []), ...(d.tags || [])])].slice(0, 12),
    rating: d.rating || null,
    ratingsCount: d.ratings_count || 0,
    ebook: !!(d.default_ebook_edition || d.default_ebook_edition_id),
    audiobook: !!(d.default_audio_edition || d.default_audio_edition_id),
    slug: d.slug || '',
    hardcover: true,
  };
}

export function fromBook(book) {
  return {
    id: `HC${book.id}`,
    title: book.title || 'Untitled',
    authors: authorsOf(book),
    authorIds: authorIdsOf(book),
    cover: coverOf(book.cached_image) || coverOf(book.image),
    year: book.release_year || null,
    isbn: isbnOf(book) || book.default_ebook_edition?.isbn_13 || book.default_physical_edition?.isbn_13 || book.default_ebook_edition?.isbn_10 || book.default_physical_edition?.isbn_10 || '',
    isbns: bookIsbns(book),
    publishers: bookPublishers(book),
    languages: [],
    series: seriesOf(book),
    seriesNames: [...new Set([seriesOf(book)?.title, ...(book.book_series || []).map((row) => row.series?.name)].filter(Boolean))],
    pages: book.pages || null,
    bookCategoryId: Number(book.book_category_id) || null,
    subjects: tagsOf(book),
    rating: book.rating || null,
    ratingsCount: book.ratings_count || 0,
    ebook: !!(book.default_ebook_edition || book.default_ebook_edition_id),
    audiobook: !!(book.default_audio_edition || book.default_audio_edition_id),
    slug: book.slug || '',
    hardcover: true,
  };
}

function editionLang(ed) {
  return langName(ed.language?.language || ed.language?.code2 || '');
}

function isEbook(ed) {
  return ed.reading_format_id === 4 || /ebook|e-book|kindle|electronic|digital/i.test(String(ed.edition_format || ''));
}

function isAudiobook(ed) {
  return ed.reading_format_id === 2 || /audio|audible|mp3|m4b/i.test(String(ed.edition_format || ''));
}

export async function testHardcover(conf = state.settings?.hardcover) {
  const data = await gql('query { me { id username } }', {}, conf);
  const me = Array.isArray(data.me) ? data.me[0] : data.me;
  if (!me?.id) throw new UserError('hardcover_bad_key');
  return { ok: true, username: me.username || '', userId: me.id };
}

export async function searchCatalog(q, { limit = 24 } = {}) {
  const query = String(q || '').trim();
  if (!query) return [];
  return cached(`hc:search:${query.toLowerCase()}:${limit}`, 10 * 60e3, async () => {
    const data = await gql(
      `query($q: String!, $n: Int!) { search(query: $q, query_type: "Book", per_page: $n, page: 1) { results } }`,
      { q: query, n: Math.min(40, Math.max(limit, limit * 2)) },
    );
    const hits = data.search?.results?.hits || [];
    const mapped = hits.map((h) => fromSearchDoc(h.document || h)).filter((b) => /^HC\d+$/.test(b.id) && (b.authors || []).length && keepBook(b));
    const detailed = await booksByIds(mapped.map((b) => b.id.replace(/^HC/i, '')));
    const byId = new Map(detailed.map((b) => [b.id, b]));
    return mapped.map((b) => byId.get(b.id)).filter(keepBook).slice(0, limit);
  });
}

async function booksByIds(ids, fields = BOOK_LIST_FIELDS) {
  const list = [...new Set((ids || []).map(Number).filter(Boolean))];
  if (!list.length) return [];
  const data = await gql(
    `query($ids: [Int!]!) { books(where: {id: {_in: $ids}}, limit: 100) { ${fields} } }`,
    { ids: list },
  );
  const byId = new Map((data.books || []).map((b) => [b.id, fromBook(b)]));
  return list.map((id) => byId.get(id)).filter(keepBook);
}

const filterCacheKey = (filters = {}) => [
  filters.from || '',
  filters.to || '',
  String(filters.publisher || '').toLowerCase(),
  filters.genre || '',
].join('|');

const catalogFiltersOn = (filters = {}) =>
  !!(filters.from || filters.to || filters.publisher || filters.genre);

const gqlSafe = (value) => String(value || '').replace(/[^a-zA-Z0-9 .,&'+-]/g, '').slice(0, 80);

function hardcoverFilterWhere(filters = {}) {
  let extra = '';
  const year = [];
  if (filters.from) year.push(`_gte: ${Number(String(filters.from).slice(0, 4))}`);
  if (filters.to) year.push(`_lte: ${Number(String(filters.to).slice(0, 4))}`);
  if (year.length) extra += `, release_year: {${year.join(', ')}}`;
  const publisher = gqlSafe(filters.publisher);
  if (publisher) {
    extra += `, _or: [{ default_ebook_edition: { publisher: { name: { _ilike: "%${publisher}%" } } } }, { default_physical_edition: { publisher: { name: { _ilike: "%${publisher}%" } } } }, { default_audio_edition: { publisher: { name: { _ilike: "%${publisher}%" } } } }]`;
  }
  return extra;
}

export async function trendingBooks({ limit = 18, filters } = {}) {
  const filtered = catalogFiltersOn(filters);
  return cached(`hc:trending:${limit}:${filtered ? filterCacheKey(filters) : ''}`, 30 * 60e3, async () => {
    const want = filtered ? 100 : Math.min(100, limit + 12);
    const data = await gql('query { books_trending(duration: week, limit: 100) { ids } }');
    const books = await booksByIds((data.books_trending?.ids || []).slice(0, want), BOOK_ROW_FIELDS);
    const kept = filtered ? books.filter((book) => matchesCatalogFilters(book, filters)) : books;
    return kept.slice(0, limit);
  });
}

function matchesCatalogFilters(book, filters = {}) {
  const year = String(book.year || '').match(/\d{4}/)?.[0];
  const start = year ? `${year}-01-01` : '';
  const end = year ? `${year}-12-31` : '';
  if ((filters.from || filters.to) && !year) return false;
  if (filters.from && end < filters.from) return false;
  if (filters.to && start > filters.to) return false;
  const publisher = String(filters.publisher || '').toLowerCase();
  if (publisher && !(book.publishers || []).some((name) => publisherNameMatches(name, publisher))) return false;
  if (filters.genre) {
    const want = (GENRE_NAMES[filters.genre] || filters.genre.replace(/_/g, ' ')).toLowerCase();
    const slug = (GENRE_SLUGS[filters.genre] || filters.genre).replace(/-/g, ' ');
    const labels = (book.subjects || []).map((s) => String(s).toLowerCase());
    if (!labels.some((s) => s === want || s.includes(want) || s.includes(slug))) return false;
  }
  return true;
}

export async function subjectBooks(subject, { limit = 18, offset = 0, row = false, filters } = {}) {
  const slug = GENRE_SLUGS[subject] || String(subject || '').trim().toLowerCase().replace(/_/g, '-');
  const want = (GENRE_NAMES[subject] || slug.replace(/-/g, ' ')).toLowerCase();
  if (!slug) return [];
  const start = Math.max(0, Number(offset) || 0);
  const filtered = catalogFiltersOn(filters);
  return cached(`hc:subject:${slug}:${limit}:${start}:${row ? 'row' : 'full'}:${filtered ? filterCacheKey(filters) : ''}`, 30 * 60e3, async () => {
    const kept = [];
    const seen = new Set();
    const pageSize = Math.min(100, Math.max(40, row ? limit + 12 : limit));
    const extra = filtered ? hardcoverFilterWhere(filters) : '';
    const picked = () => {
      const tagged = kept.filter((b) => (b.subjects || []).some((s) => String(s).toLowerCase() === want || String(s).toLowerCase().includes(want)));
      return tagged.length >= Math.min(6, limit) ? tagged : kept;
    };
    let offset = start;
    for (let page = 0; page < (row ? 3 : 8) && picked().length < limit; page++) {
      const data = await gql(
        `query($slug: String!, $n: Int!, $offset: Int!) {
          books(
            where: { book_status_id: {_eq: 1}, book_category_id: {_neq: 4}, taggings: { tag: { slug: {_eq: $slug} } }${extra} }
            order_by: { users_count: desc }
            limit: $n
            offset: $offset
          ) { ${row ? BOOK_ROW_FIELDS : BOOK_LIST_FIELDS} }
        }`,
        { slug, n: pageSize, offset },
      );
      const rows = data.books || [];
      for (const row of rows) {
        const book = fromBook(row);
        if (!book.id || seen.has(book.id) || !keepBook(book)) continue;
        seen.add(book.id);
        kept.push(book);
      }
      if (rows.length < pageSize) break;
      offset += pageSize;
    }
    return picked().slice(0, limit);
  });
}

async function shelfBooks(statusId, limit, filters) {
  const filtered = catalogFiltersOn(filters);
  const data = await gql(
    `query($status: Int!, $n: Int!) {
      me {
        user_books(where: { status_id: { _eq: $status } }, order_by: { updated_at: desc }, limit: $n) {
          book { ${BOOK_ROW_FIELDS} }
        }
      }
    }`,
    { status: statusId, n: Math.min(200, filtered ? Math.max(limit + 10, limit * 2) : limit + 10) },
  );
  const me = Array.isArray(data.me) ? data.me[0] : data.me;
  const books = (me?.user_books || []).filter((row) => row.book).map((row) => fromBook(row.book)).filter((b) => b.id && keepBook(b));
  return (filtered ? books.filter((book) => matchesCatalogFilters(book, filters)) : books).slice(0, limit);
}

export const SHELVES = [
  { id: 'want-to-read', title: 'Want to read', status: 1 },
  { id: 'currently-reading', title: 'Currently reading', status: 2 },
];

export async function shelfRow(id, limit, filters) {
  const shelf = SHELVES.find((x) => x.id === id);
  if (!shelf) return [];
  const filtered = catalogFiltersOn(filters);
  return cached(`hc:shelf:${shelf.status}:${limit}:${filtered ? filterCacheKey(filters) : ''}`, 10 * 60e3, () => shelfBooks(shelf.status, limit, filters));
}

export async function readBookIds() {
  if (!hardcoverEnabled()) return [];
  return cached('hc:read-ids', 10 * 60e3, async () => {
    const ids = [];
    const page = 200;
    for (let offset = 0; offset < 4000; offset += page) {
      const data = await gql(
        `query($n: Int!, $offset: Int!) {
          me {
            user_books(where: { status_id: { _eq: 3 } }, order_by: { updated_at: desc }, limit: $n, offset: $offset) {
              book_id
            }
          }
        }`,
        { n: page, offset },
      );
      const me = Array.isArray(data.me) ? data.me[0] : data.me;
      const rows = me?.user_books || [];
      for (const row of rows) if (row?.book_id) ids.push(`HC${row.book_id}`);
      if (rows.length < page) break;
    }
    return ids;
  });
}

export async function getBook(id) {
  const num = Number(String(id || '').replace(/^HC/i, ''));
  if (!num) throw Object.assign(new Error('invalid_book'), { code: 'invalid_book' });
  return cached(`hc:book:${num}:series`, 30 * 60e3, async () => {
    const editionFields = `id title isbn_13 isbn_10 pages release_date release_year edition_format reading_format_id audio_seconds
            language { language }
            publisher { name }
            image { url }`;
    const data = await gql(
      `query($id: Int!) {
        books_by_pk(id: $id) {
          ${BOOK_CORE}
          contributions { contribution author { id name } }
          book_series { position featured compilation series { id name slug } }
          editions(limit: 30, order_by: { users_count: desc }) { ${editionFields} }
          audioEditions: editions(where: { reading_format_id: { _eq: 2 } }, limit: 12, order_by: { users_count: desc }) { ${editionFields} }
        }
      }`,
      { id: num },
    );
    const book = data.books_by_pk;
    if (!book) throw Object.assign(new Error('invalid_book'), { code: 'invalid_book' });
    const preview = fromBook(book);
    preview.seriesNames = (book.book_series || []).map((row) => row.series?.name).filter(Boolean);
    const seen = new Set();
    const editions = [...(book.editions || []), ...(book.audioEditions || [])].filter((ed) => {
      if (!ed?.id || seen.has(ed.id)) return false;
      seen.add(ed.id);
      return true;
    }).map((ed) => ({
      id: String(ed.id),
      title: ed.title || book.title,
      language: editionLang(ed),
      format: ed.edition_format || (ed.reading_format_id === 4 ? 'Ebook' : ed.reading_format_id === 2 ? 'Audiobook' : ''),
      ebook: isEbook(ed),
      audiobook: isAudiobook(ed),
      isbn: ed.isbn_13 || ed.isbn_10 || '',
      publisher: ed.publisher?.name || '',
      year: String(ed.release_year || ed.release_date || '').match(/\d{4}/)?.[0] || '',
      pages: ed.pages || null,
      audioSeconds: ed.audio_seconds || null,
      cover: coverOf(ed.image),
    }));
    preview.publishers = [...new Set([...(preview.publishers || []), ...editions.map((ed) => ed.publisher).filter(Boolean)])];
    preview.isbns = [...new Set([...(preview.isbns || []), ...editions.map((ed) => ed.isbn).filter(Boolean)])];
    if (!keepBook(preview)) throw Object.assign(new Error('invalid_book'), { code: 'invalid_book' });
    const want = langName(state.settings?.general?.contentLanguage || 'english');
    const langScore = (e) => (e.language === want ? 4 : e.language === 'english' ? 2 : 0) + (e.ebook ? 3 : 0) + (e.isbn ? 1 : 0);
    editions.sort((a, b) => langScore(b) - langScore(a));
    const pick = editions.find((e) => e.ebook) || editions[0] || null;
    const base = fromBook(book);
    return {
      ...base,
      description: stripHtml(book.description || ''),
      year: pick?.year || base.year,
      isbn: pick?.isbn || base.isbn,
      language: pick?.language || 'english',
      pages: pick?.pages || base.pages,
      cover: base.cover || pick?.cover || '',
      editions: [
        ...editions.filter((e) => e.ebook).slice(0, 12),
        ...editions.filter((e) => e.audiobook).slice(0, 8),
        ...editions.filter((e) => !e.ebook && !e.audiobook).slice(0, 8),
      ],
    };
  });
}

const authorImage = (a) => a?.image?.url || a?.cached_image?.url || '';

export function fromAuthorDoc(d) {
  return {
    foreignId: `HC${d.id}`,
    hardcoverId: Number(d.id),
    name: d.name || d.name_personal || 'Unknown',
    image: authorImage(d),
    booksCount: d.books_count || (d.books || []).length || 0,
    overview: '',
    sampleBooks: d.books || [],
  };
}

export async function searchAuthors(q, { limit = 12 } = {}) {
  const query = String(q || '').trim();
  if (!query) return [];
  return cached(`hc:authors:${query.toLowerCase()}:${limit}`, 10 * 60e3, async () => {
    const data = await gql(
      `query($q: String!, $n: Int!) { search(query: $q, query_type: "Author", per_page: $n, page: 1) { results } }`,
      { q: query, n: Math.min(20, Math.max(limit, 16)) },
    );
    const hits = data.search?.results?.hits || [];
    const authors = hits.map((h) => fromAuthorDoc(h.document || h)).filter((a) => a.hardcoverId && !String(a.name || '').includes(',') && !/^adapted by\b/i.test(a.name || ''));
    const kept = [];
    for (const author of authors) {
      if (await authorHasCatalogBooks(author.hardcoverId)) kept.push(author);
      if (kept.length >= limit) break;
    }
    return kept;
  });
}

async function authorHasCatalogBooks(authorId) {
  return cached(`hc:authorhas:${authorId}`, 30 * 60e3, async () => {
    const books = await authorBookSample(authorId, 20);
    return books.some((book) => keepCatalogBook(book, comicMajority(books)));
  });
}

async function authorBookSample(authorId, limit) {
  const data = await gql(
    `query($id: Int!, $n: Int!) {
      books(
        where: { book_status_id: {_eq: 1}, contributions: { author_id: {_eq: $id} } }
        order_by: { users_count: desc }
        limit: $n
      ) { ${BOOK_LIST_FIELDS} contributions { contribution author { id } } }
    }`,
    { id: authorId, n: limit },
  );
  return (data.books || []).filter((book) => {
    const authored = (book.contributions || []).some((c) => Number(c.author?.id) === authorId && (!c.contribution || /author/i.test(c.contribution)));
    return authored || !(book.contributions || []).length;
  }).map(fromBook);
}

export async function getAuthor(id) {
  const num = Number(String(id || '').replace(/^HC/i, ''));
  if (!num) throw Object.assign(new Error('invalid_author'), { code: 'invalid_author' });
  return cached(`hc:author:${num}`, 30 * 60e3, async () => {
    const data = await gql(
      `query($id: Int!) { authors_by_pk(id: $id) { id name bio books_count image { url } } }`,
      { id: num },
    );
    const author = data.authors_by_pk;
    if (!author) throw Object.assign(new Error('invalid_author'), { code: 'invalid_author' });
    return {
      foreignId: `HC${author.id}`,
      hardcoverId: author.id,
      name: author.name || 'Unknown',
      image: authorImage(author),
      booksCount: author.books_count || 0,
      overview: stripHtml(author.bio || ''),
      series: [],
    };
  });
}

export async function searchSeries(q, { limit = 12 } = {}) {
  const query = String(q || '').trim();
  if (!query) return [];
  return cached(`hc:series:${query.toLowerCase()}:${limit}`, 10 * 60e3, async () => {
    const data = await gql(
      `query($q: String!, $n: Int!) { search(query: $q, query_type: "Series", per_page: $n, page: 1) { results } }`,
      { q: query, n: Math.min(20, Math.max(limit, 16)) },
    );
    const hits = data.search?.results?.hits || [];
    const mapped = hits.map((h) => {
      const d = h.document || h;
      return {
        id: `HC${d.id}`,
        name: d.name || 'Series',
        booksCount: d.primary_books_count || d.books_count || 0,
        author: d.author_name || d.author?.name || '',
        authorId: d.author_id ? `HC${d.author_id}` : (d.author?.id ? `HC${d.author.id}` : ''),
      };
    }).filter((s) => /^HC\d+$/.test(s.id));
    return filterComicSeries(mapped);
  });
}

async function filterComicSeries(seriesList) {
  const ids = [...new Set(seriesList.map((s) => Number(String(s.id || '').replace(/^HC/i, ''))).filter(Boolean))];
  if (!ids.length) return seriesList;
  try {
    const data = await gql(
      `query($ids: [Int!]!) {
        series(where: { id: { _in: $ids } }) {
          id
          book_series(where: { compilation: { _eq: false } }, limit: 12) {
            book { ${BOOK_LIST_FIELDS} }
          }
        }
      }`,
      { ids },
    );
    const keep = new Set();
    for (const row of data.series || []) {
      const books = (row.book_series || []).map((item) => item.book).filter(Boolean).map(fromBook);
      const comicSeries = comicMajority(books) || books.some(isComicBook);
      const prose = books.filter((book) => keepCatalogBook(book, comicSeries) && (!comicSeries || novelProse(book) || !(book.subjects || []).some((subject) => COMIC_WEAK.test(String(subject || '')))));
      if (!books.length || prose.length) keep.add(Number(row.id));
    }
    return seriesList.filter((s) => keep.has(Number(String(s.id || '').replace(/^HC/i, ''))));
  } catch {
    return seriesList;
  }
}

export async function getSeries(id) {
  const num = Number(String(id || '').replace(/^HC/i, ''));
  if (!num) throw Object.assign(new Error('invalid_series'), { code: 'invalid_series' });
  return cached(`hc:seriesid:${num}`, 30 * 60e3, async () => {
    const data = await gql(
      `query($id: Int!) { series_by_pk(id: $id) { id name slug books_count primary_books_count description author { id name } } }`,
      { id: num },
    );
    const series = data.series_by_pk;
    if (!series) throw Object.assign(new Error('invalid_series'), { code: 'invalid_series' });
    return {
      id: `HC${series.id}`,
      name: series.name || 'Series',
      booksCount: series.primary_books_count || series.books_count || 0,
      overview: stripHtml(series.description || ''),
      author: series.author?.name || '',
      authorId: series.author?.id ? `HC${series.author.id}` : '',
    };
  });
}

export async function seriesBooks(id, { limit = 80 } = {}) {
  const num = Number(String(id || '').replace(/^HC/i, ''));
  if (!num) throw Object.assign(new Error('invalid_series'), { code: 'invalid_series' });
  return cached(`hc:seriesbooks:${num}:${limit}`, 30 * 60e3, async () => {
    const data = await gql(
      `query($id: Int!, $n: Int!) {
        series_by_pk(id: $id) {
          primary_books_count
          book_series(
            where: { compilation: { _eq: false }, book: { canonical_id: { _is_null: true } } }
            order_by: { position: asc }
            limit: $n
          ) { position compilation book { ${BOOK_LIST_FIELDS} users_count } }
        }
      }`,
      { id: num, n: Math.min(200, Math.max(limit * 3, 40)) },
    );
    const primary = Number(data.series_by_pk?.primary_books_count) || 0;
    const seriesCatalog = (data.series_by_pk?.book_series || []).map((row) => row.book).filter(Boolean).map(fromBook);
    const comicSeries = comicMajority(seriesCatalog);
    const best = new Map();
    for (const row of data.series_by_pk?.book_series || []) {
      const pos = Number(row.position);
      if (!Number.isInteger(pos) || pos < 1 || !row.book?.id || skipTitle(row.book.title) || !keepCatalogBook(fromBook(row.book), comicSeries)) continue;
      if (primary && pos > primary) continue;
      const prev = best.get(pos);
      if (!prev || (row.book.users_count || 0) > (prev.users_count || 0)) best.set(pos, row.book);
    }
    return [...best.entries()].sort((a, b) => a[0] - b[0]).slice(0, limit).map(([, book]) => fromBook(book));
  });
}

export async function authorBooks(id, { limit = 200 } = {}) {
  const num = Number(String(id || '').replace(/^HC/i, ''));
  if (!num) throw Object.assign(new Error('invalid_author'), { code: 'invalid_author' });
  return cached(`hc:authorbooks:${num}:${limit}`, 30 * 60e3, async () => {
    const out = [];
    const catalog = [];
    const page = 50;
    for (let offset = 0; offset < limit; offset += page) {
      const data = await gql(
        `query($id: Int!, $n: Int!, $o: Int!) {
          books(
            where: { book_status_id: {_eq: 1}, contributions: { author_id: {_eq: $id} } }
            order_by: { users_count: desc }
            limit: $n
            offset: $o
          ) { ${BOOK_LIST_FIELDS} contributions { contribution author { id } } }
        }`,
        { id: num, n: page, o: offset },
      );
      const rows = data.books || [];
      for (const book of rows) {
        const authored = (book.contributions || []).some((c) => Number(c.author?.id) === num && (!c.contribution || /author/i.test(c.contribution)));
        if (!authored && (book.contributions || []).length) continue;
        if (skipTitle(book.title)) continue;
        catalog.push(fromBook(book));
      }
      if (rows.length < page) break;
    }
    const comicAuthor = comicMajority(catalog);
    for (const book of catalog) {
      if (keepCatalogBook(book, comicAuthor)) out.push(book);
    }
    const best = new Map();
    for (const book of out) {
      const key = titleKey(book.title);
      const prev = best.get(key);
      if (!prev || (book.ratingsCount || 0) > (prev.ratingsCount || 0)) best.set(key, book);
    }
    return [...best.values()];
  });
}

// Single-request lookups for the library wizard. Hardcover charges every search in a request
// against the same small burst limit, so each search is sent on its own.
const LOOKUP_TYPES = { author: 'Author', title: 'Book', series: 'Series' };

function seriesDoc(d) {
  return {
    id: `HC${d.id}`,
    name: d.name || 'Series',
    booksCount: d.primary_books_count || d.books_count || 0,
    author: d.author_name || d.author?.name || '',
    authorId: d.author_id ? `HC${d.author_id}` : (d.author?.id ? `HC${d.author.id}` : ''),
  };
}

function lookupHits(kind, result) {
  const docs = (result?.hits || []).map((h) => h.document || h);
  if (kind === 'author') {
    return docs.map(fromAuthorDoc).filter((a) => a.hardcoverId && !String(a.name || '').includes(',') && !/^adapted by\b/i.test(a.name || ''));
  }
  if (kind === 'series') return docs.map(seriesDoc).filter((x) => /^HC\d+$/.test(x.id));
  return docs.map(fromSearchDoc).filter((b) => /^HC\d+$/.test(b.id) && (b.authors || []).length && keepBook(b));
}

export async function lookup(kind, q) {
  const data = await gql(
    `query($q: String!, $n: Int!) { search(query: $q, query_type: "${LOOKUP_TYPES[kind]}", per_page: $n, page: 1) { results } }`,
    { q, n: 8 },
  );
  return lookupHits(kind, data.search?.results);
}
