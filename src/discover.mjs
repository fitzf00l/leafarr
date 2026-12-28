// Discover rows served from the disk cache and refreshed in the background
import { catalogKey, discoverRowItems, discoverRowList } from './catalog.mjs';
import { diskCache } from './disk-cache.mjs';
import { state } from './store.mjs';
import { logWarn, UserError } from './util.mjs';

const cache = diskCache('discover', { maxEntries: 80 });
const FRESH = 30 * 60e3;
const SHELF_FRESH = 10 * 60e3;

export const rowLimit = () => Math.min(48, Math.max(36, Number(state.settings.general.rowItems) || 36));
const fetchLimit = (hideOwned) => (hideOwned ? rowLimit() * 2 : rowLimit());
const keyOf = (id, limit) => `${catalogKey()}:${id}:${limit}`;
const freshFor = (row) => (row.shelf ? SHELF_FRESH : FRESH);
const loader = (id, limit) => () => discoverRowItems(id, limit);

function storedRow(row, hideOwned) {
  const limit = fetchLimit(hideOwned);
  const key = keyOf(row.id, limit);
  const hit = cache.get(key);
  if (hit) {
    if (Date.now() - hit.at > freshFor(row)) cache.refreshLater(key, loader(row.id, limit));
    return hit;
  }
  // A larger stored row can serve the smaller one.
  if (!hideOwned) {
    const wide = cache.get(keyOf(row.id, fetchLimit(true)));
    if (wide && Date.now() - wide.at <= freshFor(row)) return { at: wide.at, value: wide.value.slice(0, limit) };
  }
  return null;
}

export function discoverRows() {
  return discoverRowList(state.settings.general.discoverGenres);
}

export function storedDiscoverRows({ hideOwned = false } = {}) {
  return discoverRows().map((row) => {
    const hit = storedRow(row, hideOwned);
    return { id: row.id, title: row.title, items: hit ? hit.value : null, updatedAt: hit?.at || null };
  });
}

export async function discoverRow(id, { hideOwned = false } = {}) {
  const row = discoverRows().find((r) => r.id === id);
  if (!row) throw new UserError('not_found', {}, 404);
  const limit = fetchLimit(hideOwned);
  let hit = storedRow(row, hideOwned);
  if (!hit) {
    try {
      hit = await cache.refresh(keyOf(id, limit), loader(id, limit));
    } catch (e) {
      if (row.shelf) return { id, title: row.title, items: [], updatedAt: null };
      throw e;
    }
  }
  return { id, title: row.title, items: hit.value, updatedAt: hit.at };
}

export async function allDiscoverRows({ hideOwned = false } = {}) {
  const out = [];
  for (const row of discoverRows()) {
    try {
      const full = await discoverRow(row.id, { hideOwned });
      if (full.items.length || row.id === 'trending') out.push(full);
    } catch (e) {
      logWarn(`Discover row ${row.id}:`, e.code || e.message);
    }
  }
  return out;
}

// Keep rows that were already loaded warm, so the next visit finds a recent copy.
export function refreshStaleDiscoverRows() {
  for (const row of discoverRows()) {
    for (const hideOwned of [false, true]) {
      const limit = fetchLimit(hideOwned);
      const key = keyOf(row.id, limit);
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at > freshFor(row)) cache.refreshLater(key, loader(row.id, limit));
    }
  }
}
