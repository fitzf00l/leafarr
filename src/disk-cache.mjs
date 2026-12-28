// Disposable caches kept in DATA_DIR/cache so they survive restarts
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './store.mjs';
import { background, isBackground, laneOf, logWarn, promote } from './util.mjs';

const caches = new Set();

export function diskCache(name, { max = 5000 } = {}) {
  const file = path.join(DATA_DIR, 'cache', `${name}.json`);
  let entries = new Map();
  let loading = null;
  let timer = null;
  let dirty = false;
  let chain = Promise.resolve();
  const inflight = new Map();
  const failed = new Map();

  const load = () => {
    loading ||= (async () => {
      try {
        const data = JSON.parse(await fs.readFile(file, 'utf8'));
        if (data?.version !== 1 || !data.entries || typeof data.entries !== 'object') return;
        const stored = new Map(Object.entries(data.entries).filter(([, e]) => e && typeof e.at === 'number'));
        for (const [k, v] of entries) stored.set(k, v);
        entries = stored;
      } catch { /* missing or corrupt caches start empty */ }
    })();
    return loading;
  };

  const write = () => {
    clearTimeout(timer);
    timer = null;
    if (!dirty) return chain;
    dirty = false;
    chain = chain.then(async () => {
      await load();
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ version: 1, entries: Object.fromEntries(entries) }), { mode: 0o600 });
      await fs.rename(tmp, file);
    }).catch((e) => logWarn(`Saving cache ${name} failed:`, e.message));
    return chain;
  };

  const cache = {
    load,
    flush: write,
    get: (key) => entries.get(key) || null,
    entries: () => entries.entries(),
    set(key, value, at = Date.now()) {
      entries.delete(key);
      entries.set(key, { at, value });
      while (entries.size > max) entries.delete(entries.keys().next().value);
      dirty = true;
      if (!timer) {
        timer = setTimeout(write, 2000);
        timer.unref?.();
      }
    },
    // Fill one key once; an interactive caller promotes a background fill.
    fill(key, fn) {
      const running = inflight.get(key);
      if (running) {
        if (isBackground()) return running.promise;
        promote(running.ctx);
        return running.promise.catch((e) => (e?.code === 'cancelled' ? cache.fill(key, fn) : Promise.reject(e)));
      }
      const outer = laneOf();
      const job = { ctx: null };
      const run = async () => {
        job.ctx = laneOf();
        try {
          const value = await Promise.resolve().then(fn);
          cache.set(key, value);
          return value;
        } finally {
          inflight.delete(key);
        }
      };
      job.promise = outer ? background(run) : run();
      inflight.set(key, job);
      return job.promise;
    },
    refresh(key, fn) {
      const running = inflight.get(key);
      if (running) return running.promise.catch(() => null);
      if (Date.now() - (failed.get(key) || 0) < 5 * 60e3) return Promise.resolve(null);
      return background(() => cache.fill(key, fn)).then((value) => {
        failed.delete(key);
        return value;
      }, (e) => {
        failed.set(key, Date.now());
        if (e?.code !== 'cancelled') logWarn(`Refreshing ${name} failed:`, e.code || e.message);
        return null;
      });
    },
  };
  caches.add(cache);
  return cache;
}

export const flushDiskCaches = () => Promise.allSettled([...caches].map((c) => c.flush()));
