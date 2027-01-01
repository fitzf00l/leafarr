// Discover filters shared with Thwiparr, plus Hardcover already-read.
const DATE_BOUND = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;
const readFilter = (input, key) => (input && typeof input.get === 'function' ? input.get(key) : input?.[key]);

function normalizeBound(value, edge) {
  const match = String(value || '').trim().match(DATE_BOUND);
  if (!match) return '';
  const year = match[1];
  if (!match[2]) return edge === 'start' ? `${year}-01-01` : `${year}-12-31`;
  const month = match[2];
  if (!match[3]) {
    if (edge === 'start') return `${year}-${month}-01`;
    const last = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
    return `${year}-${month}-${String(last).padStart(2, '0')}`;
  }
  return `${year}-${month}-${match[3]}`;
}

export function parseDiscoverFilters(input = {}) {
  let from = normalizeBound(readFilter(input, 'from') || readFilter(input, 'yearFrom'), 'start');
  let to = normalizeBound(readFilter(input, 'to') || readFilter(input, 'yearTo'), 'end');
  if (from && to && from > to) [from, to] = [to, from];
  const hideRead = readFilter(input, 'hideRead');
  return {
    from,
    to,
    publisher: String(readFilter(input, 'publisher') || '').trim().slice(0, 80),
    genre: String(readFilter(input, 'genre') || '').trim().toLowerCase().replace(/\s+/g, '_').slice(0, 60),
    hideRead: hideRead === true || hideRead === '1' || hideRead === 1,
  };
}

export function catalogFiltersActive(filters = {}) {
  return !!(filters.from || filters.to || filters.publisher || filters.genre);
}

export function discoverFiltersActive(filters = {}) {
  return catalogFiltersActive(filters) || !!filters.hideRead;
}

export function discoverFilterKey(filters = {}) {
  if (!discoverFiltersActive(filters)) return '';
  return [
    filters.from || '',
    filters.to || '',
    String(filters.publisher || '').toLowerCase(),
    filters.genre || '',
    filters.hideRead ? 'read' : '',
  ].join('|');
}

function itemDateBounds(item) {
  const year = String(item?.year || '').match(/\d{4}/)?.[0];
  return year ? { start: `${year}-01-01`, end: `${year}-12-31` } : null;
}

function itemPublishers(item) {
  return [item?.publisher, ...(item?.publishers || [])].map((name) => String(name || '').trim()).filter(Boolean);
}

const publisherEdge = (ch) => !ch || !/[a-z0-9]/i.test(ch);

export function publisherNameMatches(name, want) {
  const hay = String(name || '').toLowerCase();
  const needle = String(want || '').trim().toLowerCase();
  if (!needle) return true;
  let from = 0;
  while (from <= hay.length - needle.length) {
    const at = hay.indexOf(needle, from);
    if (at < 0) return false;
    if (publisherEdge(hay[at - 1]) && publisherEdge(hay[at + needle.length])) return true;
    from = at + 1;
  }
  return false;
}

function itemMatchesGenre(item, genre, rowId) {
  if (!genre) return true;
  if (rowId && rowId === genre) return true;
  const want = genre.replace(/_/g, ' ');
  const labels = [...(item?.subjects || []), item?.genre].map((label) => String(label || '').toLowerCase()).filter(Boolean);
  if (!labels.length) return rowId === 'trending' || rowId === 'want-to-read' || rowId === 'currently-reading';
  return labels.some((label) => label === want || label === genre || label.includes(want));
}

export function applyDiscoverFilters(items, filters = {}, { rowId } = {}) {
  if (!discoverFiltersActive(filters)) return items || [];
  const publisher = String(filters.publisher || '').toLowerCase();
  return (items || []).filter((item) => {
    const bounds = itemDateBounds(item);
    if ((filters.from || filters.to) && !bounds) return false;
    if (filters.from && bounds.end < filters.from) return false;
    if (filters.to && bounds.start > filters.to) return false;
    if (publisher && !itemPublishers(item).some((name) => publisherNameMatches(name, publisher))) return false;
    if (!itemMatchesGenre(item, filters.genre, rowId)) return false;
    if (filters.hideRead && item.read) return false;
    return true;
  });
}

export const bookMatchesFilters = (book, filters = {}, opts = {}) => applyDiscoverFilters([book], filters, opts).length === 1;
