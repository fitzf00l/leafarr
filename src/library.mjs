// Scan the ebook and audiobook folders, match authors and series, and record titles the user already owns
import { catalogKey, getAuthor, getSeries, hasSeriesCatalog, lookupBatchSize, lookupMany, validAuthorId, validSeriesId } from './catalog.mjs';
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

const matches = diskCache('matches', { maxEntries: 20000 });
const DAY = 24 * 3600e3;
const matchKey = (kind, ...parts) => `${catalogKey()}:${kind}:${parts.map((x) => norm(x)).join('|')}`;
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
  return items.map((item, i) => matches.set(spec.key(item), spec.pick(item, results[i] || [])).value);
}

const refreshing = new Set();
function refreshStaleMatches(kind, items) {
  if (refreshing.has(kind)) return;
  const stale = items.filter((item) => { const e = known(kind, item); return e && !matchFresh(e); }).slice(0, LOOKUP_LIMIT);
  if (!stale.length) return;
  refreshing.add(kind);
  background(async () => {
    const size = lookupBatchSize();
    for (let i = 0; i < stale.length; i += size) await lookup(kind, stale.slice(i, i + size));
  }).catch((e) => logWarn(`Library ${kind} refresh:`, e.code || e.message)).finally(() => refreshing.delete(kind));
}

function matchesById(kind) {
  const prefix = `${catalogKey()}:${kind}:`;
  const out = new Map();
  for (const key of matches.keys()) {
    if (!key.startsWith(prefix)) continue;
    const v = matches.get(key).value;
    if (v) out.set(v.foreignId || v.id, v);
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

async function runLookups(kind, items, cap, job) {
  const pending = items.filter((item) => !known(kind, item)).slice(0, cap);
  job.total += pending.length;
  const size = lookupBatchSize();
  for (let i = 0; i < pending.length; i += size) {
    if (job.state !== 'running') return;
    const batch = pending.slice(i, i + size);
    await lookup(kind, batch);
    job.done += batch.length;
  }
  refreshStaleMatches(kind, items);
}

async function matchGroups(job) {
  const authors = job.grouped.authors.filter(matchable).sort((a, b) => a.name.localeCompare(b.name));
  const titles = job.titles;
  const seriesLeft = () => (hasSeriesCatalog() ? seriesGroups(job.grouped, titles).filter((g) => !g.seriesId) : []);
  // Estimate the total up front so progress does not jump backwards.
  const count = (kind, list, cap) => Math.min(cap, list.filter((x) => !known(kind, x)).length);
  job.estimate = count('author', authors, AUTHOR_LIMIT) + count('title', titles, LOOKUP_LIMIT) + count('series', seriesLeft(), LOOKUP_LIMIT);
  try {
    await runLookups('author', authors, AUTHOR_LIMIT, job);
    if (job.state === 'running') await runLookups('title', titles, LOOKUP_LIMIT, job);
    if (job.state === 'running') await runLookups('series', seriesLeft(), LOOKUP_LIMIT, job);
    if (job.state === 'running') job.state = 'done';
  } catch (e) {
    logWarn('Library match:', e.code || e.message);
    if (job.state === 'running') {
      job.state = 'done';
      job.error = e.code || e.message;
    }
  }
}

function newJob(index) {
  const grouped = groupItems(index.items);
  return { index, grouped, titles: titleCandidates(grouped.authors), state: 'running', revision: 0, done: 0, total: 0, estimate: 0, error: null };
}

function jobResult(job) {
  const total = Math.max(job.total, job.state === 'running' ? job.estimate : 0);
  const result = scanResult(job.index, job.grouped, true, job.titles);
  for (const row of [...result.authors, ...result.series]) delete row.books;
  return {
    ...result,
    matching: { state: job.state, revision: job.revision, done: job.done, total, error: job.error },
  };
}

export async function scanLibrary({ matchCatalog = true } = {}) {
  const index = await refreshLibraryIndex();
  if (!matchCatalog) return scanResult(index, groupItems(index.items), false);
  const job = newJob(index);
  await matchGroups(job);
  return jobResult(job);
}

let scanJob = null;
let starting = null;

export async function startScan() {
  if (scanJob?.state === 'running') return jobResult(scanJob);
  if (!starting) {
    starting = (async () => {
      const job = newJob(await libraryIndex());
      scanJob = job;
      background(async () => {
        if (Date.now() - job.index.at > 30e3) {
          const fresh = await refreshLibraryIndex().catch(() => job.index);
          if (job.state !== 'running') return;
          job.index = fresh;
          job.revision += 1;
          job.grouped = groupItems(fresh.items);
          job.titles = titleCandidates(job.grouped.authors);
        }
        await matchGroups(job);
      });
      return job;
    })().finally(() => { starting = null; });
  }
  return jobResult(await starting);
}

export function scanProgress() {
  if (!scanJob) return { matching: { state: 'idle', done: 0, total: 0, error: null } };
  return jobResult(scanJob);
}

export function cancelScan() {
  if (scanJob?.state === 'running') scanJob.state = 'cancelled';
  return scanProgress();
}

// Saved wizard state and the cached counts. Never waits for a scan.
export function libraryStatus() {
  return statusOf(peekLibraryIndex());
}

export async function libraryStatusReady() {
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
  } else if (name && hasSeriesCatalog()) {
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
