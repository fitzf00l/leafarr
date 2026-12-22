// Request lifecycle: approve, download, import into the matching library folder
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import { applyEdition, authorBooks, getBook, seriesBooks } from './catalog.mjs';
import { chaptarrAvailability, chaptarrBookState, chaptarrEnabled, fulfillInChaptarr } from './chaptarr.mjs';
import { clientStatus, startClientDownload } from './downloads.mjs';
import { findReleases } from './indexers.mjs';
import { currentTemplate, folderParts, libraryPath } from './naming.mjs';
import { notify } from './notify.mjs';
import { AUDIOBOOK_DIR, LIBRARY_DIR, libraryRoot, mediaOf, save, state } from './store.mjs';
import { can } from './auth.mjs';
import { cleanTitle, firstAuthor, log, logWarn, norm, randomId, safeName, UserError } from './util.mjs';

export const ACTIVE = ['downloading', 'processing'];
const EBOOK_EXT = new Set(['.epub', '.azw3', '.azw', '.mobi', '.pdf', '.fb2', '.kepub']);
const AUDIO_EXT = new Set(['.m4b', '.mp3', '.m4a', '.flac', '.ogg', '.opus', '.aac']);
const EBOOK_RANK = { '.epub': 5, '.azw3': 4, '.kepub': 4, '.azw': 3, '.mobi': 3, '.fb2': 2, '.pdf': 1 };
const AUDIO_RANK = { '.m4b': 5, '.m4a': 4, '.mp3': 3, '.flac': 2, '.opus': 2, '.ogg': 1, '.aac': 1 };

const reqMedia = (r) => mediaOf(r?.mediaType || r?.book?.mediaType);
const sameMedia = (r, bookId, mediaType) => r.bookId === bookId && reqMedia(r) === mediaOf(mediaType);

