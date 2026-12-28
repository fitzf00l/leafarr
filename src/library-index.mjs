// One shared index of the files in the ebook and audiobook folders
import fs from 'node:fs/promises';
import path from 'node:path';
import { diskCache } from './disk-cache.mjs';
import { parseFolderTemplate } from './naming.mjs';
import { AUDIOBOOK_DIR, LIBRARY_DIR, state } from './store.mjs';
import { cleanTitle, firstAuthor, logWarn, norm } from './util.mjs';

export const EBOOK_EXT = new Set(['.epub', '.azw3', '.azw', '.mobi', '.pdf', '.fb2', '.kepub']);
export const AUDIO_EXT = new Set(['.m4b', '.mp3', '.m4a', '.flac', '.ogg', '.opus', '.aac']);
const MAX_AGE = 5 * 60e3;
const store = diskCache('library-index', { max: 1 });

let current = null;
let building = null;
let again = false;
let loaded = null;

const template = () => state.settings?.library?.folderTemplate || '{author}/{title}';
const storeKey = () => JSON.stringify([LIBRARY_DIR, AUDIOBOOK_DIR, template()]);

async function walk(root) {
  const out = [];
  let active = 0;
  const waiting = [];
  const slot = async (fn) => {
    if (active >= 16) await new Promise((ok) => waiting.push(ok));
    active += 1;
    try { return await fn(); } finally { active -= 1; waiting.shift()?.(); }
  };
  const visit = async (dir) => {
    let entries;
    try { entries = await slot(() => fs.readdir(dir, { withFileTypes: true })); } catch { return; }
    const files = [];
    const dirs = [];
    let sidecar = false;
    for (const e of entries) {
      if (e.isDirectory()) { dirs.push(visit(path.join(dir, e.name))); continue; }
      if (e.name === 'metadata.json') { sidecar = true; continue; }
      const ext = path.extname(e.name).toLowerCase();
      if (EBOOK_EXT.has(ext)) files.push({ path: path.join(dir, e.name), root, mediaType: 'ebook' });
      else if (AUDIO_EXT.has(ext)) files.push({ path: path.join(dir, e.name), root, mediaType: 'audiobook' });
    }
    await Promise.all(dirs);
    if (!files.length) return;
    let meta = null;
    if (sidecar) {
      try {
        const m = JSON.parse(await slot(() => fs.readFile(path.join(dir, 'metadata.json'), 'utf8')));
        const series = m?.series?.title || m?.series || '';
        meta = {
          author: (m?.authors || [])[0] || '',
          title: m?.title || '',
          series: typeof series === 'string' ? series : '',
          catalogId: m?.catalogId || m?.hardcoverId || m?.openLibraryId || '',
        };
      } catch { /* unreadable sidecar */ }
    }
    for (const f of files) out.push(meta ? { ...f, meta } : f);
  };
  await visit(root);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function templateTokens() {
  let folders;
  try { folders = parseFolderTemplate(template()); } catch { folders = ['{author}', '{title}']; }
  return folders.map((folder) => [...folder.matchAll(/\{(author|title|series|year|isbn)\}/g)].map((m) => m[1]));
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

function itemOf(file, tokens) {
  const parts = path.relative(file.root, file.path).split(path.sep).filter(Boolean);
  const folders = parts.slice(0, -1);
  const fileTitle = path.basename(file.path, path.extname(file.path));
  const found = { author: '', title: '', series: '' };
  tokens.forEach((names, i) => {
    const value = folders[i] || '';
    if (!value) return;
    for (const k of ['author', 'series', 'title']) if (names.includes(k) && !found[k]) found[k] = value;
  });
  if (!found.author && folders.length >= 1) found.author = folders[0];
  if (!found.title) found.title = folders.length >= 2 ? folders[folders.length - 1] : fileTitle;
  const meta = file.meta;
  const author = firstAuthor(meta?.author || found.author || '');
  const title = cleanTitle(meta?.title || found.title || fileTitle) || fileTitle;

  // Availability keeps matching on the top-level folder and the file name.
  const topAuthor = parts.length >= 2 ? parts[0] : '';
  const topTitle = parts.length >= 3 ? parts[1] : fileTitle;
  const matchKeys = [...new Set([...titleKeys(topTitle, topAuthor), ...titleKeys(fileTitle, topAuthor)])];
  return {
    path: file.path,
    mediaType: file.mediaType,
    author,
    title,
    seriesName: meta?.series || found.series || '',
    catalogId: meta?.catalogId || '',
    key: `${norm(author)}::${norm(cleanTitle(title) || title)}`,
    matchAuthor: norm(firstAuthor(topAuthor)),
    matchKeys: matchKeys.length ? matchKeys : [''],
  };
}

function closeTitle(a, b) {
  if (!a || !b || Math.min(a.length, b.length) < 8 || Math.abs(a.length - b.length) > 2) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  let row = new Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    row[0] = i;
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (row[j] < best) best = row[j];
    }
    if (best > 2) return false;
    [prev, row] = [row, prev];
  }
  return prev[b.length] <= 2;
}

