// Leafarr – ebook and audiobook request manager
// Hardcover / Open Library catalog → Chaptarr, or Newznab / Prowlarr → download clients → library folder
import http from 'node:http';
import fss from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { can, createLocalUser, endSessionsOf, login, logout, publicUser, sessionUser, setupOwner, setupRequired } from './src/auth.mjs';
import {
  applyEdition, authorBooks, catalogName, GENRES, getAuthor, getSeries, searchAuthors, searchCatalog,
  searchSeries, seriesBooks, subjectBooks, validAuthorId, validBookId, validSeriesId,
} from './src/catalog.mjs';
import { chaptarrAvailability, chaptarrEnabled, testChaptarr } from './src/chaptarr.mjs';
import { testHardcover } from './src/hardcover.mjs';
import { mentionIndex } from './src/reddit-mentions.mjs';
import { communityIndex } from './src/goodreads-lists.mjs';
import { resetRedditBot, redditBotConfig, testRedditBot } from './src/reddit-bot.mjs';
import { findReleases, testIndexer, testProwlarr } from './src/indexers.mjs';
import { discoverAll, discoverOne, discoverRowList, parseDiscoverFilters, shownRowItems } from './src/discover.mjs';
import { flushDiskCaches } from './src/disk-cache.mjs';
import {
  addOwned, cancelScan, finishWizard, libraryCounts, libraryStatus, ownedLibrary, scanLibrary, scanProgress, startScan,
} from './src/library.mjs';
import { startLibraryIndex } from './src/library-index.mjs';
import { folderParts, parseFolderTemplate, PREVIEW_BOOKS } from './src/naming.mjs';
import { EVENTS, testNotify } from './src/notify.mjs';
import { testNzbget } from './src/nzbget.mjs';
import { testQbit } from './src/qbit.mjs';
import {
  ACTIVE, approveRequest, bookFor, createManualRequest, createRequest, declineRequest, poll, pollWatches, publicRequest,
  publicWatch, requestAuthorBooks, requestSeriesBooks, requestWithRelease, searchManual, statusResolver,
  unwatchAuthor, watchAuthor, watchSeries,
} from './src/requests.mjs';
import { testSab } from './src/sab.mjs';
import { AUDIOBOOK_DIR, LIBRARY_DIR, loadState, mediaOf, save, state } from './src/store.mjs';
import { testTransmission } from './src/transmission.mjs';
import { appUrl, flushLog, log, logBuffer, logError, logWarn, randomId, trimUrl, UserError } from './src/util.mjs';

const VERSION = JSON.parse(fss.readFileSync(new URL('./package.json', import.meta.url))).version;
const PORT = Number(process.env.PORT || 5058);
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

async function annotate(books, { remote = false } = {}) {
  const st = await statusResolver();
  return Promise.all(books.map(async (b) => {
    const status = st(b) || { ebook: null, audiobook: null };
    if (remote && chaptarrEnabled()) {
      const avail = await chaptarrAvailability(b);
      if (avail.ebook) status.ebook = { state: 'available' };
      if (avail.audiobook) status.audiobook = { state: 'available' };
      if (avail.ebook || avail.audiobook) status.state = 'available';
    }
    return {
      ...b,
      status: status.state || status.ebook || status.audiobook ? status : null,
      library: { ebook: status?.ebook || null, audiobook: status?.audiobook || null },
    };
  }));
}

const mask = (s) => {
  const out = structuredClone(s);
  delete out.kavita;
  out.hardcover = out.hardcover || { enabled: false, apiToken: '' };
  out.hardcover.hasApiToken = !!out.hardcover.apiToken; out.hardcover.apiToken = '';
  out.reddit = out.reddit || { enabled: false, clientId: '', clientSecret: '', username: '', password: '', userAgent: '' };
  out.reddit.hasClientSecret = !!out.reddit.clientSecret; out.reddit.clientSecret = '';
  out.reddit.hasPassword = !!out.reddit.password; out.reddit.password = '';
  out.chaptarr = out.chaptarr || { enabled: false, url: '', apiKey: '' };
  out.chaptarr.hasApiKey = !!out.chaptarr.apiKey; out.chaptarr.apiKey = '';
  out.sab.hasApiKey = !!out.sab.apiKey; out.sab.apiKey = '';
  out.prowlarr.hasApiKey = !!out.prowlarr.apiKey; out.prowlarr.apiKey = '';
  for (const sec of [out.qbit, out.nzbget, out.transmission]) { sec.hasPassword = !!sec.password; sec.password = ''; }
  out.notifications.discord.hasWebhook = !!out.notifications.discord.webhook; out.notifications.discord.webhook = '';
  out.notifications.ntfy.hasToken = !!out.notifications.ntfy.token; out.notifications.ntfy.token = '';
  out.indexers = (out.indexers || []).map((i) => ({ ...i, hasApiKey: !!i.apiKey, apiKey: '' }));
  out.libraryDir = LIBRARY_DIR;
  out.audiobookDir = AUDIOBOOK_DIR;
  return out;
};
const keepKey = (incoming, stored) => (incoming === undefined || incoming === '' ? stored : incoming || '');
const bool = (v) => v === true;
const str = (v, old) => (v !== undefined ? String(v).trim() : old);