export function publicRequest(r) {
  const u = state.users.find((x) => x.id === r.requestedBy);
  const a = state.users.find((x) => x.id === r.decidedBy);
  return {
    id: r.id, bookId: r.bookId, mediaType: reqMedia(r), status: r.status, progress: r.progress || 0, eta: r.eta || '',
    message: r.message || null, createdAt: r.createdAt, updatedAt: r.updatedAt,
    stalled: r.status === 'downloading' && !!r.stalled,
    release: r.release ? { title: r.release.title, size: r.release.size, indexer: r.release.indexer, protocol: r.release.protocol || 'usenet', format: r.release.format || '' } : null,
    book: r.book,
    requestedBy: u ? { id: u.id, username: u.username } : null,
    decidedBy: a ? { id: a.id, username: a.username } : null,
  };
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

function libraryRootFor(filePath) {
  const resolved = path.resolve(filePath);
  const audioRoot = path.resolve(AUDIOBOOK_DIR);
  return resolved === audioRoot || resolved.startsWith(audioRoot + path.sep) ? AUDIOBOOK_DIR : LIBRARY_DIR;
}

function titleKeys(title, authorName) {
  const cleaned = cleanTitle(String(title || '').replace(/\s*\(\d{4}\)\s*$/, ''));
  const keys = [norm(cleaned)];
  if (authorName) {
    const stripped = cleaned.replace(new RegExp(authorName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), ' ');
    keys.push(norm(stripped));
  }
  return [...new Set(keys.filter(Boolean))];
}

function itemFromPath(root, p, mediaType) {
  const rel = path.relative(root, p);
  const parts = rel.split(path.sep);
  const fileTitle = path.basename(p, path.extname(p));
  const author = parts.length >= 2 ? parts[0] : '';
  const folderTitle = parts.length >= 3 ? parts[1] : '';
  const title = folderTitle || fileTitle;
  const keys = [...new Set([...titleKeys(title, author), ...titleKeys(fileTitle, author)])];
  return {
    path: p,
    key: keys[0] || '',
    keys,
    author: norm(firstAuthor(author)),
    title,
    authorName: author,
    mediaType,
  };
}

let libraryCache = { at: 0, ebook: [], audiobook: [] };
async function libraryItems() {
  if (Date.now() - libraryCache.at < 30e3) return libraryCache;
  const ebookFiles = [...await walkLibrary(LIBRARY_DIR, EBOOK_EXT), ...await walkLibrary(AUDIOBOOK_DIR, EBOOK_EXT)];
  const audioFiles = [...await walkLibrary(AUDIOBOOK_DIR, AUDIO_EXT), ...await walkLibrary(LIBRARY_DIR, AUDIO_EXT)];
  libraryCache = {
    at: Date.now(),
    ebook: ebookFiles.map((p) => itemFromPath(libraryRootFor(p), p, 'ebook')),
    audiobook: audioFiles.map((p) => itemFromPath(libraryRootFor(p), p, 'audiobook')),
  };
  return libraryCache;
}

function closeTitle(a, b) {
  if (!a || !b || Math.min(a.length, b.length) < 8 || Math.abs(a.length - b.length) > 2) return false;
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return rows[a.length][b.length] <= 2;
}

function titleHit(item, key) {
  return (item.keys || [item.key]).some((k) => k === key || k.includes(key) || key.includes(k) || closeTitle(k, key));
}

function inLibrary(items, book) {
  const key = norm(cleanTitle(book.title));
  for (const name of book.authors || []) {
    const author = norm(firstAuthor(name));
    if (items.some((i) => titleHit(i, key) && (!author || !i.author || i.author === author))) {
      return true;
    }
  }
  return !(book.authors || []).length && items.some((i) => titleHit(i, key));
}

function requestStatus(bookId, mediaType) {
  const req = state.requests.find((r) => sameMedia(r, bookId, mediaType) && r.status !== 'declined');
  if (!req) return null;
  return { state: req.status, progress: req.progress || 0, requestId: req.id };
}

export async function statusResolver() {
  const items = await libraryItems();
  return (book) => {
    const ebook = inLibrary(items.ebook, book) ? { state: 'available' } : requestStatus(book.id, 'ebook');
    const audiobook = inLibrary(items.audiobook, book) ? { state: 'available' } : requestStatus(book.id, 'audiobook');
    const stateName = ebook?.state === 'available' || audiobook?.state === 'available'
      ? 'available'
      : ebook?.state || audiobook?.state || null;
    if (!stateName && !ebook && !audiobook) return null;
    return {
      state: stateName,
      progress: ebook?.progress || audiobook?.progress || 0,
      requestId: ebook?.requestId || audiobook?.requestId,
      ebook,
      audiobook,
    };
  };
}

export async function bookFor(id) {
  return getBook(id);
}

function touch(r, patch) {
  Object.assign(r, patch, { updatedAt: new Date().toISOString() });
}

const mediaList = (v) => (String(v || '').toLowerCase() === 'both' ? ['ebook', 'audiobook'] : [mediaOf(v)]);

let grabChain = Promise.resolve();
function enqueueGrab(req) {
  grabChain = grabChain.then(() => grab(req)).catch((e) => fail(req, e));
}

async function createRequestForBook(user, book, mediaType, { quiet = false, queued = false } = {}) {
  const media = mediaOf(mediaType);
  const full = { ...book, mediaType: media };
  const st = await statusResolver();
  const existing = st(full);
  const remote = chaptarrEnabled() ? await chaptarrAvailability(full) : null;
  if (existing?.[media]?.state === 'available' || remote?.[media]) throw new UserError('already_available');
  if (state.requests.some((r) => sameMedia(r, full.id, media) && !['declined', 'failed'].includes(r.status))) throw new UserError('already_requested');
  const req = {
    id: randomId(5), bookId: full.id, book: full, editionId: full.editionId || '', mediaType: media,
    status: can(user, 'autoApprove') ? 'searching' : 'pending',
    requestedBy: user.id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  state.requests.push(req);
  await save.requests();
  const kind = media === 'audiobook' ? 'audiobook' : 'ebook';
  if (!quiet && req.status === 'pending') await notify('pending', { title: full.title, body: `${user.username} requested the ${kind} of ${full.title}`, cover: full.cover });
  if (req.status === 'searching') {
    if (queued) enqueueGrab(req);
    else queueMicrotask(() => grab(req).catch((e) => fail(req, e)));
  }
  return req;
}

export async function createRequest(user, bookId, editionId, mediaType = 'ebook') {
  if (!can(user, 'request')) throw new UserError('forbidden', {}, 403);
  const book = applyEdition(await bookFor(bookId), editionId);
  return createRequestForBook(user, book, mediaType);
}

export async function createBulkRequests(user, books, mediaType = 'ebook') {
  if (!can(user, 'request')) throw new UserError('forbidden', {}, 403);
  const created = [];
  const skipped = [];
  for (const book of books || []) {
    for (const media of mediaList(mediaType)) {
      try {
        created.push(await createRequestForBook(user, book, media, { quiet: true, queued: true }));
      } catch (e) {
        if (e.code === 'already_available' || e.code === 'already_requested') skipped.push({ bookId: book.id, mediaType: media, reason: e.code });
        else throw e;
      }
    }
  }
  if (created.length) {
    const pending = created.filter((r) => r.status === 'pending').length;
    await notify(pending ? 'pending' : 'approved', {
      title: created[0].book.title,
      body: `${user.username} requested ${created.length} book${created.length === 1 ? '' : 's'}`,
      cover: created[0].book.cover,
    });
  }
  return { created: created.length, skipped: skipped.length, requests: created.map(publicRequest) };
}

export async function requestAuthorBooks(user, authorId, mediaType = 'ebook') {
  const books = await authorBooks(authorId, { limit: 200 });
  if (!books.length) throw new UserError('invalid_author');
  return createBulkRequests(user, books, mediaType);
}

export async function requestSeriesBooks(user, seriesId, mediaType = 'ebook') {
  const books = await seriesBooks(seriesId, { limit: 80 });
  if (!books.length) throw new UserError('invalid_series');
  return createBulkRequests(user, books, mediaType);
}

export function publicWatch(w) {
  const u = state.users.find((x) => x.id === w.requestedBy);
  return {
    id: w.id, kind: w.kind || (w.seriesId ? 'series' : 'author'),
    authorId: w.authorId || '', authorName: w.authorName || w.seriesName || '',
    seriesId: w.seriesId || '', seriesName: w.seriesName || '',
    mediaTypes: w.mediaTypes || ['ebook'],
    createdAt: w.createdAt, lastCheck: w.lastCheck || null, knownCount: (w.knownBookIds || []).length,
    requestedBy: u ? { id: u.id, username: u.username } : null,
  };
}

export async function watchAuthor(user, author, mediaType = 'ebook') {
  if (!can(user, 'request')) throw new UserError('forbidden', {}, 403);
  const mediaTypes = mediaList(mediaType);
  const existing = state.watches.find((w) => w.authorId === author.foreignId && w.requestedBy === user.id);
  const books = await authorBooks(author.foreignId, { limit: 200 });
  if (existing) {
    existing.mediaTypes = mediaTypes;
    existing.authorName = author.name;
    existing.knownBookIds = [...new Set([...(existing.knownBookIds || []), ...books.map((b) => b.id)])];
    existing.updatedAt = new Date().toISOString();
    await save.watches();
    return publicWatch(existing);
  }
  const watch = {
    id: randomId(5), kind: 'author', authorId: author.foreignId, authorName: author.name, mediaTypes,
    requestedBy: user.id, createdAt: new Date().toISOString(), knownBookIds: books.map((b) => b.id), lastCheck: Date.now(),
  };
  state.watches.push(watch);
  await save.watches();
  return publicWatch(watch);
}

export async function watchSeries(user, series, mediaType = 'ebook') {
  if (!can(user, 'request')) throw new UserError('forbidden', {}, 403);
  const mediaTypes = mediaList(mediaType);
  const existing = state.watches.find((w) => w.seriesId === series.id && w.requestedBy === user.id);
  const books = await seriesBooks(series.id, { limit: 80 });
  if (existing) {
    existing.kind = 'series';
    existing.mediaTypes = mediaTypes;
    existing.seriesName = series.name;
    existing.authorName = series.author || existing.authorName || series.name;
    existing.knownBookIds = [...new Set([...(existing.knownBookIds || []), ...books.map((b) => b.id)])];
    existing.updatedAt = new Date().toISOString();
    await save.watches();
    return publicWatch(existing);
  }
  const watch = {
    id: randomId(5), kind: 'series', seriesId: series.id, seriesName: series.name,
    authorId: series.authorId || '', authorName: series.author || series.name, mediaTypes,
    requestedBy: user.id, createdAt: new Date().toISOString(), knownBookIds: books.map((b) => b.id), lastCheck: Date.now(),
  };
  state.watches.push(watch);
  await save.watches();
  return publicWatch(watch);
}

export async function unwatchAuthor(user, id) {
  const watch = state.watches.find((w) => w.id === id || w.authorId === id || w.seriesId === id);
  if (!watch) throw new UserError('not_found', {}, 404);
  if (watch.requestedBy !== user.id && user.role !== 'admin') throw new UserError('forbidden', {}, 403);
  state.watches = state.watches.filter((w) => w.id !== watch.id);
  await save.watches();
  return { ok: true };
}

let watching = false;
export async function pollWatches() {
  if (watching) return;
  watching = true;
  try {
  for (const watch of state.watches) {
    const user = state.users.find((u) => u.id === watch.requestedBy && !u.disabled);
    if (!user || !can(user, 'request')) continue;
    try {
      const seriesWatch = watch.kind === 'series' || !!watch.seriesId;
      const books = seriesWatch ? await seriesBooks(watch.seriesId, { limit: 80 }) : await authorBooks(watch.authorId, { limit: 200 });
      const known = new Set(watch.knownBookIds || []);
      const fresh = books.filter((b) => !known.has(b.id));
      if (fresh.length) {
        for (const media of watch.mediaTypes || ['ebook']) {
          await createBulkRequests(user, fresh, media);
        }
        const label = seriesWatch ? `Series watch ${watch.seriesName || watch.authorName}` : `Author watch ${watch.authorName}`;
        log(`${label}: ${fresh.length} new book${fresh.length === 1 ? '' : 's'}`);
      }
      watch.knownBookIds = [...new Set([...(watch.knownBookIds || []), ...books.map((b) => b.id)])];
      watch.lastCheck = Date.now();
      await save.watches();
    } catch (e) {
      logWarn(`${watch.kind === 'series' || watch.seriesId ? 'Series' : 'Author'} watch ${watch.seriesName || watch.authorName}:`, e.code || e.message);
    }
  }
  } finally {
    watching = false;
  }
}

export async function createManualRequest(user, body) {
  if (!can(user, 'request')) throw new UserError('forbidden', {}, 403);
  const title = String(body.title || '').trim();
  const author = String(body.author || '').trim();
  if (!title) throw new UserError('invalid_request');
  const media = mediaOf(body.mediaType);
  const book = {
    id: `manual-${randomId(4)}`, title, authors: author ? [author] : [], isbn: String(body.isbn || '').trim(),
    language: body.language || state.settings.general.contentLanguage, cover: '', description: '', editions: [], manual: true, mediaType: media,
  };
  const req = {
    id: randomId(5), bookId: book.id, book, mediaType: media, status: can(user, 'autoApprove') ? 'searching' : 'pending',
    requestedBy: user.id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), manual: true,
  };
  state.requests.push(req);
  await save.requests();
  if (req.status === 'searching') queueMicrotask(() => grab(req).catch((e) => fail(req, e)));
  return req;
}

export async function searchManual(user, body) {
  if (!can(user, 'manageRequests') && !can(user, 'request')) throw new UserError('forbidden', {}, 403);
  const book = { title: body.title, authors: body.author ? [body.author] : [], isbn: body.isbn || '', language: body.language, mediaType: mediaOf(body.mediaType) };
  const rel = await findReleases(book, body.q || '');
  return rel.map(({ link, ...r }) => r);
}

async function fail(req, e) {
  touch(req, { status: 'failed', message: { code: e.code || 'failed', params: e.params || { message: e.message } } });
  await save.requests();
  logWarn(`Request ${req.book.title} failed:`, e.code || e.message);
  await notify('failed', { title: req.book.title, body: e.message || e.code, cover: req.book.cover });
}

async function grabChaptarr(req) {
  touch(req, { status: 'searching', progress: 0, message: null });
  await save.requests();
  const result = await fulfillInChaptarr(req.book, reqMedia(req));
  req.chaptarr = { bookId: result.bookId, authorId: result.authorId || 0 };
  if (result.available) {
    touch(req, { status: 'available', progress: 100, message: null });
    await save.requests();
    const ready = reqMedia(req) === 'audiobook' ? 'is ready to listen' : 'is ready to read';
    await notify('available', { title: req.book.title, body: `${req.book.title} ${ready}`, cover: req.book.cover });
    log(`Chaptarr already has ${reqMedia(req)} ${req.book.title}`);
    return req;
  }
  touch(req, { status: 'searching', lastSearch: Date.now(), message: null });
  await save.requests();
  log(`Sent ${reqMedia(req)} ${req.book.title} to Chaptarr as book ${result.bookId}`);
  return req;
}

async function grab(req, guid) {
  if (chaptarrEnabled() && !guid) return grabChaptarr(req);
  touch(req, { status: 'searching', progress: 0, message: null });
  await save.requests();
  const book = { ...req.book, mediaType: reqMedia(req) };
  const releases = await findReleases(book, req.searchTerm || '');
  const pick = guid ? releases.find((r) => r.guid === guid) : releases.find((r) => r.ok);
  if (!pick) {
    touch(req, { status: 'not_found', message: { code: 'not_found' }, lastSearch: Date.now() });
    await save.requests();
    return req;
  }
  const download = await startClientDownload(req, pick);
  touch(req, {
    status: 'downloading', progress: 0, download, lastProgressAt: Date.now(), stalled: false,
    release: { title: pick.title, size: pick.size, indexer: pick.indexer, protocol: pick.protocol, format: pick.format, guid: pick.guid },
  });
  await save.requests();
  log(`Downloading ${reqMedia(req)} ${req.book.title} from ${pick.indexer}: ${pick.title}`);
  return req;
}

export async function approveRequest(user, id, guid) {
  const req = state.requests.find((r) => r.id === id);
  if (!req) throw new UserError('not_found', {}, 404);
  if (req.status !== 'pending' && req.status !== 'not_found' && req.status !== 'failed') throw new UserError('invalid_request');
  req.decidedBy = user.id;
  await notify('approved', { title: req.book.title, body: `${user.username} approved ${req.book.title}`, cover: req.book.cover });
  await grab(req, guid);
  return req;
}

export async function declineRequest(user, id) {
  const req = state.requests.find((r) => r.id === id);
  if (!req) throw new UserError('not_found', {}, 404);
  touch(req, { status: 'declined', decidedBy: user.id });
  await save.requests();
  await notify('declined', { title: req.book.title, body: `${req.book.title} was declined`, cover: req.book.cover });
  return req;
}

export async function requestWithRelease(user, bookId, guid, q, mediaType = 'ebook') {
  const media = mediaOf(mediaType);
  let req = state.requests.find((r) => sameMedia(r, bookId, media) && r.status !== 'declined');
  if (!req) {
    const book = { ...(await bookFor(bookId)), mediaType: media };
    req = {
      id: randomId(5), bookId: book.id, book, mediaType: media, status: 'searching', searchTerm: q || '',
      requestedBy: user.id, decidedBy: user.id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    state.requests.push(req);
  } else {
    req.searchTerm = q || req.searchTerm || '';
    req.decidedBy = user.id;
  }
  await grab(req, guid);
  return req;
}

async function collectFiles(root, exts) {
  const st = await fs.stat(root).catch(() => null);
  if (!st) return [];
  if (st.isFile()) return exts.has(path.extname(root).toLowerCase()) ? [root] : [];
  const out = [];
  const walk = async (dir) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (exts.has(path.extname(e.name).toLowerCase())) out.push(p);
    }
  };
  await walk(root);
  return out;
}

