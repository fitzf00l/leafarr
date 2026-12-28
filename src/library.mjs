// Scan the ebook and audiobook folders, match authors and series, and record titles the user already owns
import { canMatchSeries, catalogId, getAuthor, getSeries, lookupBatchSize, lookupMany, validAuthorId, validSeriesId } from './catalog.mjs';
import { diskCache } from './disk-cache.mjs';
import { libraryIndex, peekLibraryIndex, refreshLibraryIndex } from './library-index.mjs';
import { AUDIOBOOK_DIR, LIBRARY_DIR, save, state } from './store.mjs';
import { can } from './auth.mjs';
import { background, logWarn, norm, UserError } from './util.mjs';
import { watchAuthor, watchSeries } from './requests.mjs';

const LOOKUP_LIMIT = 40;
const AUTHOR_LIMIT = 100;

const emptyLibrary = () => ({
  wizard: { completed: false, completedAt: null, completedBy: null },
  authors: [],
  series: [],
});

export function ensureLibraryState() {
  if (!state.library || typeof state.library !== 'object') state.library = emptyLibrary();
  if (!state.library.wizard || typeof state.library.wizard !== 'object') {
    state.library.wizard = { completed: false, completedAt: null, completedBy: null };
  }
  if (!Array.isArray(state.library.authors)) state.library.authors = [];
  if (!Array.isArray(state.library.series)) state.library.series = [];
  return state.library;
}

