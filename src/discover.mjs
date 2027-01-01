// Discover rows served from the disk cache and refreshed in the background
import { catalogId, discoverPlan, discoverRow, isShelf, readDiscoverIds } from './catalog.mjs';
import { communityIndex, communityRow, isCommunityRow } from './goodreads-lists.mjs';
import { applyDiscoverFilters, discoverFilterKey, discoverFiltersActive, parseDiscoverFilters } from './discover-filters.mjs';
import { diskCache } from './disk-cache.mjs';
import { state } from './store.mjs';
import { UserError } from './util.mjs';

const FRESH = 30 * 60e3;
const SHELF_FRESH = 10 * 60e3;
const cache = diskCache('discover', { max: 120 });
const progress = new Map();

export function discoverProgress(id) {
  return progress.get(String(id || '')) || { id: String(id || ''), stage: 'idle', label: '', done: 0, total: 0, matched: 0 };
}

function setProgress(id, patch) {
  progress.set(String(id), { ...discoverProgress(id), id: String(id), ...patch });
}

export const shownRowItems = () => Math.min(48, Math.max(36, Number(state.settings.general.rowItems) || 36));
const rowLimit = (hideOwned, filters) => ((hideOwned || discoverFiltersActive(filters)) ? shownRowItems() * 2 : shownRowItems());
const plan = (genres = state.settings.general.discoverGenres, filters) => discoverPlan(genres, filters);
const keyOf = (id, limit, filters) => `${catalogId()}:${id}:${limit}${discoverFilterKey(filters) ? `:${discoverFilterKey(filters)}` : ''}`;

async function withReadFlags(items, hideRead) {
  if (!hideRead || !items?.length) return items || [];
  const read = new Set(await readDiscoverIds());
  return items.map((book) => (read.has(book.id) ? { ...book, read: true } : book));
}

async function fetchRow(id, limit, filters) {
  setProgress(id, { stage: 'load', label: 'Loading…', done: 0, total: 0, matched: 0, items: [] });
  let items;
  try {
    items = await discoverRow(id, limit, filters, (next) => {
      const { books, ...rest } = next || {};
      setProgress(id, rest);
      if (Array.isArray(books)) {
        present({ id }, books, filters).then((shown) => {
          setProgress(id, { items: shown });
        }).catch(() => {});
      }
    });
  } catch (e) {
    setProgress(id, { stage: 'error', label: e.message || 'This row could not be loaded.' });
    if (e.code === 'list_failed') throw new UserError('list_failed', { message: e.message }, 502);
    throw e;
  }
  // Empty shelves are stored so they are not asked for on every visit.
  if (!items.length && !isShelf(id)) {
    if (isCommunityRow(id)) {
      const index = await communityIndex();
      if (index.source === 'pending' || index.source === 'empty') {
        throw Object.assign(new Error('empty_row'), { code: 'empty_row' });
      }
    } else {
      throw Object.assign(new Error('empty_row'), { code: 'empty_row' });
    }
  }
  setProgress(id, { stage: 'done', label: '', done: items.length, total: items.length, matched: items.length });
  return items;
}

function stored(row, limit, filters) {
  const key = keyOf(row.id, limit, filters);
  const hit = cache.get(key);
  if (!hit || !Array.isArray(hit.value)) return { ...row, items: null, updatedAt: null };
  if (Date.now() - hit.at > (isShelf(row.id) ? SHELF_FRESH : FRESH)) cache.refresh(key, () => fetchRow(row.id, limit, filters));
  return { ...row, items: hit.value, updatedAt: new Date(hit.at).toISOString() };
}

async function present(row, items, filters) {
  const flagged = await withReadFlags(items, filters.hideRead);
  return applyDiscoverFilters(flagged, filters, { rowId: communityRow(row.id)?.genre || row.id });
}

export async function discoverRowList({ hideOwned = false, filters } = {}) {
  await cache.load();
  const parsed = parseDiscoverFilters(filters);
  const limit = rowLimit(hideOwned, parsed);
  const rows = [];
  for (const row of plan(undefined, parsed)) {
    const have = stored(row, limit, parsed);
    rows.push(have.items ? { ...have, items: await present(row, have.items, parsed) } : have);
  }
  return rows;
}

export async function discoverOne(id, { hideOwned = false, genres, filters } = {}) {
  await cache.load();
  const parsed = parseDiscoverFilters(filters);
  const row = plan(genres, parsed).find((r) => r.id === id);
  if (!row) throw new UserError('not_found', {}, 404);
  const limit = rowLimit(hideOwned, parsed);
  const have = stored(row, limit, parsed);
  if (have.items) return { ...have, items: await present(row, have.items, parsed) };
  const key = keyOf(id, limit, parsed);
  try {
    const items = await cache.fill(key, () => fetchRow(id, limit, parsed));
    return { ...row, items: await present(row, items, parsed), updatedAt: new Date(cache.get(key)?.at || Date.now()).toISOString() };
  } catch (e) {
    if (e.code === 'empty_row' || isShelf(id)) return { ...row, items: [], updatedAt: null };
    throw e;
  }
}

export async function discoverAll({ hideOwned = false, genres, filters } = {}) {
  const parsed = parseDiscoverFilters(filters);
  const rows = [];
  for (const row of plan(genres, parsed)) {
    try {
      const out = await discoverOne(row.id, { hideOwned, genres, filters: parsed });
      if (out.items.length) rows.push(out);
    } catch (e) {
      if (row.id === 'trending' && catalogId() === 'ol') throw e;
    }
  }
  return rows;
}

export { parseDiscoverFilters };