function applySettings(body) {
  const s = state.settings;
  const lib = body.library;
  const template = lib?.folderTemplate !== undefined ? String(lib.folderTemplate).trim() : undefined;
  if (template !== undefined) parseFolderTemplate(template);
  if (body.general) {
    const g = body.general;
    if (g.contentLanguage !== undefined) s.general.contentLanguage = String(g.contentLanguage || 'english').toLowerCase();
    if (g.discoverGenres !== undefined) {
      const list = Array.isArray(g.discoverGenres) ? g.discoverGenres : String(g.discoverGenres || '').split(/[;,]/);
      s.general.discoverGenres = list.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 12);
    }
    if (g.rowItems !== undefined) s.general.rowItems = Math.min(48, Math.max(8, Number(g.rowItems) || 36));
    if (g.defaultPermissions) {
      s.general.defaultPermissions = {
        request: bool(g.defaultPermissions.request), autoApprove: bool(g.defaultPermissions.autoApprove),
        manageRequests: bool(g.defaultPermissions.manageRequests),
      };
    }
    if (g.appUrl !== undefined) s.general.appUrl = appUrl(g.appUrl);
    if (g.requireAuthor !== undefined) s.general.requireAuthor = bool(g.requireAuthor);
    if (g.retryHours !== undefined) s.general.retryHours = Math.min(720, Math.max(0, Math.round(Number(g.retryHours)) || 0));
    if (g.stallHours !== undefined) s.general.stallHours = Math.min(168, Math.max(1, Number(g.stallHours) || 6));
    if (Array.isArray(g.preferredFormats)) s.general.preferredFormats = g.preferredFormats.map((x) => String(x).toLowerCase()).filter(Boolean);
    if (Array.isArray(g.preferredAudioFormats)) s.general.preferredAudioFormats = g.preferredAudioFormats.map((x) => String(x).toLowerCase()).filter(Boolean);
  }
  if (lib) s.library = { ...s.library, folderTemplate: template !== undefined ? template : s.library.folderTemplate };
  if (body.hardcover) {
    const h = body.hardcover;
    s.hardcover = {
      enabled: h.enabled !== undefined ? bool(h.enabled) : s.hardcover?.enabled,
      apiToken: keepKey(h.apiToken, s.hardcover?.apiToken || ''),
    };
    if (s.hardcover.apiToken && h.enabled === undefined) s.hardcover.enabled = true;
  }
  if (body.reddit) {
    const r = body.reddit;
    s.reddit = {
      enabled: r.enabled !== undefined ? bool(r.enabled) : s.reddit?.enabled,
      clientId: str(r.clientId, s.reddit?.clientId || ''),
      clientSecret: keepKey(r.clientSecret, s.reddit?.clientSecret || ''),
      username: str(r.username, s.reddit?.username || ''),
      password: keepKey(r.password, s.reddit?.password || ''),
      userAgent: str(r.userAgent, s.reddit?.userAgent || ''),
    };
    if (s.reddit.clientId && s.reddit.clientSecret && r.enabled === undefined) s.reddit.enabled = true;
    resetRedditBot();
  }
  if (body.chaptarr) {
    const c = body.chaptarr;
    s.chaptarr = {
      enabled: c.enabled !== undefined ? bool(c.enabled) : s.chaptarr?.enabled,
      url: c.url !== undefined ? trimUrl(c.url) : s.chaptarr?.url,
      apiKey: keepKey(c.apiKey, s.chaptarr?.apiKey || ''),
      ebookRoot: str(c.ebookRoot, s.chaptarr?.ebookRoot || ''),
      audiobookRoot: str(c.audiobookRoot, s.chaptarr?.audiobookRoot || ''),
      ebookQualityProfileId: c.ebookQualityProfileId !== undefined ? Number(c.ebookQualityProfileId) || 0 : (s.chaptarr?.ebookQualityProfileId || 0),
      audiobookQualityProfileId: c.audiobookQualityProfileId !== undefined ? Number(c.audiobookQualityProfileId) || 0 : (s.chaptarr?.audiobookQualityProfileId || 0),
      ebookMetadataProfileId: c.ebookMetadataProfileId !== undefined ? Number(c.ebookMetadataProfileId) || 0 : (s.chaptarr?.ebookMetadataProfileId || 0),
      audiobookMetadataProfileId: c.audiobookMetadataProfileId !== undefined ? Number(c.audiobookMetadataProfileId) || 0 : (s.chaptarr?.audiobookMetadataProfileId || 0),
    };
    if (s.chaptarr.apiKey && c.enabled === undefined) s.chaptarr.enabled = true;
  }
  if (body.sab) {
    const b = body.sab;
    s.sab = {
      enabled: b.enabled !== undefined ? bool(b.enabled) : s.sab.enabled,
      url: b.url !== undefined ? trimUrl(b.url) : s.sab.url,
      apiKey: keepKey(b.apiKey, s.sab.apiKey),
      category: b.category !== undefined ? String(b.category).trim() || 'leafarr' : s.sab.category,
      pathFrom: str(b.pathFrom, s.sab.pathFrom), pathTo: str(b.pathTo, s.sab.pathTo),
    };
  }
  if (body.nzbget) {
    const b = body.nzbget;
    s.nzbget = {
      enabled: b.enabled !== undefined ? bool(b.enabled) : s.nzbget.enabled,
      url: b.url !== undefined ? trimUrl(b.url) : s.nzbget.url,
      username: str(b.username, s.nzbget.username),
      password: keepKey(b.password, s.nzbget.password),
      category: str(b.category, s.nzbget.category),
      pathFrom: str(b.pathFrom, s.nzbget.pathFrom), pathTo: str(b.pathTo, s.nzbget.pathTo),
    };
  }
  if (body.qbit) {
    const b = body.qbit;
    s.qbit = {
      enabled: b.enabled !== undefined ? bool(b.enabled) : s.qbit.enabled,
      url: b.url !== undefined ? trimUrl(b.url) : s.qbit.url,
      username: str(b.username, s.qbit.username),
      password: keepKey(b.password, s.qbit.password),
      category: str(b.category, s.qbit.category),
      pathFrom: str(b.pathFrom, s.qbit.pathFrom), pathTo: str(b.pathTo, s.qbit.pathTo),
    };
  }
  if (body.transmission) {
    const b = body.transmission;
    s.transmission = {
      enabled: b.enabled !== undefined ? bool(b.enabled) : s.transmission.enabled,
      url: b.url !== undefined ? trimUrl(b.url) : s.transmission.url,
      username: str(b.username, s.transmission.username),
      password: keepKey(b.password, s.transmission.password),
      label: str(b.label, s.transmission.label),
      downloadDir: str(b.downloadDir, s.transmission.downloadDir),
      pathFrom: str(b.pathFrom, s.transmission.pathFrom), pathTo: str(b.pathTo, s.transmission.pathTo),
    };
  }
  if (body.prowlarr) {
    const b = body.prowlarr;
    s.prowlarr = {
      enabled: b.enabled !== undefined ? bool(b.enabled) : s.prowlarr.enabled,
      url: b.url !== undefined ? trimUrl(b.url) : s.prowlarr.url,
      apiKey: keepKey(b.apiKey, s.prowlarr.apiKey),
      categories: b.categories !== undefined ? String(b.categories).replace(/[^0-9,]/g, '') || '7020' : s.prowlarr.categories,
      audioCategories: b.audioCategories !== undefined ? String(b.audioCategories).replace(/[^0-9,]/g, '') || '3030,3000' : (s.prowlarr.audioCategories || '3030,3000'),
    };
  }
  if (Array.isArray(body.indexers)) {
    const old = new Map((s.indexers || []).map((i) => [i.id, i]));
    s.indexers = body.indexers.map((i) => ({
      id: old.has(i.id) ? i.id : randomId(4),
      name: String(i.name || 'Indexer').trim().slice(0, 60),
      url: trimUrl(i.url),
      apiKey: keepKey(i.apiKey, old.get(i.id)?.apiKey || ''),
      categories: String(i.categories || '7020').replace(/[^0-9,]/g, ''),
      audioCategories: String(i.audioCategories || old.get(i.id)?.audioCategories || '3030,3000').replace(/[^0-9,]/g, ''),
      enabled: i.enabled !== false,
    }));
  }
  if (body.notifications) {
    const n = body.notifications;
    const events = (v, old) => (Array.isArray(v) ? v.filter((e) => EVENTS.includes(e)) : old);
    if (n.discord) {
      const o = s.notifications.discord;
      s.notifications.discord = {
        enabled: n.discord.enabled !== undefined ? bool(n.discord.enabled) : o.enabled,
        webhook: keepKey(n.discord.webhook, o.webhook),
        events: events(n.discord.events, o.events),
      };
    }
    if (n.ntfy) {
      const o = s.notifications.ntfy;
      s.notifications.ntfy = {
        enabled: n.ntfy.enabled !== undefined ? bool(n.ntfy.enabled) : o.enabled,
        server: n.ntfy.server !== undefined ? trimUrl(n.ntfy.server) || 'https://ntfy.sh' : o.server,
        topic: str(n.ntfy.topic, o.topic),
        token: keepKey(n.ntfy.token, o.token),
        events: events(n.ntfy.events, o.events),
      };
    }
  }
  delete s.kavita;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
};
function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function readBody(req, max = 200e3) {
  const parts = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new UserError('too_large', {}, 413);
    parts.push(c);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'); } catch { throw new UserError('invalid_json'); }
}

