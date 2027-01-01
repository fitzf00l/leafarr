// Persistent state as JSON files in DATA_DIR
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { appUrl, initLog, log, logWarn, randomId, trimUrl, UserError } from './util.mjs';

const env = process.env;
export const DATA_DIR = env.DATA_DIR || path.join(process.cwd(), 'data');
export const LIBRARY_DIR = env.LIBRARY_DIR || path.join(process.cwd(), 'library');
export const AUDIOBOOK_DIR = env.AUDIOBOOK_DIR
  || (env.LIBRARY_DIR ? path.join(path.dirname(env.LIBRARY_DIR), 'Audiobooks') : path.join(process.cwd(), 'audiobooks'));

export const mediaOf = (v) => (String(v || '').toLowerCase() === 'audiobook' ? 'audiobook' : 'ebook');
export const libraryRoot = (mediaType) => (mediaOf(mediaType) === 'audiobook' ? AUDIOBOOK_DIR : LIBRARY_DIR);

async function readJson(name, fallback, { disposable = false } = {}) {
  const f = path.join(DATA_DIR, name);
  let text;
  try { text = await fs.readFile(f, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new Error(`${f} cannot be read (${e.message}). Check its owner and permissions, then restart.`);
  }
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) {
    const copy = `${f}.corrupt-${crypto.createHash('sha256').update(text).digest('hex').slice(0, 8)}`;
    await fs.copyFile(f, copy);
    const why = text.trim() ? e.message : 'the file is empty';
    if (disposable) { logWarn(`${name} is not valid JSON (${why}) – starting without it, a copy is in ${copy}`); return fallback; }
    throw new Error(`${f} is not valid JSON (${why}). Leafarr stops instead of overwriting it. A copy is in ${copy}.`);
  }
}

