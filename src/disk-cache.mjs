// Disposable JSON caches in DATA_DIR/cache that survive restarts
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './store.mjs';
import { background, logWarn } from './util.mjs';

const DIR = path.join(DATA_DIR, 'cache');
const caches = new Set();

export function diskCache(name, { maxEntries = 5000 } = {}) {
  const file = path.join(DIR, `${name}.json`);
  const entries = new Map();
  const running = new Map();
  let timer = null;
  let chain = Promise.resolve();
  let dirty = false;

  const write = () => {
    clearTimeout(timer);
    timer = null;
    if (!dirty) return chain;
    dirty = false;
    chain = chain.then(async () => {
      await fs.mkdir(DIR, { recursive: true });
      const body = JSON.stringify({ version: 1, entries: Object.fromEntries(entries) });
      await fs.writeFile(file + '.tmp', body, { mode: 0o600 });
      await fs.rename(file + '.tmp', file);
    }).catch((e) => logWarn(`Saving cache ${name} failed:`, e.message));
    return chain;
  };
  const touch = () => {
    dirty = true;
    if (!timer) {
      timer = setTimeout(write, 2000);
      timer.unref();
    }
  };

  const cache = {
    async load() {
      try {
        const data = JSON.parse(await fs.readFile(file, 'utf8'));
        if (data?.version !== 1 || !data.entries) return;
        for (const [k, v] of Object.entries(data.entries)) {
          if (v && typeof v.at === 'number' && !entries.has(k)) entries.set(k, v);
        }
      } catch (e) {
        if (e.code !== 'ENOENT') logWarn(`Ignoring cache ${name}:`, e.message);
      }
    },
    get: (key) => entries.get(key) || null,
    set(key, value) {
      const entry = { at: Date.now(), value };
      entries.delete(key);
      entries.set(key, entry);
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      touch();
      return entry;
    },
    delete(key) { if (entries.delete(key)) touch(); },
    keys: () => [...entries.keys()],
    values: () => [...entries.values()],
    // Fetch and store a fresh value. Concurrent refreshes of one key share the work.
    refresh(key, fn) {
      if (running.has(key)) return running.get(key);
      const p = (async () => {
        try { return cache.set(key, await fn()); } finally { running.delete(key); }
      })();
      running.set(key, p);
      return p;
    },
    refreshLater(key, fn) {
      if (running.has(key)) return;
      background(() => cache.refresh(key, fn)).catch((e) => logWarn(`Refreshing ${name}:`, e.code || e.message));
    },
    flush: write,
  };
  caches.add(cache);
  return cache;
}

export const loadCaches = () => Promise.all([...caches].map((c) => c.load()));
export const flushCaches = () => Promise.all([...caches].map((c) => c.flush()));