const routes = [];
const route = (method, pattern, opts, handler) => routes.push({ method, pattern, opts, handler });
const PUBLIC_ROUTE = { auth: false };
const USER = { auth: true };
const MANAGER = { auth: true, perm: 'manageRequests' };
const ADMIN = { auth: true, admin: true };

route('GET', '/api/health', PUBLIC_ROUTE, () => ({ ok: true, version: VERSION }));
route('GET', '/api/status', PUBLIC_ROUTE, ({ user }) => ({
  version: VERSION,
  setupRequired: setupRequired(),
  catalog: catalogName(),
  user: publicUser(user),
  library: user ? libraryStatus() : null,
}));
route('POST', '/api/setup', PUBLIC_ROUTE, async ({ req, res, body }) => {
  const user = await setupOwner(body);
  await login(req, res, { username: body.username, password: body.password, remember: true });
  return { user: publicUser(user) };
});
route('POST', '/api/auth/login', PUBLIC_ROUTE, async ({ req, res, body }) => ({ user: publicUser(await login(req, res, body)) }));
route('POST', '/api/auth/register', PUBLIC_ROUTE, async ({ req, res, body }) => {
  if (setupRequired()) throw new UserError('setup_required', {}, 403);
  const user = await createLocalUser({ username: body.username, password: body.password, role: 'user' });
  await login(req, res, { username: body.username, password: body.password, remember: true });
  return { user: publicUser(user) };
});
route('POST', '/api/auth/logout', PUBLIC_ROUTE, async ({ req, res }) => { await logout(req, res); return { ok: true }; });