async function placeFile(src, dest, keep) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  if (keep) {
    try { await fs.link(src, dest); return; } catch { /* copy below */ }
    await fs.copyFile(src, dest);
    return;
  }
  try { await fs.rename(src, dest); } catch {
    await fs.copyFile(src, dest);
    await fs.unlink(src).catch(() => {});
  }
}

async function writeSidecar(dir, book, user, mediaType) {
  const meta = {
    title: book.title, authors: book.authors || [], isbn: book.isbn || '', language: book.language || '',
    year: book.year || '', description: book.description || '', subjects: book.subjects || [],
    catalogId: book.manual ? '' : book.id,
    openLibraryId: String(book.id || '').startsWith('OL') ? book.id : '',
    hardcoverId: String(book.id || '').startsWith('HC') ? book.id : '',
    mediaType,
    requestedBy: user?.username || '',
  };
  await fs.writeFile(path.join(dir, 'metadata.json'), JSON.stringify(meta, null, 2));
  if (book.cover) {
    try {
      const r = await fetch(book.cover, { signal: AbortSignal.timeout(15000) });
      if (r.ok) await fs.writeFile(path.join(dir, 'cover.jpg'), Buffer.from(await r.arrayBuffer()));
    } catch { /* cover is optional */ }
  }
}

async function importEbook(req, src, keep) {
  const files = await collectFiles(src, EBOOK_EXT);
  if (!files.length) throw new UserError('no_ebook_files');
  files.sort((a, b) => (EBOOK_RANK[path.extname(b).toLowerCase()] || 0) - (EBOOK_RANK[path.extname(a).toLowerCase()] || 0));
  const best = files[0];
  const destDir = libraryPath(LIBRARY_DIR, folderParts(currentTemplate(state.settings), req.book));
  const ext = path.extname(best).toLowerCase();
  const dest = path.join(destDir, `${safeName(cleanTitle(req.book.title) || req.book.title)}${ext}`);
  if (fss.existsSync(dest)) {
    logWarn(`${dest} already exists, keeping the library copy`);
  } else {
    await placeFile(best, dest, keep);
  }
  return dest;
}