function namesClose(a, b) {
  const left = norm(a);
  const right = norm(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const lt = left.split(' ').filter(Boolean);
  const rt = right.split(' ').filter(Boolean);
  if (lt.length < 2 || rt.length < 2) return false;
  const [shorter, longer] = lt.length <= rt.length ? [lt, rt] : [rt, lt];
  return shorter.every((token) => longer.includes(token)) && longer.length - shorter.length <= 1;
}

const matches = diskCache('matches', { max: 20000 });
const DAY = 24 * 3600e3;
const matchKey = (kind, ...parts) => `${catalogId()}:${kind}:${parts.map((x) => norm(x)).join('|')}`;
const matchFresh = (entry) => Date.now() - entry.at < (entry.value ? 30 * DAY : 7 * DAY);

const authorMatch = (hit) => (hit ? { foreignId: hit.foreignId || hit.id || '', name: hit.name || '', image: hit.image || '' } : null);
const seriesMatch = (hit) => (hit ? { id: hit.id || '', name: hit.name || '', author: hit.author || '', authorId: hit.authorId || '' } : null);

const LOOKUPS = {
  author: {
    key: ({ name }) => matchKey('author', name),
    query: ({ name }) => name,
    pick: ({ name }, hits) => authorMatch(hits.find((h) => norm(h.name) === norm(name)) || hits.find((h) => namesClose(h.name, name))),
  },
  title: {
    key: ({ title, author }) => matchKey('title', title, author),
    query: ({ title, author }) => [title, author].filter(Boolean).join(' '),
    pick: ({ title, author }, hits) => {
      const hit = hits.find((h) => namesClose(h.title, title) && (!(h.authors || []).length || namesClose(h.authors[0], author)))
        || hits.find((h) => namesClose(h.title, title));
      return hit ? { id: hit.id, series: hit.series?.title ? { id: hit.series.id || '', title: hit.series.title } : null } : null;
    },
  },
  series: {
    key: ({ name, author }) => matchKey('series', name, author),
    query: ({ name }) => name,
    pick: ({ name, author }, hits) => {
      const close = hits.filter((h) => norm(h.name) === norm(name) || namesClose(h.name, name));
      return seriesMatch(close.find((h) => !author || !h.author || namesClose(h.author, author)) || close[0]);
    },
  },
};

const known = (kind, item) => matches.get(LOOKUPS[kind].key(item));

async function lookup(kind, items) {
  const spec = LOOKUPS[kind];
  const results = await lookupMany(kind, items.map(spec.query));
  return items.map((item, i) => {
    const value = spec.pick(item, results[i] || []);
    matches.set(spec.key(item), value);
    return value;
  });
}

function matchesById(kind) {
  const prefix = `${catalogId()}:${kind}:`;
  const out = new Map();
  for (const [key, hit] of matches.entries()) {
    if (key.startsWith(prefix) && hit.value) out.set(hit.value.foreignId || hit.value.id, hit.value);
  }
  return out;
}

function ownedLookup(rows) {
  const byId = new Map();
  const byToken = new Map();
  for (const row of rows) {
    if (row.id && !byId.has(row.id)) byId.set(row.id, row);
    for (const token of new Set(norm(row.name).split(' '))) {
      if (!byToken.has(token)) byToken.set(token, []);
      byToken.get(token).push(row);
    }
  }
  return (item) => {
    if (item.id && byId.has(item.id)) return byId.get(item.id);
    const tokens = norm(item.name).split(' ').filter(Boolean);
    if (!tokens.length) return undefined;
    // A close name shares at least all but one token, so the first two tokens cover every candidate.
    for (const token of tokens.slice(0, 2)) {
      const hit = (byToken.get(token) || []).find((row) => namesClose(row.name, item.name));
      if (hit) return hit;
    }
    return undefined;
  };
}

const ownedAuthor = (author) => ownedLookup(ensureLibraryState().authors)(author);
const ownedSeries = (series) => ownedLookup(ensureLibraryState().series)(series);

function groupItems(items) {
  const authors = new Map();
  const series = new Map();
  for (const item of items) {
    const name = item.author || 'Unknown';
    const key = norm(name) || 'unknown';
    if (!authors.has(key)) authors.set(key, { key, name, books: [], mediaTypes: new Set() });
    const group = authors.get(key);
    group.books.push(item);
    group.mediaTypes.add(item.mediaType);
    if (item.seriesName) addSeriesBook(series, item.seriesName, name, item);
  }
  return { authors: [...authors.values()], series };
}

function addSeriesBook(series, name, author, book, seriesId = '') {
  const key = norm(name);
  if (!series.has(key)) series.set(key, { key, name, author, seriesId, books: [], mediaTypes: new Set() });
  const group = series.get(key);
  group.books.push(book);
  group.mediaTypes.add(book.mediaType);
  if (seriesId) group.seriesId = seriesId;
}

const uniqueBooks = (books) => [...new Map(books.map((b) => [b.key, b])).values()];

// The books whose titles are looked up to find series the folders do not name.
function titleCandidates(groups) {
  const out = [];
  const seen = new Set();
  // Take one book per author in turn, so a few large authors do not use up the limit.
  const queues = groups.map((g) => uniqueBooks(g.books).filter((b) => !b.seriesName && !b.catalogId));
  for (let round = 0; out.length < LOOKUP_LIMIT && queues.some((q) => q.length > round); round++) {
    for (const q of queues) {
      const b = q[round];
      if (!b || seen.has(b.key) || out.length >= LOOKUP_LIMIT) continue;
      seen.add(b.key);
      out.push(b);
    }
  }
  return out;
}

function authorRow(group, useMatches, owned) {
  const books = uniqueBooks(group.books);
  const row = {
    key: group.key,
    id: '',
    name: group.name,
    folderName: group.name,
    booksCount: books.length,
    books: books.map((b) => ({ title: b.title, mediaType: b.mediaType, catalogId: b.catalogId })),
    mediaTypes: [...group.mediaTypes],
    image: '',
    matched: false,
    alreadyAdded: false,
  };
  const hit = useMatches ? known('author', group)?.value : null;
  if (hit) Object.assign(row, { id: hit.foreignId, name: hit.name || row.name, image: hit.image || '', matched: true });
  row.alreadyAdded = !!owned(row);
  return row;
}

function seriesRow(group, useMatches, owned) {
  const books = uniqueBooks(group.books);
  const row = {
    key: group.key,
    id: group.seriesId || '',
    name: group.name,
    folderName: group.name,
    folderAuthor: group.author || '',
    author: group.author || '',
    booksCount: books.length,
    books: books.map((b) => ({ title: b.title, mediaType: b.mediaType })),
    mediaTypes: [...group.mediaTypes],
    matched: !!group.seriesId,
    alreadyAdded: false,
  };
  const hit = useMatches && !row.id ? known('series', group)?.value : null;
  if (hit) Object.assign(row, { id: hit.id, name: hit.name || row.name, author: hit.author || row.author, matched: true });
  row.alreadyAdded = !!owned(row);
  return row;
}

function seriesGroups(grouped, titles) {
  const series = new Map();
  for (const [k, g] of grouped.series) series.set(k, { ...g, books: [...g.books], mediaTypes: new Set(g.mediaTypes) });
  for (const book of titles) {
    const found = known('title', book)?.value?.series;
    if (found?.title) addSeriesBook(series, found.title, book.author, book, found.id);
  }
  return [...series.values()];
}

function statusOf(index) {
  const lib = ensureLibraryState();
  const wizardCompleted = !!lib.wizard.completed;
  return {
    libraryDir: LIBRARY_DIR,
    audiobookDir: AUDIOBOOK_DIR,
    indexing: !index,
    fileCount: index ? index.fileCount : null,
    bookCount: index ? index.bookCount : null,
    empty: index ? index.fileCount === 0 : null,
    wizardCompleted,
    offerWizard: (index ? index.fileCount === 0 : false) || !wizardCompleted,
    ownedAuthorCount: lib.authors.length,
    ownedSeriesCount: lib.series.length,
  };
}

function scanResult(index, grouped, useMatches, titles = []) {
  const lib = ensureLibraryState();
  const byName = (a, b) => a.folderName.localeCompare(b.folderName);
  const ownedA = ownedLookup(lib.authors);
  const ownedS = ownedLookup(lib.series);
  return {
    ...statusOf(index),
    authors: grouped.authors.map((g) => authorRow(g, useMatches, ownedA)).sort(byName),
    series: seriesGroups(grouped, useMatches ? titles : []).map((g) => seriesRow(g, useMatches, ownedS)).sort(byName),
    ownedAuthors: lib.authors,
    ownedSeries: lib.series,
  };
}

const matchable = (group) => group.name && group.name !== 'Unknown';

function pendingLookups(kind, items, cap) {
  const missing = [];
  const stale = [];
  for (const item of items) {
    const hit = known(kind, item);
    if (!hit) missing.push(item);
    else if (!matchFresh(hit)) stale.push(item);
  }
  return [...missing, ...stale].slice(0, cap);
}

async function runLookups(kind, todo, job) {
  const size = lookupBatchSize();
  for (let i = 0; i < todo.length; i += size) {
    if (job.matching.state !== 'running') return;
    const batch = todo.slice(i, i + size);
    await lookup(kind, batch);
    job.matching.done += batch.length;
    job.matching.revision += 1;
  }
}

function planJob(job, index) {
  job.index = index;
  job.grouped = groupItems(index.items);
  job.titles = titleCandidates(job.grouped.authors);
  job.authors = pendingLookups('author', job.grouped.authors.filter(matchable).sort((a, b) => a.name.localeCompare(b.name)), AUTHOR_LIMIT);
  job.titleTodo = pendingLookups('title', job.titles, LOOKUP_LIMIT);
  job.matching.total = job.authors.length + job.titleTodo.length + seriesTodo(job).length;
}

const seriesTodo = (job) => (canMatchSeries()
  ? pendingLookups('series', seriesGroups(job.grouped, job.titles).filter((g) => !g.seriesId), LOOKUP_LIMIT)
  : []);

async function matchGroups(job) {
  const m = job.matching;
  try {
    await runLookups('author', job.authors, job);
    await runLookups('title', job.titleTodo, job);
    if (m.state === 'running') {
      const series = seriesTodo(job);
      m.total = m.done + series.length;
      await runLookups('series', series, job);
    }
  } catch (e) {
    if (e.code !== 'cancelled' && m.state === 'running') {
      logWarn('Library match:', e.code || e.message);
      m.error = e.code || e.message;
    }
  }
  if (m.state === 'running') m.state = 'done';
  m.revision += 1;
}

const idle = () => ({ state: 'idle', revision: 0, done: 0, total: 0, error: null });

function newJob(index) {
  const current = { matching: { ...idle(), state: 'running' }, controller: new AbortController() };
  planJob(current, index);
  return current;
}

function jobView(current = job) {
  if (!current) return { matching: idle() };
  const result = scanResult(current.index, current.grouped, true, current.titles);
  for (const row of [...result.authors, ...result.series]) delete row.books;
  return { ...result, matching: { ...current.matching } };
}

export async function scanLibrary({ matchCatalog = true } = {}) {
  const [index] = await Promise.all([refreshLibraryIndex(), matches.load()]);
  if (!matchCatalog) return { ...scanResult(index, groupItems(index.items), false), matching: idle() };
  const current = newJob(index);
  await matchGroups(current);
  return jobView(current);
}

let job = null;
let starting = null;

export function startScan() {
  if (job?.matching.state === 'running') return Promise.resolve(jobView());
  starting ||= (async () => {
    try {
      const [index] = await Promise.all([libraryIndex(), matches.load()]);
      const current = newJob(index);
      job = current;
      const stale = Date.now() - index.at > 30e3;
      if (!current.matching.total && !stale) {
        current.matching.state = 'done';
        return jobView();
      }
      current.finished = background(async () => {
        if (stale) {
          const fresh = await refreshLibraryIndex();
          if (current.controller.signal.aborted) return;
          planJob(current, fresh);
          current.matching.revision += 1;
        }
        await matchGroups(current);
      }, { signal: current.controller.signal })
        .catch((e) => Object.assign(current.matching, { state: 'done', error: e.code || 'library_scan_failed' }));
      return jobView();
    } finally {
      starting = null;
    }
  })();
  return starting;
}

export const scanProgress = () => jobView();

export async function cancelScan() {
  if (starting) await starting.catch(() => {});
  if (job?.matching.state === 'running') {
    job.matching.state = 'cancelled';
    job.matching.revision += 1;
    job.controller.abort();
  }
  return { matching: job ? { ...job.matching } : idle() };
}

export const scanFinished = () => job?.finished || Promise.resolve();

export function libraryStatus() {
  return statusOf(peekLibraryIndex());
}

export async function libraryCounts() {
  return statusOf(await libraryIndex());
}

function publicOwnedAuthor(row) {
  return {
    id: row.id || '',
    name: row.name,
    booksCount: row.booksCount || 0,
    mediaTypes: row.mediaTypes || [],
    addedAt: row.addedAt,
    addedBy: row.addedBy || null,
  };
}

function publicOwnedSeries(row) {
  return {
    id: row.id || '',
    name: row.name,
    author: row.author || '',
    booksCount: row.booksCount || 0,
    addedAt: row.addedAt,
    addedBy: row.addedBy || null,
  };
}

export function ownedLibrary() {
  const lib = ensureLibraryState();
  return {
    wizard: { ...lib.wizard },
    authors: lib.authors.map(publicOwnedAuthor),
    series: lib.series.map(publicOwnedSeries),
  };
}

async function recordAuthor(user, item, ctx) {
  const lib = ensureLibraryState();
  let id = String(item.id || '');
  let name = String(item.name || '').trim();
  let author = null;
  if (id && validAuthorId(id)) {
    author = ctx.authors.get(id) || null;
    if (!author && !name) {
      try { author = await getAuthor(id); } catch { /* keep the scanned name */ }
    }
    name = author?.name || name;
  } else if (name) {
    const entry = known('author', { name: item.folderName || name });
    if (entry?.value) {
      author = entry.value;
      id = author.foreignId;
      name = author.name || name;
    } else if (!entry && name !== 'Unknown') ctx.later.push({ kind: 'author', name });
  }
  if (!name) throw new UserError('invalid_author');
  const existing = ownedAuthor({ id, name });
  const row = existing || { id, name, booksCount: 0, mediaTypes: [], addedAt: new Date().toISOString(), addedBy: user.id };
  row.id = id || row.id;
  row.name = name;
  row.booksCount = Number(item.booksCount) || row.booksCount || 0;
  row.mediaTypes = [...new Set([...(row.mediaTypes || []), ...(item.mediaTypes || ['ebook'])])];
  if (!existing) lib.authors.push(row);
  if (item.monitor && id && validAuthorId(id) && can(user, 'request')) {
    await watchAuthor(user, { foreignId: id, name }, item.mediaType || (row.mediaTypes.includes('audiobook') && row.mediaTypes.includes('ebook') ? 'both' : row.mediaTypes[0] || 'ebook'));
  }
  return publicOwnedAuthor(row);
}

async function recordSeries(user, item, ctx) {
  const lib = ensureLibraryState();
  let id = String(item.id || '');
  let name = String(item.name || '').trim();
  let author = String(item.author || '').trim();
  let series = null;
  if (id && validSeriesId(id)) {
    series = ctx.series.get(id) || null;
    if (!series && !name) {
      try { series = await getSeries(id); } catch { /* keep the scanned name */ }
    }
    name = series?.name || name;
    author = series?.author || author;
  } else if (name && canMatchSeries()) {
    const query = { name: item.folderName || name, author: item.folderAuthor ?? author };
    const entry = known('series', query);
    if (entry?.value) {
      series = entry.value;
      id = series.id;
      name = series.name || name;
      author = series.author || author;
    } else if (!entry) ctx.later.push({ kind: 'series', ...query });
  }
  if (!name) throw new UserError('invalid_series');
  const existing = ownedSeries({ id, name });
  const row = existing || { id, name, author, booksCount: 0, addedAt: new Date().toISOString(), addedBy: user.id };
  row.id = id || row.id;
  row.name = name;
  row.author = author || row.author;
  row.booksCount = Number(item.booksCount) || row.booksCount || 0;
  if (!existing) lib.series.push(row);
  if (item.monitor && id && validSeriesId(id) && can(user, 'request')) {
    await watchSeries(user, series?.authorId ? series : await getSeries(id), item.mediaType || 'ebook');
  }
  return publicOwnedSeries(row);
}

// Fill in catalog ids for owned items that were saved before they were matched.
async function matchLater(list) {
  const lib = ensureLibraryState();
  const size = lookupBatchSize();
  for (const kind of ['author', 'series']) {
    const items = list.filter((x) => x.kind === kind).slice(0, kind === 'author' ? AUTHOR_LIMIT : LOOKUP_LIMIT);
    for (let i = 0; i < items.length; i += size) {
      const batch = items.slice(i, i + size);
      const found = await lookup(kind, batch);
      batch.forEach((item, j) => {
        const hit = found[j];
        const rows = kind === 'author' ? lib.authors : lib.series;
        const row = hit && rows.find((x) => !x.id && x.name === item.name);
        if (!row) return;
        row.id = hit.foreignId || hit.id;
        row.name = hit.name || row.name;
        if (kind === 'series') row.author = hit.author || row.author;
      });
      await save.library();
    }
  }
}

export async function addOwned(user, body = {}) {
  ensureLibraryState();
  await matches.load();
  const addedAuthors = [];
  const addedSeries = [];
  const ctx = { authors: matchesById('author'), series: matchesById('series'), later: [] };
  for (const item of body.authors || []) {
    if (item?.add === false) continue;
    addedAuthors.push(await recordAuthor(user, item, ctx));
  }
  for (const item of body.series || []) {
    if (item?.add === false) continue;
    addedSeries.push(await recordSeries(user, item, ctx));
  }
  await save.library();
  if (ctx.later.length) background(() => matchLater(ctx.later)).catch((e) => logWarn('Library match:', e.code || e.message));
  return { authors: addedAuthors, series: addedSeries, owned: ownedLibrary() };
}

export async function finishWizard(user) {
  const lib = ensureLibraryState();
  lib.wizard = {
    completed: true,
    completedAt: new Date().toISOString(),
    completedBy: user.id,
  };
  await save.library();
  return ownedLibrary();
}