route('GET', '/api/logs', ADMIN, ({ url }) => {
  const level = url.searchParams.get('level') || '';
  const q = (url.searchParams.get('q') || '').toLowerCase();
  const all = logBuffer.filter((e) => (level === 'problems' ? e.level !== 'info' : true) && (!q || e.text.toLowerCase().includes(q)));
  const limit = Math.min(1000, Math.max(50, Number(url.searchParams.get('limit')) || 300));
  return { total: logBuffer.length, matching: all.length, entries: all.slice(-limit).reverse() };
});

route('GET', '/api/genres', USER, () => GENRES);
route('GET', '/api/config', USER, () => ({
  genres: state.settings.general.discoverGenres || [],
  language: state.settings.general.contentLanguage,
  catalog: catalogName(),
  chaptarr: chaptarrEnabled(),
  rowItems: shownRowItems(),
  discoverFilters: {
    hideRead: catalogName() === 'Hardcover',
    genres: GENRES,
  },
}));
const hideOwned = (url) => url.searchParams.get('hideOwned') === '1';
const discoverFilters = (url) => parseDiscoverFilters(url.searchParams);
const annotateRow = async (row) => (row.items ? { ...row, items: await annotate(row.items) } : row);
route('GET', '/api/discover', USER, async ({ url }) => Promise.all((await discoverAll({ hideOwned: hideOwned(url), filters: discoverFilters(url) })).map(annotateRow)));
route('GET', '/api/discover/rows', USER, async ({ url }) => Promise.all((await discoverRowList({ hideOwned: hideOwned(url), filters: discoverFilters(url) })).map(annotateRow)));
route('GET', '/api/discover/row', USER, async ({ url }) => annotateRow(await discoverOne(url.searchParams.get('id') || '', { hideOwned: hideOwned(url), filters: discoverFilters(url) })));
route('GET', '/api/lists', USER, async () => {
  if (catalogName() !== 'Hardcover') return [];
  const rows = [await discoverOne('want-to-read'), await discoverOne('currently-reading')];
  return Promise.all(rows.filter((r) => r.items.length).map(annotateRow));
});
route('GET', '/api/search', USER, async ({ url }) => {
  const q = (url.searchParams.get('q') || '').trim();
  const genre = (url.searchParams.get('genre') || '').trim();
  if (!q && !genre) return [];
  const items = genre && !q ? await subjectBooks(genre, { limit: 40 }) : await searchCatalog(q, { limit: 40 });
  return annotate(items);
});
route('GET', '/api/authors', USER, async ({ url }) => {
  const q = (url.searchParams.get('q') || '').trim();
  if (!q) return [];
  return searchAuthors(q, { limit: 16 });
});
route('GET', /^\/api\/author\/(OL\d+A|HC\d+)$/, USER, async ({ m, user }) => {
  const author = await getAuthor(m[1]);
  const books = await annotate(await authorBooks(m[1], { limit: 200 }));
  const watch = state.watches.find((w) => w.authorId === m[1] && !w.seriesId && (w.requestedBy === user.id || user.role === 'admin'));
  return { ...author, books, booksCount: books.length, watch: watch ? publicWatch(watch) : null };
});
route('GET', '/api/series', USER, async ({ url }) => {
  const q = (url.searchParams.get('q') || '').trim();
  if (!q) return [];
  return searchSeries(q, { limit: 16 });
});
route('GET', /^\/api\/series\/(HC\d+)$/, USER, async ({ m, user }) => {
  const series = await getSeries(m[1]);
  const watch = state.watches.find((w) => w.seriesId === m[1] && (w.requestedBy === user.id || user.role === 'admin'));
  return { ...series, books: await annotate(await seriesBooks(m[1], { limit: 80 })), watch: watch ? publicWatch(watch) : null };
});
route('GET', '/api/watches', USER, ({ user }) => {
  const all = user.role === 'admin';
  return state.watches.filter((w) => all || w.requestedBy === user.id).map(publicWatch);
});
route('POST', '/api/watches', USER, async ({ user, body }) => {
  if (body.seriesId) {
    if (!validSeriesId(body.seriesId)) throw new UserError('invalid_series');
    return watchSeries(user, await getSeries(body.seriesId), body.mediaType);
  }
  if (!validAuthorId(body.authorId)) throw new UserError('invalid_author');
  return watchAuthor(user, await getAuthor(body.authorId), body.mediaType);
});
route('DELETE', /^\/api\/watches\/([a-z0-9]+)$/, USER, async ({ m, user }) => unwatchAuthor(user, m[1]));
route('GET', /^\/api\/book\/(OL\d+W|HC\d+)$/, USER, async ({ m, user, url }) => {
  const media = mediaOf(url.searchParams.get('media'));
  const book = applyEdition(await bookFor(m[1]), url.searchParams.get('edition') || '');
  const requested = state.requests.filter((x) => x.bookId === m[1]);
  const current = requested.find((x) => mediaOf(x.mediaType || x.book?.mediaType) === media);
  const shown = !url.searchParams.get('edition') && current?.book ? { ...book, ...current.book, editions: book.editions } : book;
  const [annotated] = await annotate([shown], { remote: true });
  const pack = (r) => {
    if (!r) return null;
    const visible = can(user, 'manageRequests') || r.requestedBy === user.id;
    return visible ? publicRequest(r) : { status: r.status, mediaType: mediaOf(r.mediaType || r.book?.mediaType) };
  };
  const requests = {
    ebook: pack(requested.find((x) => mediaOf(x.mediaType || x.book?.mediaType) === 'ebook')),
    audiobook: pack(requested.find((x) => mediaOf(x.mediaType || x.book?.mediaType) === 'audiobook')),
  };
  return { ...annotated, mediaType: media, request: requests[media], requests };
});
route('GET', /^\/api\/book\/(OL\d+W|HC\d+)\/releases$/, MANAGER, async ({ m, url }) => {
  const book = { ...(await bookFor(m[1])), mediaType: mediaOf(url.searchParams.get('media')) };
  const rel = await findReleases(book, String(url.searchParams.get('q') || '').trim());
  return rel.map(({ link, ...r }) => r);
});
route('POST', /^\/api\/book\/(OL\d+W|HC\d+)\/download$/, MANAGER, async ({ m, user, body }) => {
  if (!body.guid) throw new UserError('invalid_request');
  return publicRequest(await requestWithRelease(user, m[1], body.guid, body.q, body.mediaType));
});