async function importAudiobook(req, src, keep) {
  const files = await collectFiles(src, AUDIO_EXT);
  if (!files.length) throw new UserError('no_audiobook_files');
  files.sort((a, b) => (AUDIO_RANK[path.extname(b).toLowerCase()] || 0) - (AUDIO_RANK[path.extname(a).toLowerCase()] || 0)
    || a.localeCompare(b));
  const destDir = libraryPath(AUDIOBOOK_DIR, folderParts(currentTemplate(state.settings), req.book));
  const existing = await collectFiles(destDir, AUDIO_EXT);
  if (existing.length) {
    logWarn(`${destDir} already has audiobook files, keeping the library copy`);
    return destDir;
  }
  const author = firstAuthor((req.book.authors || [])[0]) || 'Unknown';
  const title = cleanTitle(req.book.title) || req.book.title;
  if (files.length === 1) {
    const ext = path.extname(files[0]).toLowerCase();
    const dest = path.join(destDir, `${safeName(`${author} - ${title}`)}${ext}`);
    await placeFile(files[0], dest, keep);
    return dest;
  }
  for (const file of files) {
    await placeFile(file, path.join(destDir, path.basename(file)), keep);
  }
  return destDir;
}

async function importDownload(req, src, keep) {
  touch(req, { status: 'processing', progress: 100 });
  await save.requests();
  const media = reqMedia(req);
  const dest = media === 'audiobook' ? await importAudiobook(req, src, keep) : await importEbook(req, src, keep);
  const destDir = libraryPath(libraryRoot(media), folderParts(currentTemplate(state.settings), req.book));
  const user = state.users.find((u) => u.id === req.requestedBy);
  await writeSidecar(destDir, req.book, user, media);
  libraryCache.at = 0;
  touch(req, { status: 'available', path: dest, message: null });
  await save.requests();
  const ready = media === 'audiobook' ? 'is ready to listen' : 'is ready to read';
  await notify('available', { title: req.book.title, body: `${req.book.title} ${ready}`, cover: req.book.cover });
  log(`Imported ${media} ${req.book.title} → ${dest}`);
}

