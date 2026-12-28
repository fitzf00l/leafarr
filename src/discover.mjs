// Discover rows served from the disk cache and refreshed in the background
import { catalogId, discoverPlan, discoverRow, isShelf } from './catalog.mjs';
import { diskCache } from './disk-cache.mjs';
import { state } from './store.mjs';
import { UserError } from './util.mjs';

const FRESH = 30 * 60e3;
const SHELF_FRESH = 10 * 60e3;
const cache = diskCache('discover', { max: 60 });

export const shownRowItems = () => Math.min(48, Math.max(36, Number(state.settings.general.rowItems) || 36));
const rowLimit = (hideOwned) => (hideOwned ? shownRowItems() * 2 : shownRowItems());
const plan = (genres = state.settings.general.discoverGenres) => discoverPlan(genres);
const keyOf = (id, limit) => `${catalogId()}:${id}:${limit}`;

async function fetchRow(id, limit) {
  const items = await discoverRow(id, limit);
  // Empty shelves are stored so they are not asked for on every visit.
  if (!items.length && !isShelf(id)) throw Object.assign(new Error('empty_row'), { code: 'empty_row' });
  return items;
}

function stored(row, limit) {
  const key = keyOf(row.id, limit);
  const hit = cache.get(key);
  if (!hit || !Array.isArray(hit.value)) return { ...row, items: null, updatedAt: null };
  if (Date.now() - hit.at > (isShelf(row.id) ? SHELF_FRESH : FRESH)) cache.refresh(key, () => fetchRow(row.id, limit));
  return { ...row, items: hit.value, updatedAt: new Date(hit.at).toISOString() };
}

export async function discoverRowList({ hideOwned = false } = {}) {
  await cache.load();
  const limit = rowLimit(hideOwned);
  return plan().map((row) => stored(row, limit));
}

export async function discoverOne(id, { hideOwned = false, genres } = {}) {
  await cache.load();
  const row = plan(genres).find((r) => r.id === id);
  if (!row) throw new UserError('not_found', {}, 404);
  const limit = rowLimit(hideOwned);
  const have = stored(row, limit);
  if (have.items) return have;
  const key = keyOf(id, limit);
  try {
    const items = await cache.fill(key, () => fetchRow(id, limit));
    return { ...row, items, updatedAt: new Date(cache.get(key)?.at || Date.now()).toISOString() };
  } catch (e) {
    if (e.code === 'empty_row' || isShelf(id)) return { ...row, items: [], updatedAt: null };
    throw e;
  }
}

export async function discoverAll({ hideOwned = false, genres } = {}) {
  const rows = [];
  for (const row of plan(genres)) {
    try {
      const out = await discoverOne(row.id, { hideOwned, genres });
      if (out.items.length) rows.push(out);
    } catch (e) {
      if (row.id === 'trending' && catalogId() === 'ol') throw e;
    }
  }
  return rows;
}