route('GET', '/api/requests', USER, ({ user, url }) => {
  const all = can(user, 'manageRequests') && url.searchParams.get('scope') !== 'mine';
  return state.requests.filter((r) => all || r.requestedBy === user.id).map(publicRequest).reverse();
});
route('POST', '/api/requests', USER, async ({ user, body }) => {
  if (!validBookId(body.bookId)) throw new UserError('invalid_book');
  return publicRequest(await createRequest(user, body.bookId, body.editionId, body.mediaType));
});
route('POST', '/api/requests/author', USER, async ({ user, body }) => {
  if (!validAuthorId(body.authorId)) throw new UserError('invalid_author');
  return requestAuthorBooks(user, body.authorId, body.mediaType);
});
route('POST', '/api/requests/series', USER, async ({ user, body }) => {
  if (!validSeriesId(body.seriesId)) throw new UserError('invalid_series');
  return requestSeriesBooks(user, body.seriesId, body.mediaType);
});
route('POST', '/api/requests/manual/search', USER, ({ user, body }) => searchManual(user, body));
route('POST', '/api/requests/manual', USER, async ({ user, body }) => publicRequest(await createManualRequest(user, body)));
route('POST', /^\/api\/requests\/([a-z0-9]+)\/approve$/, MANAGER, async ({ m, user, body }) => publicRequest(await approveRequest(user, m[1], body.guid)));
route('POST', /^\/api\/requests\/([a-z0-9]+)\/decline$/, MANAGER, async ({ m, user }) => publicRequest(await declineRequest(user, m[1])));
route('POST', /^\/api\/requests\/([a-z0-9]+)\/retry$/, MANAGER, async ({ m, user }) => publicRequest(await approveRequest(user, m[1])));
route('DELETE', /^\/api\/requests\/([a-z0-9]+)$/, USER, async ({ m, user }) => {
  const r = state.requests.find((x) => x.id === m[1]);
  if (!r) throw new UserError('not_found', {}, 404);
  const own = r.requestedBy === user.id && !ACTIVE.includes(r.status);
  if (!own && !can(user, 'manageRequests')) throw new UserError('forbidden', {}, 403);
  state.requests = state.requests.filter((x) => x.id !== m[1]);
  await save.requests();
  return { ok: true };
});