function writer(name, get) {
  let chain = Promise.resolve();
  return () => {
    const done = chain.then(async () => {
      const f = path.join(DATA_DIR, name);
      await fs.rm(f + '.tmp', { force: true });
      const fh = await fs.open(f + '.tmp', 'w', 0o600);
      try {
        await fh.writeFile(JSON.stringify(get(), null, 2));
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fs.rename(f + '.tmp', f);
    });
    chain = done.catch((e) => log(`Saving ${name} failed:`, e.message));
    const result = done.catch((e) => { throw new UserError('save_failed', { file: name, error: e.code || e.message }, 507); });
    result.catch(() => {});
    return result;
  };
}

export const DEFAULT_PERMISSIONS = { request: true, autoApprove: false, manageRequests: false };

function settingsFromEnv() {
  return {
    general: {
      contentLanguage: (env.CONTENT_LANGUAGE || 'english').toLowerCase(),
      discoverGenres: String(env.DISCOVER_GENRES || 'fantasy,science_fiction,mystery_and_detective_stories,romance,history,biography').split(/[;,]/).map((x) => x.trim()).filter(Boolean),
      hiddenGenres: [],
      rowItems: 36,
      defaultPermissions: { ...DEFAULT_PERMISSIONS },
      tagRequester: true,
      appUrl: appUrl(env.APP_URL),
      stallHours: 6,
      retryHours: env.RETRY_HOURS !== undefined && env.RETRY_HOURS !== '' ? Number(env.RETRY_HOURS) : 12,
      requireAuthor: false,
      preferredFormats: ['epub', 'azw3', 'mobi', 'pdf'],
      preferredAudioFormats: ['m4b', 'm4a', 'mp3', 'flac'],
    },
    notifications: {
      discord: { enabled: false, webhook: '', events: ['pending', 'available', 'failed', 'stalled'] },
      ntfy: { enabled: false, server: 'https://ntfy.sh', topic: '', token: '', events: ['pending', 'available', 'failed', 'stalled'] },
    },
    library: {
      folderTemplate: env.FOLDER_TEMPLATE || '{author}/{title}',
    },
    hardcover: {
      enabled: env.HARDCOVER_ENABLED !== 'false' && !!env.HARDCOVER_API_TOKEN,
      apiToken: env.HARDCOVER_API_TOKEN || '',
    },
    reddit: {
      enabled: env.REDDIT_ENABLED !== 'false' && !!(env.REDDIT_CLIENT_ID && env.REDDIT_CLIENT_SECRET),
      clientId: env.REDDIT_CLIENT_ID || '',
      clientSecret: env.REDDIT_CLIENT_SECRET || '',
      username: env.REDDIT_USERNAME || '',
      password: env.REDDIT_PASSWORD || '',
      userAgent: env.REDDIT_USER_AGENT || '',
    },
    chaptarr: {
      enabled: !!env.CHAPTARR_URL,
      url: trimUrl(env.CHAPTARR_URL),
      apiKey: env.CHAPTARR_API_KEY || '',
      ebookRoot: env.CHAPTARR_EBOOK_ROOT || '',
      audiobookRoot: env.CHAPTARR_AUDIOBOOK_ROOT || '',
      ebookQualityProfileId: Number(env.CHAPTARR_EBOOK_QUALITY_PROFILE) || 0,
      audiobookQualityProfileId: Number(env.CHAPTARR_AUDIOBOOK_QUALITY_PROFILE) || 0,
      ebookMetadataProfileId: Number(env.CHAPTARR_EBOOK_METADATA_PROFILE) || 0,
      audiobookMetadataProfileId: Number(env.CHAPTARR_AUDIOBOOK_METADATA_PROFILE) || 0,
    },
    sab: {
      enabled: !!env.SAB_URL,
      url: trimUrl(env.SAB_URL),
      apiKey: env.SAB_API_KEY || '',
      category: env.SAB_CATEGORY || 'leafarr',
      pathFrom: '', pathTo: '',
    },
    nzbget: {
      enabled: !!env.NZBGET_URL,
      url: trimUrl(env.NZBGET_URL),
      username: env.NZBGET_USERNAME || '',
      password: env.NZBGET_PASSWORD || '',
      category: env.NZBGET_CATEGORY || 'leafarr',
      pathFrom: '', pathTo: '',
    },
    qbit: {
      enabled: !!env.QBIT_URL,
      url: trimUrl(env.QBIT_URL),
      username: env.QBIT_USERNAME || '',
      password: env.QBIT_PASSWORD || '',
      category: env.QBIT_CATEGORY || 'leafarr',
      pathFrom: '', pathTo: '',
    },
    transmission: {
      enabled: !!env.TRANSMISSION_URL,
      url: trimUrl(env.TRANSMISSION_URL),
      username: env.TRANSMISSION_USERNAME || '',
      password: env.TRANSMISSION_PASSWORD || '',
      label: env.TRANSMISSION_LABEL ?? 'leafarr',
      downloadDir: env.TRANSMISSION_DOWNLOAD_DIR || '',
      pathFrom: '', pathTo: '',
    },
    prowlarr: {
      enabled: !!env.PROWLARR_URL,
      url: trimUrl(env.PROWLARR_URL),
      apiKey: env.PROWLARR_API_KEY || '',
      categories: env.PROWLARR_CATEGORIES || '7020',
      audioCategories: env.PROWLARR_AUDIO_CATEGORIES || '3030,3000',
    },
    indexers: env.NEWZNAB_URL ? [{
      id: randomId(4), name: 'Indexer', url: trimUrl(env.NEWZNAB_URL), apiKey: env.NEWZNAB_API_KEY || '',
      categories: env.NEWZNAB_CATEGORIES || '7020',
      audioCategories: env.NEWZNAB_AUDIO_CATEGORIES || '3030,3000',
      enabled: true,
    }] : [],
  };
}

export const state = { settings: null, users: [], sessions: {}, requests: [], watches: [], library: null };
export const save = {
  settings: writer('settings.json', () => state.settings),
  users: writer('users.json', () => state.users),
  sessions: writer('sessions.json', () => state.sessions),
  requests: writer('requests.json', () => state.requests),
  watches: writer('watches.json', () => state.watches),
  library: writer('library.json', () => state.library),
};

export async function loadState() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(LIBRARY_DIR, { recursive: true });
  await fs.mkdir(AUDIOBOOK_DIR, { recursive: true });
  await initLog(DATA_DIR).catch((e) => logWarn('Log file not available:', e.message));
  const seed = settingsFromEnv();
  const stored = await readJson('settings.json', null);
  state.settings = stored
    ? {
      ...seed, ...stored,
      general: {
        ...seed.general, ...stored.general,
        preferredFormats: stored.general?.preferredFormats || seed.general.preferredFormats,
        preferredAudioFormats: stored.general?.preferredAudioFormats || seed.general.preferredAudioFormats,
      },
      hardcover: { ...seed.hardcover, ...stored.hardcover },
      reddit: { ...seed.reddit, ...stored.reddit },
      chaptarr: { ...seed.chaptarr, ...stored.chaptarr },
      library: { ...seed.library, ...stored.library },
      sab: { ...seed.sab, ...stored.sab },
      nzbget: { ...seed.nzbget, ...stored.nzbget },
      qbit: { ...seed.qbit, ...stored.qbit },
      transmission: { ...seed.transmission, ...stored.transmission },
      prowlarr: { ...seed.prowlarr, ...stored.prowlarr },
      notifications: {
        discord: { ...seed.notifications.discord, ...stored.notifications?.discord },
        ntfy: { ...seed.notifications.ntfy, ...stored.notifications?.ntfy },
      },
    }
    : seed;
  if (state.settings.kavita) delete state.settings.kavita;
  if (!state.settings.chaptarr) state.settings.chaptarr = { ...seed.chaptarr };
  if (!state.settings.reddit) state.settings.reddit = { ...seed.reddit };
  if (!state.settings.prowlarr.audioCategories) state.settings.prowlarr.audioCategories = seed.prowlarr.audioCategories;
  state.settings.indexers = (state.settings.indexers || []).map((ix) => ({
    ...ix, audioCategories: ix.audioCategories || '3030,3000',
  }));
  if (!stored) { await save.settings(); log('Created settings.json from environment variables'); }
  state.users = await readJson('users.json', []);
  state.sessions = await readJson('sessions.json', {}, { disposable: true });
  state.requests = await readJson('requests.json', []);
  state.watches = await readJson('watches.json', []);
  state.library = await readJson('library.json', {
    wizard: { completed: false, completedAt: null, completedBy: null },
    authors: [],
    series: [],
  });
  if (!state.library.wizard) state.library.wizard = { completed: false, completedAt: null, completedBy: null };
  if (!Array.isArray(state.library.authors)) state.library.authors = [];
  if (!Array.isArray(state.library.series)) state.library.series = [];
}