export async function poll() {
  const stallMs = (Number(state.settings.general.stallHours) || 6) * 3600e3;
  if (chaptarrEnabled()) {
    for (const req of state.requests.filter((r) => r.chaptarr?.bookId && ['searching', 'downloading', 'processing'].includes(r.status))) {
      try {
        const st = await chaptarrBookState(req.chaptarr.bookId);
        if (st.state === 'available') {
          libraryCache.at = 0;
          touch(req, { status: 'available', progress: 100, message: null, release: st.release || req.release || null });
          await save.requests();
          const ready = reqMedia(req) === 'audiobook' ? 'is ready to listen' : 'is ready to read';
          await notify('available', { title: req.book.title, body: `${req.book.title} ${ready}`, cover: req.book.cover });
        } else if (st.state === 'failed') {
          await fail(req, { code: 'failed', message: st.message || 'Chaptarr download failed' });
        } else if (st.state !== req.status || (st.progress || 0) !== (req.progress || 0)) {
          touch(req, { status: st.state, progress: st.progress || 0, eta: st.eta || '', release: st.release || req.release || null });
          await save.requests();
        }
      } catch (e) {
        logWarn(`Chaptarr poll ${req.book.title}:`, e.params?.message || e.code || e.message);
      }
    }
  }
  for (const req of state.requests.filter((r) => r.status === 'downloading' && r.download)) {
    try {
      const st = await clientStatus(req.download);
      if (st.state === 'downloading') {
        const progressed = (st.progress || 0) > (req.progress || 0);
        touch(req, { progress: st.progress || 0, eta: st.eta || '', lastProgressAt: progressed ? Date.now() : req.lastProgressAt });
        if (!req.stalled && Date.now() - (req.lastProgressAt || Date.now()) > stallMs) {
          req.stalled = true;
          await notify('stalled', { title: req.book.title, body: `${req.book.title} has stalled`, cover: req.book.cover });
        }
        await save.requests();
      } else if (st.state === 'done') {
        await importDownload(req, st.path, !!st.keep);
      } else if (st.state === 'failed' || st.state === 'missing') {
        await fail(req, { code: st.state, message: st.message || st.state });
      }
    } catch (e) {
      logWarn(`Poll ${req.book.title}:`, e.message);
    }
  }
  if (state.watches.some((w) => Date.now() - (w.lastCheck || 0) > 30 * 60e3)) {
    pollWatches().catch((e) => logWarn('Author watches:', e.message));
  }
  const retryH = Number(state.settings.general.retryHours) || 0;
  if (retryH > 0) {
    for (const req of state.requests.filter((r) => r.status === 'not_found' || (chaptarrEnabled() && r.chaptarr?.bookId && r.status === 'searching'))) {
      if (Date.now() - (req.lastSearch || 0) < retryH * 3600e3) continue;
      grab(req).catch((e) => fail(req, e));
    }
  }
}