route('GET', '/api/library', USER, async ({ url }) => ({ ...(url.searchParams.get('owned') === '1' ? libraryStatus() : await libraryCounts()), owned: ownedLibrary() }));
route('GET', '/api/library/scan', USER, async ({ url }) => scanLibrary({ matchCatalog: url.searchParams.get('match') !== '0' }));
route('POST', '/api/library/scan', USER, () => startScan());
route('GET', '/api/library/scan/progress', USER, () => scanProgress());
route('DELETE', '/api/library/scan', USER, () => cancelScan());
route('POST', '/api/library/add', { ...USER, maxBody: 5e6 }, async ({ user, body }) => addOwned(user, body));
route('POST', '/api/library/wizard', USER, async ({ user, body }) => {
  if (body?.finish === false) throw new UserError('invalid_request');
  return finishWizard(user);
});

route('GET', '/api/users', ADMIN, () => state.users.map((u) => publicUser(u, true)));
route('POST', '/api/users', ADMIN, async ({ body }) => publicUser(await createLocalUser(body), true));
route('PUT', /^\/api\/users\/([a-z0-9]+)$/, ADMIN, async ({ m, user, body }) => {
  const u = state.users.find((x) => x.id === m[1]);
  if (!u) throw new UserError('not_found', {}, 404);
  if (u.owner && (body.role === 'user' || body.disabled)) throw new UserError('owner_protected', {}, 403);
  if (u.id === user.id && body.role === 'user') throw new UserError('self_protected', {}, 403);
  if (body.role === 'admin' || body.role === 'user') u.role = body.role;
  if (body.permissions) u.permissions = { request: bool(body.permissions.request), autoApprove: bool(body.permissions.autoApprove), manageRequests: bool(body.permissions.manageRequests) };
  if (body.disabled !== undefined) { u.disabled = bool(body.disabled); if (u.disabled) await endSessionsOf(u.id); }
  await save.users();
  return publicUser(u, true);
});
route('DELETE', /^\/api\/users\/([a-z0-9]+)$/, ADMIN, async ({ m, user }) => {
  const u = state.users.find((x) => x.id === m[1]);
  if (!u) throw new UserError('not_found', {}, 404);
  if (u.owner || u.id === user.id) throw new UserError('owner_protected', {}, 403);
  state.users = state.users.filter((x) => x.id !== u.id);
  await endSessionsOf(u.id);
  await save.users();
  return { ok: true };
});

