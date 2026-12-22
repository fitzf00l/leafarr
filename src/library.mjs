// Scan the ebook and audiobook folders, match authors and series, and record titles the user already owns
import fs from 'node:fs/promises';
import path from 'node:path';
import { getAuthor, getSeries, searchAuthors, searchCatalog, searchSeries, validAuthorId, validSeriesId } from './catalog.mjs';
import { parseFolderTemplate } from './naming.mjs';
import { AUDIOBOOK_DIR, LIBRARY_DIR, save, state } from './store.mjs';
import { can } from './auth.mjs';
import { cleanTitle, firstAuthor, logWarn, norm, UserError } from './util.mjs';
import { watchAuthor, watchSeries } from './requests.mjs';

const EBOOK_EXT = new Set(['.epub', '.azw3', '.azw', '.mobi', '.pdf', '.fb2', '.kepub']);
const AUDIO_EXT = new Set(['.m4b', '.mp3', '.m4a', '.flac', '.ogg', '.opus', '.aac']);
const LOOKUP_LIMIT = 40;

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

async function walkLibrary(dir, exts, out = []) {
  let entries = [];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walkLibrary(p, exts, out);
    else if (exts.has(path.extname(e.name).toLowerCase())) out.push(p);
  }
  return out;
}

async function readSidecar(filePath) {
  const metaPath = path.join(path.dirname(filePath), 'metadata.json');
  try {
    return JSON.parse(await fs.readFile(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

function templateFolders() {
  try { return parseFolderTemplate(state.settings?.library?.folderTemplate); } catch { return ['{author}', '{title}']; }
}

function valuesFromFolders(root, filePath) {
  const rel = path.relative(root, filePath);
  const parts = rel.split(path.sep).filter(Boolean);
  const folders = parts.slice(0, -1);
  const fileTitle = path.basename(filePath, path.extname(filePath));
  const tokens = templateFolders().map((folder) => [...folder.matchAll(/\{(author|title|series|year|isbn)\}/g)].map((m) => m[1]));
  const found = { author: '', title: '', series: '' };
  tokens.forEach((names, i) => {
    const value = folders[i] || '';
    if (!value) return;
    if (names.includes('author') && !found.author) found.author = value;
    if (names.includes('series') && !found.series) found.series = value;
    if (names.includes('title') && !found.title) found.title = value;
  });
  if (!found.author && folders.length >= 1) found.author = folders[0];
  if (!found.title) found.title = folders.length >= 2 ? folders[folders.length - 1] : fileTitle;
  return { ...found, fileTitle, path: filePath };
}

function bookKey(item) {
  return `${norm(item.author)}::${norm(cleanTitle(item.title) || item.title)}`;
}

async function collectItems() {
  const ebookFiles = [
    ...(await walkLibrary(LIBRARY_DIR, EBOOK_EXT)).map((p) => ({ path: p, root: LIBRARY_DIR, mediaType: 'ebook' })),
    ...(await walkLibrary(AUDIOBOOK_DIR, EBOOK_EXT)).map((p) => ({ path: p, root: AUDIOBOOK_DIR, mediaType: 'ebook' })),
  ];
  const audioFiles = [
    ...(await walkLibrary(AUDIOBOOK_DIR, AUDIO_EXT)).map((p) => ({ path: p, root: AUDIOBOOK_DIR, mediaType: 'audiobook' })),
    ...(await walkLibrary(LIBRARY_DIR, AUDIO_EXT)).map((p) => ({ path: p, root: LIBRARY_DIR, mediaType: 'audiobook' })),
  ];
  const files = [...ebookFiles, ...audioFiles];
  const items = [];
  for (const file of files) {
    const parsed = valuesFromFolders(file.root, file.path);
    const meta = await readSidecar(file.path);
    const author = firstAuthor((meta?.authors || [])[0] || parsed.author || '');
    const title = cleanTitle(meta?.title || parsed.title || parsed.fileTitle) || parsed.fileTitle;
    const seriesName = meta?.series?.title || meta?.series || parsed.series || '';
    items.push({
      path: file.path,
      mediaType: file.mediaType,
      author,
      title,
      seriesName: typeof seriesName === 'string' ? seriesName : '',
      catalogId: meta?.catalogId || meta?.hardcoverId || meta?.openLibraryId || '',
      key: bookKey({ author, title }),
    });
  }
  return items;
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

async function matchAuthor(name) {
  if (!name) return null;
  try {
    const hits = await searchAuthors(name, { limit: 8 });
    return hits.find((hit) => norm(hit.name) === norm(name)) || hits.find((hit) => namesClose(hit.name, name)) || null;
  } catch (e) {
    logWarn('Library author match:', e.code || e.message);
    return null;
  }
}

async function matchTitle(title, author) {
  const q = [title, author].filter(Boolean).join(' ');
  if (!q) return null;
  try {
    const hits = await searchCatalog(q, { limit: 8 });
    return hits.find((hit) => namesClose(hit.title, title) && (!(hit.authors || []).length || namesClose((hit.authors || [])[0], author)))
      || hits.find((hit) => namesClose(hit.title, title))
      || null;
  } catch (e) {
    logWarn('Library title match:', e.code || e.message);
    return null;
  }
}

async function matchSeries(name, author) {
  if (!name) return null;
  try {
    const hits = await searchSeries(name, { limit: 8 });
    return hits.find((hit) => (norm(hit.name) === norm(name) || namesClose(hit.name, name)) && (!author || !hit.author || namesClose(hit.author, author) || norm(hit.author) === norm(author)))
      || hits.find((hit) => norm(hit.name) === norm(name) || namesClose(hit.name, name))
      || null;
  } catch (e) {
    logWarn('Library series match:', e.code || e.message);
    return null;
  }
}

function ownedAuthor(author) {
  const lib = ensureLibraryState();
  return lib.authors.find((row) => (author.id && row.id === author.id) || namesClose(row.name, author.name));
}

function ownedSeries(series) {
  const lib = ensureLibraryState();
  return lib.series.find((row) => (series.id && row.id === series.id) || namesClose(row.name, series.name));
}

export async function scanLibrary({ matchCatalog = true } = {}) {
  const items = await collectItems();
  const authorMap = new Map();
  const seriesMap = new Map();
  for (const item of items) {
    const authorName = item.author || 'Unknown';
    const authorKey = norm(authorName) || 'unknown';
    if (!authorMap.has(authorKey)) {
      authorMap.set(authorKey, {
        name: authorName,
        books: [],
        mediaTypes: new Set(),
      });
    }
    const author = authorMap.get(authorKey);
    author.books.push(item);
    author.mediaTypes.add(item.mediaType);
    if (item.seriesName) {
      const seriesKey = norm(item.seriesName);
      if (!seriesMap.has(seriesKey)) {
        seriesMap.set(seriesKey, { name: item.seriesName, author: authorName, books: [], mediaTypes: new Set() });
      }
      const series = seriesMap.get(seriesKey);
      series.books.push(item);
      series.mediaTypes.add(item.mediaType);
    }
  }

  const authors = [];
  for (const group of authorMap.values()) {
    const uniqueBooks = [...new Map(group.books.map((b) => [b.key, b])).values()];
    const row = {
      id: '',
      name: group.name,
      booksCount: uniqueBooks.length,
      books: uniqueBooks.map((b) => ({ title: b.title, mediaType: b.mediaType, catalogId: b.catalogId })),
      mediaTypes: [...group.mediaTypes],
      image: '',
      matched: false,
      alreadyAdded: false,
    };
    if (matchCatalog) {
      const hit = await matchAuthor(group.name);
      if (hit) {
        row.id = hit.foreignId || hit.id || '';
        row.name = hit.name || row.name;
        row.image = hit.image || '';
        row.matched = true;
      }
    }
    row.alreadyAdded = !!ownedAuthor(row);
    authors.push(row);
  }

  if (matchCatalog) {
    let lookups = 0;
    for (const group of authorMap.values()) {
      for (const book of group.books) {
        if (book.seriesName || lookups >= LOOKUP_LIMIT) continue;
        lookups += 1;
        const hit = book.catalogId ? null : await matchTitle(book.title, book.author);
        const seriesName = hit?.series?.title || '';
        if (!seriesName) continue;
        book.seriesName = seriesName;
        const seriesKey = norm(seriesName);
        if (!seriesMap.has(seriesKey)) {
          seriesMap.set(seriesKey, {
            name: seriesName,
            author: book.author,
            seriesId: hit.series?.id || '',
            books: [],
            mediaTypes: new Set(),
          });
        }
        const series = seriesMap.get(seriesKey);
        series.books.push(book);
        series.mediaTypes.add(book.mediaType);
        if (hit.series?.id) series.seriesId = hit.series.id;
      }
    }
  }

  const series = [];
  for (const group of seriesMap.values()) {
    const uniqueBooks = [...new Map(group.books.map((b) => [b.key, b])).values()];
    const row = {
      id: group.seriesId || '',
      name: group.name,
      author: group.author || '',
      booksCount: uniqueBooks.length,
      books: uniqueBooks.map((b) => ({ title: b.title, mediaType: b.mediaType })),
      mediaTypes: [...group.mediaTypes],
      matched: false,
      alreadyAdded: false,
    };
    if (matchCatalog && !row.id) {
      const hit = await matchSeries(group.name, group.author);
      if (hit) {
        row.id = hit.id || '';
        row.name = hit.name || row.name;
        row.author = hit.author || row.author;
        row.matched = true;
      }
    } else if (row.id) {
      row.matched = true;
    }
    row.alreadyAdded = !!ownedSeries(row);
    series.push(row);
  }

  authors.sort((a, b) => a.name.localeCompare(b.name));
  series.sort((a, b) => a.name.localeCompare(b.name));
  const lib = ensureLibraryState();
  return {
    libraryDir: LIBRARY_DIR,
    audiobookDir: AUDIOBOOK_DIR,
    fileCount: items.length,
    bookCount: new Set(items.map((i) => i.key)).size,
    empty: items.length === 0,
    wizardCompleted: !!lib.wizard.completed,
    offerWizard: items.length === 0 || !lib.wizard.completed,
    authors,
    series,
    ownedAuthors: lib.authors,
    ownedSeries: lib.series,
  };
}

export async function libraryStatus() {
  const scan = await scanLibrary({ matchCatalog: false });
  return {
    libraryDir: scan.libraryDir,
    audiobookDir: scan.audiobookDir,
    fileCount: scan.fileCount,
    bookCount: scan.bookCount,
    empty: scan.empty,
    wizardCompleted: scan.wizardCompleted,
    offerWizard: scan.offerWizard,
    ownedAuthorCount: scan.ownedAuthors.length,
    ownedSeriesCount: scan.ownedSeries.length,
  };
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

async function recordAuthor(user, item) {
  const lib = ensureLibraryState();
  let id = String(item.id || '');
  let name = String(item.name || '').trim();
  if (id && validAuthorId(id)) {
    try {
      const author = await getAuthor(id);
      name = author.name || name;
    } catch { /* keep the scanned name */ }
  } else if (name) {
    const hit = await matchAuthor(name);
    if (hit) {
      id = hit.foreignId || hit.id || '';
      name = hit.name || name;
    }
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
    await watchAuthor(user, await getAuthor(id), item.mediaType || (row.mediaTypes.includes('audiobook') && row.mediaTypes.includes('ebook') ? 'both' : row.mediaTypes[0] || 'ebook'));
  }
  return publicOwnedAuthor(row);
}

async function recordSeries(user, item) {
  const lib = ensureLibraryState();
  let id = String(item.id || '');
  let name = String(item.name || '').trim();
  let author = String(item.author || '').trim();
  if (id && validSeriesId(id)) {
    try {
      const series = await getSeries(id);
      name = series.name || name;
      author = series.author || author;
    } catch { /* keep the scanned name */ }
  } else if (name) {
    const hit = await matchSeries(name, author);
    if (hit) {
      id = hit.id || '';
      name = hit.name || name;
      author = hit.author || author;
    }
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
    await watchSeries(user, await getSeries(id), item.mediaType || 'ebook');
  }
  return publicOwnedSeries(row);
}

export async function addOwned(user, body = {}) {
  ensureLibraryState();
  const addedAuthors = [];
  const addedSeries = [];
  for (const item of body.authors || []) {
    if (item?.add === false) continue;
    addedAuthors.push(await recordAuthor(user, item));
  }
  for (const item of body.series || []) {
    if (item?.add === false) continue;
    addedSeries.push(await recordSeries(user, item));
  }
  await save.library();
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