const titleHit = (keys, key) => keys.some((k) => k === key || k.includes(key) || key.includes(k) || closeTitle(k, key));

function lookupFor(items) {
  const byAuthor = new Map();
  const seen = new Set();
  const all = [];
  for (const item of items) {
    const sig = `${item.matchAuthor}\0${item.matchKeys.join('\0')}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    all.push(item.matchKeys);
    if (!byAuthor.has(item.matchAuthor)) byAuthor.set(item.matchAuthor, []);
    byAuthor.get(item.matchAuthor).push(item.matchKeys);
  }
  const loose = byAuthor.get('') || [];
  const memo = new Map();
  return (book) => {
    const names = book.authors || [];
    const id = `${book.id}\0${book.title}\0${names.join('\0')}`;
    const known = memo.get(id);
    if (known !== undefined) return known;
    const key = norm(cleanTitle(book.title));
    const any = (list) => !!list && list.some((keys) => titleHit(keys, key));
    let hit = !names.length && any(all);
    for (const name of names) {
      const author = norm(firstAuthor(name));
      if (author ? any(byAuthor.get(author)) || any(loose) : any(all)) { hit = true; break; }
    }
    if (memo.size > 20000) memo.clear();
    memo.set(id, hit);
    return hit;
  };
}

function buildIndex(files, at, key) {
  const tokens = templateTokens();
  const items = files.map((f) => itemOf(f, tokens));
  return {
    at,
    key,
    items,
    fileCount: items.length,
    bookCount: new Set(items.map((i) => i.key)).size,
    has: {
      ebook: lookupFor(items.filter((i) => i.mediaType === 'ebook')),
      audiobook: lookupFor(items.filter((i) => i.mediaType === 'audiobook')),
    },
  };
}

async function collectItems() {
  const books = await walk(LIBRARY_DIR);
  const audio = path.resolve(AUDIOBOOK_DIR) === path.resolve(LIBRARY_DIR) ? [] : await walk(AUDIOBOOK_DIR);
  return [
    ...books.filter((f) => f.mediaType === 'ebook'),
    ...audio.filter((f) => f.mediaType === 'ebook'),
    ...audio.filter((f) => f.mediaType === 'audiobook'),
    ...books.filter((f) => f.mediaType === 'audiobook'),
  ];
}

function restore() {
  loaded ||= (async () => {
    await store.load();
    const key = storeKey();
    const saved = store.get(key);
    if (!current && Array.isArray(saved?.value)) current = buildIndex(saved.value, 0, key);
  })();
  return loaded;
}

function rebuild() {
  if (building) return building;
  building = (async () => {
    try {
      do {
        again = false;
        const key = storeKey();
        const items = await collectItems();
        current = buildIndex(items, Date.now(), key);
        store.set(key, items);
      } while (again);
      return current;
    } finally {
      building = null;
    }
  })();
  return building;
}

function rebuildLater() {
  rebuild().catch((e) => logWarn('Library index:', e.message));
}

export function peekLibraryIndex() {
  if (current && current.key !== storeKey()) current = null;
  if (!current || Date.now() - current.at > MAX_AGE) rebuildLater();
  return current;
}

export async function libraryIndex() {
  await restore();
  return peekLibraryIndex() || rebuild();
}

export async function refreshLibraryIndex() {
  await restore();
  if (building) again = true;
  return rebuild();
}

export async function startLibraryIndex() {
  await restore();
  rebuildLater();
}