route('GET', '/api/settings', ADMIN, () => ({ ...mask(state.settings), genres: GENRES, events: EVENTS }));
route('PUT', '/api/settings', ADMIN, async ({ body }) => {
  applySettings(body);
  await save.settings();
  if (body.reddit) mentionIndex().catch(() => {});
  return { ...mask(state.settings), genres: GENRES, events: EVENTS };
});
route('POST', '/api/settings/folder-preview', ADMIN, ({ body }) => {
  let parsed;
  try { parsed = parseFolderTemplate(body?.folderTemplate); } catch (e) {
    if (!(e instanceof UserError)) throw e;
    return { examples: [], error: e.code };
  }
  return {
    examples: PREVIEW_BOOKS.flatMap((b) => [
      path.posix.join(LIBRARY_DIR.replace(/\\/g, '/'), ...folderParts(parsed, b)),
      path.posix.join(AUDIOBOOK_DIR.replace(/\\/g, '/'), ...folderParts(parsed, b)),
    ]),
  };
});
route('POST', '/api/settings/test/hardcover', ADMIN, async ({ body }) => testHardcover({
  enabled: true,
  apiToken: keepKey(body.apiToken, state.settings.hardcover?.apiToken || ''),
}));
route('POST', '/api/settings/test/reddit', ADMIN, async ({ body }) => testRedditBot(redditBotConfig({
  enabled: true,
  clientId: body.clientId ?? state.settings.reddit?.clientId,
  clientSecret: keepKey(body.clientSecret, state.settings.reddit?.clientSecret || ''),
  username: body.username ?? state.settings.reddit?.username,
  password: keepKey(body.password, state.settings.reddit?.password || ''),
  userAgent: body.userAgent ?? state.settings.reddit?.userAgent,
})));
route('POST', '/api/settings/test/chaptarr', ADMIN, async ({ body }) => testChaptarr({
  url: trimUrl(body.url ?? state.settings.chaptarr?.url),
  apiKey: keepKey(body.apiKey, state.settings.chaptarr?.apiKey || ''),
}));
route('POST', '/api/settings/test/sab', ADMIN, async ({ body }) => testSab({
  url: trimUrl(body.url ?? state.settings.sab.url), apiKey: keepKey(body.apiKey, state.settings.sab.apiKey), category: body.category ?? state.settings.sab.category,
}));
route('POST', '/api/settings/test/nzbget', ADMIN, async ({ body }) => testNzbget({
  url: trimUrl(body.url ?? state.settings.nzbget.url), username: body.username ?? state.settings.nzbget.username,
  password: keepKey(body.password, state.settings.nzbget.password), category: body.category ?? state.settings.nzbget.category,
}));
route('POST', '/api/settings/test/qbit', ADMIN, async ({ body }) => testQbit({
  url: trimUrl(body.url ?? state.settings.qbit.url), username: body.username ?? state.settings.qbit.username,
  password: keepKey(body.password, state.settings.qbit.password), category: body.category ?? state.settings.qbit.category,
}));
route('POST', '/api/settings/test/transmission', ADMIN, async ({ body }) => testTransmission({
  url: trimUrl(body.url ?? state.settings.transmission.url), username: body.username ?? state.settings.transmission.username,
  password: keepKey(body.password, state.settings.transmission.password),
}));
route('POST', '/api/settings/test/prowlarr', ADMIN, async ({ body }) => testProwlarr({
  url: trimUrl(body.url ?? state.settings.prowlarr.url), apiKey: keepKey(body.apiKey, state.settings.prowlarr.apiKey),
}));
route('POST', /^\/api\/settings\/test\/notify\/(discord|ntfy)$/, ADMIN, async ({ m, body }) => {
  const stored = state.settings.notifications[m[1]];
  return testNotify(m[1], m[1] === 'discord'
    ? { webhook: keepKey(body.webhook, stored.webhook) }
    : { server: body.server || stored.server, topic: body.topic ?? stored.topic, token: keepKey(body.token, stored.token) });
});
route('POST', '/api/settings/test/indexer', ADMIN, async ({ body }) => {
  const stored = (state.settings.indexers || []).find((i) => i.id === body.id);
  return testIndexer({ name: body.name || 'Indexer', url: body.url, apiKey: keepKey(body.apiKey, stored?.apiKey || ''), categories: body.categories, audioCategories: body.audioCategories });
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p.startsWith('/api/')) {
      const mutating = req.method !== 'GET' && req.method !== 'HEAD';
      if (mutating && !String(req.headers['content-type'] || '').startsWith('application/json')) throw new UserError('invalid_request', {}, 415);
      const user = sessionUser(req, res);
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = typeof r.pattern === 'string' ? (r.pattern === p ? [p] : null) : p.match(r.pattern);
        if (!m) continue;
        if (r.opts.auth && !user) throw new UserError('unauthorized', {}, 401);
        if (r.opts.admin && user.role !== 'admin') throw new UserError('forbidden', {}, 403);
        if (r.opts.perm && !can(user, r.opts.perm)) throw new UserError('forbidden', {}, 403);
        const body = mutating ? await readBody(req, r.opts.maxBody) : {};
        const out = await r.handler({ req, res, url, m, user, body });
        if (res.headersSent) return;
        return send(res, 200, out);
      }
      throw new UserError('not_found', {}, 404);
    }
    let file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
    if (!file.startsWith(PUBLIC) || !fss.existsSync(file) || fss.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
    const ext = path.extname(file);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });
    fss.createReadStream(file).pipe(res);
  } catch (e) {
    if (e instanceof UserError) {
      if (!['unauthorized', 'not_found', 'already_requested'].includes(e.code)) {
        logWarn(`${req.method} ${p} → ${e.code}`, Object.keys(e.params || {}).length ? JSON.stringify(e.params) : '');
      }
      return send(res, e.status, { error: e.code, params: e.params });
    }
    if (e.code === 'invalid_book') return send(res, 400, { error: 'invalid_book' });
    if (e.code === 'invalid_author') return send(res, 400, { error: 'invalid_author' });
    if (e.code === 'invalid_series') return send(res, 400, { error: 'invalid_series' });
    logError('Error', req.method, p, e.message);
    send(res, 502, { error: 'upstream', params: { message: e.message } });
  }
});

try {
  await loadState();
} catch (e) {
  logError(e.message);
  await flushLog();
  process.exit(1);
}
try { parseFolderTemplate(state.settings.library?.folderTemplate); } catch (e) {
  logWarn(`Library folder template "${state.settings.library?.folderTemplate}" is not valid (${e.code}); imports use {author}/{title}`);
}
await startLibraryIndex();
discoverRowList().catch(() => {});
mentionIndex().catch(() => {});
communityIndex().catch(() => {});
server.listen(PORT, () => {
  log(`Leafarr ${VERSION} listening on port ${server.address().port}`);
  if (setupRequired()) log('Setup required: open the web interface and create the owner account');
});
let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`${signal} received, shutting down`);
  setTimeout(() => process.exit(0), 8000).unref();
  server.close();
  server.closeIdleConnections?.();
  await cancelScan();
  await Promise.allSettled(Object.values(save).map((write) => write()));
  await flushDiskCaches();
  await flushLog();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
setInterval(poll, 15000);
poll();
setInterval(() => pollWatches().catch((e) => logWarn('Author watches:', e.message)), 30 * 60e3);
