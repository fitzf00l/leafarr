const view = document.getElementById('view');
const authBox = document.getElementById('auth');
const appBox = document.getElementById('app');
const bootBox = document.getElementById('boot-loading');
const ERRORS = {
  login_failed: 'Wrong username or password.',
  login_rate_limited: 'Too many sign-in attempts. Wait a few minutes.',
  login_disabled: 'This account is disabled.',
  password_short: 'Enter a password.',
  invalid_username: 'Pick a longer username.',
  username_taken: 'That username is already taken.',
  password_mismatch: 'The passwords do not match.',
  setup_required: 'Create the owner account first.',
  already_requested: 'This book is already requested.',
  already_available: 'This format is already in the library.',
  no_ebook_files: 'The download did not contain an ebook file.',
  no_audiobook_files: 'The download did not contain an audiobook file.',
  indexer_not_configured: 'Add Prowlarr or an indexer in Settings first.',
  not_found: 'No matching release was found.',
  no_client: 'No download client is configured for this release type.',
  unauthorized: 'Please sign in.',
  forbidden: 'You do not have permission to do that.',
  hardcover_not_configured: 'Add a Hardcover API token in Settings first.',
  hardcover_bad_key: 'Hardcover rejected the API token.',
  hardcover_unreachable: 'Hardcover is not reachable.',
  hardcover_rate_limited: 'Hardcover rate-limited this request. Try again in a moment.',
  hardcover_error: 'Hardcover returned an error.',
  chaptarr_incomplete: 'Add the Chaptarr address and API key in Settings first.',
  chaptarr_bad_key: 'Chaptarr rejected the API key.',
  chaptarr_unreachable: 'Chaptarr is not reachable.',
  chaptarr_not_found: 'Chaptarr could not match this book.',
  chaptarr_error: 'Chaptarr returned an error.',
  invalid_author: 'That author could not be found.',
  invalid_series: 'That series could not be found.',
  upstream: 'A connected service failed.',
};

let status = { user: null, setupRequired: false };
let config = {};
let requestFilter = 'all';
let settingsTab = 'general';
let hideOwned = localStorage.getItem('leafarr.hideOwned') === '1';
let listMode = localStorage.getItem('leafarr.listMode') === '1';
let discoverRowsCache = [];
const DISCOVER_FILTERS_KEY = 'leafarr.discoverFilters';
let discoverGenres = [];
function loadDiscoverFilters() {
  try {
    const saved = JSON.parse(localStorage.getItem(DISCOVER_FILTERS_KEY) || '{}');
    return {
      from: String(saved.from || ''),
      to: String(saved.to || ''),
      publisher: String(saved.publisher || ''),
      genre: String(saved.genre || ''),
      hideRead: !!saved.hideRead,
    };
  } catch {
    return { from: '', to: '', publisher: '', genre: '', hideRead: false };
  }
}
let discoverFilters = loadDiscoverFilters();
function saveDiscoverFilters() {
  localStorage.setItem(DISCOVER_FILTERS_KEY, JSON.stringify(discoverFilters));
}
function discoverFiltersActive() {
  return !!(discoverFilters.from || discoverFilters.to || discoverFilters.publisher || discoverFilters.genre || discoverFilters.hideRead);
}
function discoverFilterQuery(extra = {}) {
  const params = new URLSearchParams();
  if (discoverFilters.from) params.set('from', discoverFilters.from);
  if (discoverFilters.to) params.set('to', discoverFilters.to);
  if (discoverFilters.publisher) params.set('publisher', discoverFilters.publisher);
  if (discoverFilters.genre) params.set('genre', discoverFilters.genre);
  if (discoverFilters.hideRead && config.discoverFilters?.hideRead) params.set('hideRead', '1');
  if (extra.id) params.set('id', extra.id);
  if (extra.hideOwned) params.set('hideOwned', '1');
  const q = params.toString();
  return q ? `?${q}` : '';
}

const api = async (path, opts = {}) => {
  const method = String(opts.method || 'GET').toUpperCase();
  const mutating = method !== 'GET' && method !== 'HEAD';
  const r = await fetch(path, {
    credentials: 'same-origin',
    ...opts,
    method,
    headers: mutating ? { 'Content-Type': 'application/json' } : {},
    body: mutating ? JSON.stringify(opts.body || {}) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(ERRORS[data.error] || data.params?.message || data.error || r.statusText);
    err.code = data.error;
    throw err;
  }
  return data;
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cover = (src) => src || '/cover-placeholder.svg';
const can = (perm) => status.user?.role === 'admin' || !!status.user?.permissions?.[perm];
const ago = (iso) => {
  const ms = Date.now() - new Date(iso || 0).getTime();
  if (!iso || Number.isNaN(ms)) return '';
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};
const statusLabel = (st) => ({
  pending: 'Pending approval', searching: 'Searching', downloading: 'Downloading', processing: 'Importing',
  available: 'Available', not_found: 'Not found', failed: 'Failed', declined: 'Declined',
}[st] || st);
const badge = (st, progress) => {
  const state = st?.state || st;
  if (!state) return '';
  const extra = (progress || st?.progress) && ['downloading', 'processing'].includes(state) ? ` ${progress || st.progress}%` : '';
  return `<span class="badge ${esc(state)}">${esc(statusLabel(state))}${extra}</span>`;
};

function setChrome(on) {
  bootBox.hidden = true;
  authBox.hidden = on;
  appBox.hidden = !on;
  document.getElementById('nav-users').hidden = status.user?.role !== 'admin';
  document.getElementById('nav-settings').hidden = status.user?.role !== 'admin';
  document.getElementById('admin-label').hidden = status.user?.role !== 'admin';
  document.getElementById('who').textContent = status.user ? status.user.username : '';
  document.getElementById('catalog-credit').textContent = `Catalog data from ${config.catalog || 'Hardcover'}`;
}

function markNav() {
  const hash = location.hash.replace(/^#/, '') || '/';
  const key = hash.startsWith('/book') || hash.startsWith('/search') || hash.startsWith('/series') ? 'discover'
    : hash.startsWith('/requests') || hash.startsWith('/manual') ? 'requests'
      : hash.startsWith('/lists') ? 'lists'
        : hash === '/authors' || hash.startsWith('/authors?') || hash.startsWith('/author/') ? 'authors'
          : hash.startsWith('/users') ? 'users'
            : hash.startsWith('/settings') ? 'settings'
              : hash.startsWith('/setup') ? 'authors'
              : hash.startsWith('/more') ? 'more' : 'discover';
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === key));
}

const mediaLabel = (media) => (media === 'audiobook' ? 'Audiobook' : 'Ebook');
function formatBadges(book) {
  const lib = book.library || {};
  return `<div class="formats">${lib.ebook?.state === 'available' ? '<span class="badge available">ebook</span>' : ''}${lib.audiobook?.state === 'available' ? '<span class="badge available">audio</span>' : ''}</div>`;
}

function card(book) {
  return `<a class="card" href="#/book/${esc(book.id)}">
    <img src="${esc(cover(book.cover))}" alt="" loading="lazy" onerror="this.src='/cover-placeholder.svg'">
    <div class="meta"><div class="title">${esc(book.title)}</div><div class="sub">${esc((book.authors || []).join(', '))}</div>${badge(book.status)}${formatBadges(book)}</div>
  </a>`;
}

function listRow(book) {
  return `<a class="list-row" href="#/book/${esc(book.id)}">
    <div class="list-main"><div class="title">${esc(book.title)}</div><div class="sub">${esc((book.authors || []).join(', ') || 'Unknown')}</div></div>
    <div class="list-side">${badge(book.status)}${formatBadges(book)}</div>
  </a>`;
}

function booksBlock(items, layout = 'grid', empty = '<p class="muted">Nothing here yet.</p>') {
  if (!items.length) return empty;
  if (listMode) return `<div class="book-list">${items.map(listRow).join('')}</div>`;
  if (layout === 'row') return `<div class="row">${items.map(card).join('')}</div>`;
  return `<div class="grid">${items.map(card).join('')}</div>`;
}

function viewToggleHtml() {
  return `<button type="button" id="view-mode" class="icon-btn${listMode ? ' active' : ''}" aria-pressed="${listMode ? 'true' : 'false'}" aria-label="${listMode ? 'Show book covers' : 'Show list'}" title="${listMode ? 'Show book covers' : 'Show list'}">
    ${listMode
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="7" height="7" rx="1.2"/><rect x="13" y="4" width="7" height="7" rx="1.2"/><rect x="4" y="13" width="7" height="7" rx="1.2"/><rect x="13" y="13" width="7" height="7" rx="1.2"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 7h12M8 12h12M8 17h12M4 7h.01M4 12h.01M4 17h.01"/></svg>'}
  </button>`;
}

function bindViewToggle(redraw) {
  const btn = document.getElementById('view-mode');
  if (!btn) return;
  btn.onclick = () => {
    listMode = !listMode;
    localStorage.setItem('leafarr.listMode', listMode ? '1' : '0');
    redraw();
  };
}

async function refreshStatus() {
  status = await api('/api/status');
  if (status.user) {
    if (appBox.hidden) {
      setChrome(true);
      markNav();
      view.innerHTML = '<p class="muted">Loading…</p>';
    }
    config = await api('/api/config').catch(() => ({}));
  }
}

function authShell(title, subtitle, formHtml) {
  return `<div class="auth"><div class="auth-card">
    <div class="auth-brand"><img src="/logo.svg?v=greenleaf" alt="" width="52" height="52"><span>Leafarr</span></div>
    <h1>${title}</h1>
    <p class="muted">${subtitle}</p>
    ${formHtml}
  </div></div>`;
}

function renderSetup() {
  setChrome(false);
  authBox.hidden = false;
  authBox.innerHTML = authShell('Create account', 'Create the owner account to start requesting books.', `
    <form id="setup-form" class="auth-form">
      <label class="field"><span>Username</span><input name="username" autocomplete="username" required autofocus></label>
      <label class="field"><span>Password</span><input name="password" type="password" autocomplete="new-password" required></label>
      <div class="err" id="form-err" hidden></div>
      <button class="btn" type="submit">Create account</button>
    </form>`);
  document.getElementById('setup-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const errEl = document.getElementById('form-err');
    try {
      await api('/api/setup', { method: 'POST', body: { username: fd.get('username'), password: fd.get('password') } });
      location.hash = '#/';
      await boot();
    } catch (err) { errEl.hidden = false; errEl.textContent = err.message; }
  };
}

function renderLogin() {
  setChrome(false);
  authBox.hidden = false;
  authBox.innerHTML = authShell('Sign in', 'Use your Leafarr account.', `
    <form id="login-form" class="auth-form">
      <label class="field"><span>Username</span><input name="username" autocomplete="username" required autofocus></label>
      <label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required></label>
      <label class="check"><input type="checkbox" name="remember"> Keep me signed in</label>
      <div class="err" id="form-err" hidden></div>
      <button class="btn" type="submit">Sign in</button>
      <button class="btn secondary" type="button" id="to-register">Create account</button>
    </form>`);
  document.getElementById('login-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const errEl = document.getElementById('form-err');
    try {
      await api('/api/auth/login', { method: 'POST', body: { username: fd.get('username'), password: fd.get('password'), remember: fd.get('remember') === 'on' } });
      await boot();
    } catch (err) { errEl.hidden = false; errEl.textContent = err.message; }
  };
  document.getElementById('to-register').onclick = () => renderRegister();
}

function renderRegister() {
  setChrome(false);
  authBox.hidden = false;
  authBox.innerHTML = authShell('Create account', 'Pick a username and password.', `
    <form id="register-form" class="auth-form">
      <label class="field"><span>Username</span><input name="username" autocomplete="username" required autofocus></label>
      <label class="field"><span>Password</span><input name="password" type="password" autocomplete="new-password" required></label>
      <label class="field"><span>Confirm password</span><input name="confirm" type="password" autocomplete="new-password" required></label>
      <div class="err" id="form-err" hidden></div>
      <button class="btn" type="submit">Create account</button>
      <button class="btn secondary" type="button" id="to-login">Back to sign in</button>
    </form>`);
  document.getElementById('register-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const errEl = document.getElementById('form-err');
    if (fd.get('password') !== fd.get('confirm')) {
      errEl.hidden = false;
      errEl.textContent = ERRORS.password_mismatch;
      return;
    }
    try {
      await api('/api/auth/register', { method: 'POST', body: { username: fd.get('username'), password: fd.get('password') } });
      await boot();
    } catch (err) { errEl.hidden = false; errEl.textContent = err.message; }
  };
  document.getElementById('to-login').onclick = () => renderLogin();
}

function rowProgressHtml(row) {
  const total = Number(row.progress?.total) || 0;
  const done = Number(row.progress?.done) || 0;
  const label = row.progress?.label || 'Loading…';
  const matched = Number(row.progress?.matched) || 0;
  const detail = total ? `${esc(label)} · ${matched} found` : esc(label);
  const bar = total ? `<progress max="${total}" value="${Math.min(done, total)}"></progress>` : '';
  return `<div class="row-progress"><p class="row-placeholder">${detail}</p>${bar}</div>`;
}

function rowsHtml(rows) {
  return rows.map((r) => {
    if (r.loading) {
      const found = r.items?.length ? booksBlock(r.items, 'row') : '';
      return `<div data-row="${esc(r.id)}" data-loading><div class="row-head"><h2>${esc(r.title)}</h2>${r.items?.length ? `<span class="count">${r.items.length}</span>` : ''}</div>${rowProgressHtml(r)}${found}</div>`;
    }
    if (r.error && !r.items?.length) {
      return `<div data-row="${esc(r.id)}"><div class="row-head"><h2>${esc(r.title)}</h2></div><p class="err">${esc(r.error)}</p></div>`;
    }
    return `<div data-row="${esc(r.id)}"><div class="row-head"><h2>${esc(r.title)}</h2><span class="count">${r.items.length}</span></div>
    ${booksBlock(r.items, 'row')}</div>`;
  }).join('');
}

const ownedBook = (book) => book.library?.ebook?.state === 'available' || book.library?.audiobook?.state === 'available';
const hardcoverBookUrl = (book) => {
  const id = String(book?.id || '').match(/^HC(\d+)$/i);
  return id ? `https://hardcover.app/id/book/${id[1]}` : '';
};

function setupBanner() {
  const lib = status.library;
  if (!lib?.offerWizard) return '';
  const empty = lib.empty ? ' The library folder is empty.' : '';
  const unfinished = lib.wizardCompleted ? '' : ' Library setup has not been finished.';
  return `<div class="setup-banner">
    <p>Add authors and series you already own.${empty}${unfinished}</p>
    <div class="actions" style="margin:0">
      <a class="btn" href="#/setup">Open library setup</a>
      ${lib.wizardCompleted ? '' : '<button type="button" class="btn secondary" id="skip-setup">Not now</button>'}
    </div>
  </div>`;
}

function bindSetupBanner() {
  const skip = document.getElementById('skip-setup');
  if (skip) skip.onclick = () => {
    sessionStorage.setItem('leafarr.wizardSkip', '1');
    if (status.library) status.library.offerWizard = false;
    document.querySelector('.setup-banner')?.remove();
    drawDiscover();
  };
}

function discoverToolbarHtml() {
  const hideRead = !!config.discoverFilters?.hideRead;
  return `<div class="filters">
    <button type="button" id="hide-owned" class="icon-btn${hideOwned ? ' active' : ''}" aria-pressed="${hideOwned ? 'true' : 'false'}" aria-label="Filter out books I already have" title="Filter out books I already have">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16l-6.2 7.2V18l-3.6 1.8v-7.6L4 5z"/>${hideOwned ? '<path d="M5 19 19 5"/>' : ''}</svg>
    </button>
    ${hideRead ? `<button type="button" id="hide-read" class="icon-btn${discoverFilters.hideRead ? ' active' : ''}" aria-pressed="${discoverFilters.hideRead ? 'true' : 'false'}" aria-label="Hide books I have already read" title="Hide books I have already read">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h10a3 3 0 0 1 3 3v12H8a3 3 0 0 0-3 3V5z"/><path d="M8 5v15"/>${discoverFilters.hideRead ? '<path d="M5 19 19 5"/>' : ''}</svg>
    </button>` : ''}
    ${viewToggleHtml()}
  </div>`;
}

function discoverFiltersHtml() {
  const genres = discoverGenres.length ? discoverGenres : (config.discoverFilters?.genres || []);
  return `<form class="discover-filters" id="discover-filters">
    <label>From<input name="from" type="date" value="${esc(discoverFilters.from)}"></label>
    <label>To<input name="to" type="date" value="${esc(discoverFilters.to)}"></label>
    <label>Publisher<input name="publisher" type="text" value="${esc(discoverFilters.publisher)}" placeholder="Any publisher" autocomplete="off"></label>
    <label>Genre<select name="genre"><option value="">Any genre</option>${genres.map((g) => `<option value="${esc(g.id)}" ${discoverFilters.genre === g.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select></label>
    <button type="button" class="btn secondary" id="discover-clear">Clear</button>
  </form>`;
}

function readDiscoverFilterForm(form) {
  const data = new FormData(form);
  discoverFilters = {
    from: String(data.get('from') || ''),
    to: String(data.get('to') || ''),
    publisher: String(data.get('publisher') || '').trim(),
    genre: String(data.get('genre') || ''),
    hideRead: !!discoverFilters.hideRead,
  };
  saveDiscoverFilters();
}

function bindDiscoverFilters() {
  const hideOwnedBtn = document.getElementById('hide-owned');
  if (hideOwnedBtn) hideOwnedBtn.onclick = () => {
    hideOwned = !hideOwned;
    localStorage.setItem('leafarr.hideOwned', hideOwned ? '1' : '0');
    drawDiscover();
    if (hideOwned) fillOwnedRows();
  };
  const hideRead = document.getElementById('hide-read');
  if (hideRead) hideRead.onclick = () => {
    discoverFilters.hideRead = !discoverFilters.hideRead;
    saveDiscoverFilters();
    discoverRowsCache = [];
    renderDiscover();
  };
  const form = document.getElementById('discover-filters');
  if (!form) return;
  const apply = () => {
    const before = JSON.stringify(discoverFilters);
    readDiscoverFilterForm(form);
    if (JSON.stringify(discoverFilters) === before) return;
    discoverRowsCache = [];
    renderDiscover();
  };
  const dateReady = (value) => !value || Number(String(value).slice(0, 4)) >= 1000;
  form.onchange = (e) => {
    if ((e.target?.name === 'from' || e.target?.name === 'to') && (!dateReady(form.from.value) || !dateReady(form.to.value))) return;
    apply();
  };
  form.addEventListener('focusout', (e) => {
    if (e.target?.name === 'from' || e.target?.name === 'to') apply();
  });
  form.onsubmit = (e) => { e.preventDefault(); apply(); };
  document.getElementById('discover-clear').onclick = () => {
    discoverFilters = { from: '', to: '', publisher: '', genre: '', hideRead: !!discoverFilters.hideRead };
    saveDiscoverFilters();
    form.from.value = '';
    form.to.value = '';
    form.publisher.value = '';
    form.genre.value = '';
    discoverRowsCache = [];
    renderDiscover();
  };
}

function discoverShellHtml(rowsHtmlText) {
  return `${sessionStorage.getItem('leafarr.wizardSkip') === '1' ? '' : setupBanner()}${discoverToolbarHtml()}${discoverFiltersHtml()}<div id="discover-rows">${rowsHtmlText}</div>`;
}

function ensureDiscoverShell() {
  if (document.getElementById('discover-filters') && document.getElementById('discover-rows') && document.getElementById('hide-owned')) return;
  view.innerHTML = discoverShellHtml('<p class="muted">Loading catalog…</p>');
  bindDiscoverFilters();
  bindSetupBanner();
}

function syncDiscoverToolbar() {
  const hideOwnedBtn = document.getElementById('hide-owned');
  if (hideOwnedBtn) {
    hideOwnedBtn.classList.toggle('active', hideOwned);
    hideOwnedBtn.setAttribute('aria-pressed', hideOwned ? 'true' : 'false');
    hideOwnedBtn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16l-6.2 7.2V18l-3.6 1.8v-7.6L4 5z"/>${hideOwned ? '<path d="M5 19 19 5"/>' : ''}</svg>`;
  }
  const hideRead = document.getElementById('hide-read');
  if (hideRead) {
    hideRead.classList.toggle('active', discoverFilters.hideRead);
    hideRead.setAttribute('aria-pressed', discoverFilters.hideRead ? 'true' : 'false');
    hideRead.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h10a3 3 0 0 1 3 3v12H8a3 3 0 0 0-3 3V5z"/><path d="M8 5v15"/>${discoverFilters.hideRead ? '<path d="M5 19 19 5"/>' : ''}</svg>`;
  }
}

const DISCOVER_SCROLL_KEY = 'leafarr.discoverScroll';
let discoverScroll = loadDiscoverScroll();
let restoreDiscoverPage = false;

function loadDiscoverScroll() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(DISCOVER_SCROLL_KEY) || '{}');
    return { page: Number(saved.page) || 0, rows: saved.rows && typeof saved.rows === 'object' ? saved.rows : {} };
  } catch {
    return { page: 0, rows: {} };
  }
}

function rememberDiscoverScroll() {
  const box = document.getElementById('discover-rows');
  if (!box) return;
  const rows = { ...discoverScroll.rows };
  box.querySelectorAll('[data-row]').forEach((el) => {
    const strip = el.querySelector('.row');
    if (strip) rows[el.dataset.row] = strip.scrollLeft;
  });
  discoverScroll = { page: window.scrollY, rows };
  sessionStorage.setItem(DISCOVER_SCROLL_KEY, JSON.stringify(discoverScroll));
}

function restoreDiscoverScroll() {
  const box = document.getElementById('discover-rows');
  if (!box) return;
  box.querySelectorAll('[data-row]').forEach((el) => {
    const strip = el.querySelector('.row');
    const left = Number(discoverScroll.rows?.[el.dataset.row]);
    if (strip && Number.isFinite(left)) strip.scrollLeft = left;
  });
  if (restoreDiscoverPage) {
    window.scrollTo(0, discoverScroll.page || 0);
    restoreDiscoverPage = false;
  }
}

function drawDiscover() {
  rememberDiscoverScroll();
  const limit = Number(config.rowItems) || 36;
  const rows = discoverRowsCache.filter((r) => r.loading || r.error || r.items?.length).map((r) => ({
    ...r,
    items: r.error ? (r.items || []) : (hideOwned ? (r.items || []).filter((b) => !ownedBook(b)) : (r.items || [])).slice(0, r.loading ? undefined : limit),
  }));
  const empty = discoverFiltersActive() ? 'No books match these filters.' : 'Nothing to discover yet.';
  ensureDiscoverShell();
  syncDiscoverToolbar();
  const box = document.getElementById('discover-rows');
  if (box) box.innerHTML = rows.length ? rowsHtml(rows) : `<p class="muted">${empty}</p>`;
  restoreDiscoverScroll();
  bindViewToggle(drawDiscover);
}

let discoverRun = 0;
let discoverOpen = false;
let discoverQueue = Promise.resolve();
const rowUrl = (id, wide) => `/api/discover/row${discoverFilterQuery({ id, hideOwned: wide })}`;

function loadDiscoverRows(run, ids, wide) {
  const job = discoverQueue.then(async () => {
    const pending = ids.filter((id) => {
      const before = discoverRowsCache.find((r) => r.id === id);
      return !(wide && ((!hideOwned && !discoverFiltersActive()) || before?.wide));
    });
    const poll = setInterval(() => {
      if (run !== discoverRun || !discoverOpen) return;
      const loading = discoverRowsCache.filter((r) => r.loading && pending.includes(r.id));
      Promise.all(loading.map((r) => api(`/api/discover/progress?id=${encodeURIComponent(r.id)}`).catch(() => null))).then((rows) => {
        if (run !== discoverRun || !discoverOpen) return;
        let changed = false;
        for (const progress of rows) {
          if (!progress || progress.stage === 'idle' || progress.stage === 'done') continue;
          discoverRowsCache = discoverRowsCache.map((r) => {
            if (r.id !== progress.id || !r.loading) return r;
            changed = true;
            return { ...r, progress, items: progress.items?.length ? progress.items : r.items };
          });
        }
        if (changed) drawDiscover();
      }).catch(() => {});
    }, 400);
    const queue = [...pending];
    const worker = async () => {
      while (queue.length) {
        if (run !== discoverRun || !discoverOpen) return;
        const id = queue.shift();
        let row;
        try { row = await api(rowUrl(id, wide)); } catch (err) {
          if (err.code === 'unauthorized') throw err;
          row = { id, items: [], error: err.message };
        }
        if (run !== discoverRun || !discoverOpen) return;
        discoverRowsCache = discoverRowsCache.map((r) => {
          if (r.id !== id) return r;
          if (row.error && r.items?.length) return r;
          return { ...r, ...row, loading: false, wide };
        });
        drawDiscover();
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(3, queue.length || 1) }, () => worker()));
    } finally {
      clearInterval(poll);
    }
  });
  discoverQueue = job.catch(() => {});
  return job;
}

async function fillOwnedRows() {
  const limit = Number(config.rowItems) || 36;
  const ids = discoverRowsCache
    .filter((r) => !r.loading && !r.wide && r.items?.length && ((hideOwned && r.items.some(ownedBook)) || (discoverFiltersActive() && r.items.length < limit)))
    .map((r) => r.id);
  if (ids.length) await loadDiscoverRows(discoverRun, ids, true).catch(() => {});
}

async function renderDiscover() {
  const run = ++discoverRun;
  discoverOpen = true;
  restoreDiscoverPage = true;
  discoverScroll = loadDiscoverScroll();
  if (!discoverGenres.length) discoverGenres = await api('/api/genres').catch(() => []);
  if (run !== discoverRun || !discoverOpen) return;
  if (discoverRowsCache.length) drawDiscover();
  else if (document.getElementById('discover-rows')) {
    document.getElementById('discover-rows').innerHTML = '<p class="muted">Loading catalog…</p>';
  } else {
    view.innerHTML = discoverShellHtml('<p class="muted">Loading catalog…</p>');
    bindDiscoverFilters();
    bindSetupBanner();
  }
  const list = await api(`/api/discover/rows${discoverFilterQuery()}`);
  if (run !== discoverRun || !discoverOpen) return;
  discoverRowsCache = list.map((r) => (r.items ? r : { ...r, items: [], loading: true, progress: { label: 'Waiting…', done: 0, total: 0, matched: 0 } }));
  drawDiscover();
  await loadDiscoverRows(run, list.filter((r) => !r.items).map((r) => r.id), false);
  if (run !== discoverRun || !discoverOpen) return;
  const failed = discoverRowsCache.find((r) => r.error);
  if (failed && !discoverRowsCache.some((r) => r.items?.length)) {
    view.innerHTML = discoverShellHtml(`<p class="err">${esc(failed.error)}</p>`);
    bindDiscoverFilters();
    bindSetupBanner();
    return;
  }
  if (hideOwned || discoverFiltersActive()) await fillOwnedRows();
}

let listsCache = null;

async function renderLists() {
  view.innerHTML = `<h1>My lists</h1><p class="lead">Hardcover shelves for this account.</p><p class="muted">Loading lists…</p>`;
  listsCache = await api('/api/lists');
  drawLists();
}

function drawLists() {
  const rows = listsCache || [];
  view.innerHTML = `<h1>My lists</h1><p class="lead">Hardcover shelves for this account.</p>
    <div class="filters">${viewToggleHtml()}</div>` +
    (rows.length ? rowsHtml(rows) : '<p class="muted">No Hardcover shelves yet. Add a token in Settings.</p>');
  bindViewToggle(drawLists);
}

let searchCache = null;

async function renderSearch(q = '', genre = '') {
  view.innerHTML = `<h1>Search</h1><p class="lead">${q ? `Results for “${esc(q)}”` : 'Title, author, or ISBN.'}</p><div id="results"><p class="muted">${q || genre ? 'Searching…' : 'Type a title above.'}</p></div>`;
  if (!q && !genre) return;
  const [items, authors, series] = await Promise.all([
    api(`/api/search?q=${encodeURIComponent(q)}&genre=${encodeURIComponent(genre)}`),
    q ? api(`/api/authors?q=${encodeURIComponent(q)}`).catch(() => []) : [],
    q ? api(`/api/series?q=${encodeURIComponent(q)}`).catch(() => []) : [],
  ]);
  searchCache = { q, genre, items, authors, series };
  drawSearch();
}

function drawSearch() {
  const { q, items, authors, series } = searchCache || { q: '', items: [], authors: [], series: [] };
  view.innerHTML = `<h1>Search</h1><p class="lead">${q ? `Results for “${esc(q)}”` : 'Title, author, or ISBN.'}</p>
    <div class="filters">${viewToggleHtml()}</div><div id="results"></div>`;
  const authorHtml = authors.length ? `<h2>Authors</h2><div class="author-grid">${authors.map(authorCard).join('')}</div>` : '';
  const seriesHtml = series.length ? `<h2>Series</h2><div class="author-grid">${series.map(seriesCard).join('')}</div>` : '';
  document.getElementById('results').innerHTML = `${authorHtml}${seriesHtml}<h2>Books</h2>` + booksBlock(items, 'grid', '<p class="muted">No matches.</p>');
  bindViewToggle(drawSearch);
}

const authorIdOf = (author) => author.foreignId || author.id;
function authorCard(author) {
  return `<a class="author-card" href="#/author/${esc(authorIdOf(author))}">
    <img src="${esc(cover(author.image))}" alt="" onerror="this.src='/cover-placeholder.svg'">
    <div><strong>${esc(author.name)}</strong><div class="muted">${esc(author.booksCount || 0)} books</div></div>
  </a>`;
}
function seriesCard(series) {
  return `<a class="author-card" href="#/series/${esc(series.id)}">
    <img src="/cover-placeholder.svg" alt="">
    <div><strong>${esc(series.name)}</strong><div class="muted">${esc(series.author || '')}${series.booksCount ? ` · ${esc(series.booksCount)} books` : ''}</div></div>
  </a>`;
}

function bulkButtons(kind) {
  if (!can('request')) return '';
  return `<div class="actions">
    <button class="btn" data-bulk="ebook">Request all ebooks</button>
    <button class="btn secondary" data-bulk="audiobook">Request all audiobooks</button>
    <button class="btn secondary" data-bulk="both">Request both formats</button>
  </div>`;
}

async function renderAuthors(q = '') {
  const [watches, library] = await Promise.all([api('/api/watches'), api('/api/library?owned=1').catch(() => ({ owned: { authors: [], series: [] } }))]);
  const ownedAuthors = library.owned?.authors || [];
  const ownedSeries = library.owned?.series || [];
  view.innerHTML = `<h1>Authors</h1>
    <p class="lead">Request every book by an author, or watch for new books.</p>
    <div class="actions"><a class="btn secondary" href="#/setup">Library setup</a></div>
    <form class="search" id="author-search"><input id="author-q" type="search" placeholder="Search authors" value="${esc(q)}"></form>
    <h2>In your library</h2>
    ${ownedAuthors.length ? `<div class="author-grid">${ownedAuthors.map((a) => `<a class="author-card" href="${a.id ? `#/author/${esc(a.id)}` : '#/setup'}">
      <img src="/cover-placeholder.svg" alt="">
      <div><strong>${esc(a.name)}</strong><div class="muted">${esc(a.booksCount || 0)} book${a.booksCount === 1 ? '' : 's'} already owned</div></div>
    </a>`).join('')}</div>` : '<p class="muted">No owned authors recorded yet.</p>'}
    ${ownedSeries.length ? `<h2>Owned series</h2><div class="author-grid">${ownedSeries.map((s) => `<a class="author-card" href="${s.id ? `#/series/${esc(s.id)}` : '#/setup'}">
      <img src="/cover-placeholder.svg" alt="">
      <div><strong>${esc(s.name)}</strong><div class="muted">${esc(s.author || '')}${s.booksCount ? ` · ${esc(s.booksCount)} book${s.booksCount === 1 ? '' : 's'}` : ''}</div></div>
    </a>`).join('')}</div>` : ''}
    <h2>Watching for new books</h2>
    <div id="watch-list">${watches.map((w) => `<div class="author-card">
      <img src="/cover-placeholder.svg" alt="">
      <div><a class="series-link" href="#/${w.kind === 'series' || w.seriesId ? `series/${esc(w.seriesId)}` : `author/${esc(w.authorId)}`}"><strong>${esc(w.seriesName || w.authorName)}</strong></a>
      <div class="muted">${esc(w.kind === 'series' || w.seriesId ? 'series' : (w.mediaTypes || []).join(', '))} · ${esc(w.requestedBy?.username || '')}</div></div>
      <button class="btn secondary" data-unwatch="${esc(w.id)}">Stop</button>
    </div>`).join('') || '<p class="muted">No author watches yet.</p>'}</div>
    <h2>Search</h2><div id="author-results"><p class="muted">${q ? 'Searching…' : 'Search for an author.'}</p></div>`;
  document.getElementById('author-search').onsubmit = (e) => {
    e.preventDefault();
    location.hash = `#/authors?q=${encodeURIComponent(document.getElementById('author-q').value.trim())}`;
  };
  view.querySelectorAll('[data-unwatch]').forEach((b) => b.onclick = async () => {
    await api(`/api/watches/${b.dataset.unwatch}`, { method: 'DELETE' });
    renderAuthors(q);
  });
  if (!q) return;
  const authors = await api(`/api/authors?q=${encodeURIComponent(q)}`);
  document.getElementById('author-results').innerHTML = authors.length ? `<div class="author-grid">${authors.map(authorCard).join('')}</div>` : '<p class="muted">No authors found.</p>';
}

let authorCache = null;

async function renderAuthor(id) {
  view.innerHTML = `<p class="muted">Loading author…</p>`;
  authorCache = await api(`/api/author/${id}`);
  drawAuthor(id);
}

function drawAuthor(id) {
  const author = authorCache;
  view.innerHTML = `<div class="author-hero">
      <img src="${esc(cover(author.image))}" alt="" onerror="this.src='/cover-placeholder.svg'">
      <div>
        <h1>${esc(author.name)}</h1>
        <p class="muted">${esc(author.booksCount || author.books?.length || 0)} books</p>
        <p>${esc(author.overview || 'No biography.')}</p>
        ${bulkButtons('author')}
        ${can('request') ? `<div class="actions">
          ${author.watch ? `<button class="btn secondary" id="unwatch-btn">Stop watching for new books</button>` : `<button class="btn secondary" id="watch-ebook">Watch new ebooks</button><button class="btn secondary" id="watch-audio">Watch new audiobooks</button><button class="btn secondary" id="watch-both">Watch both formats</button>`}
        </div>` : ''}
      </div>
    </div>
    <div class="row-head"><h2>Books</h2><span class="count">${(author.books || []).length}</span></div>
    <div class="filters">${viewToggleHtml()}</div>
    ${booksBlock(author.books || [], 'grid', '<p class="muted">No books listed.</p>')}`;
  bindViewToggle(() => drawAuthor(id));
  view.querySelectorAll('[data-bulk]').forEach((b) => b.onclick = async () => {
    if (!confirm(`Request missing ${b.dataset.bulk === 'both' ? 'ebooks and audiobooks' : b.dataset.bulk + 's'} by ${author.name}? This can create many requests.`)) return;
    b.disabled = true;
    try {
      const r = await api('/api/requests/author', { method: 'POST', body: { authorId: id, mediaType: b.dataset.bulk } });
      alert(`Requested ${r.created}. Skipped ${r.skipped} already requested or available.`);
      await renderAuthor(id);
    } catch (err) { alert(err.message); b.disabled = false; }
  });
  const watch = async (mediaType) => {
    await api('/api/watches', { method: 'POST', body: { authorId: id, mediaType } });
    await renderAuthor(id);
  };
  const watchEbook = document.getElementById('watch-ebook');
  if (watchEbook) watchEbook.onclick = () => watch('ebook');
  const watchAudio = document.getElementById('watch-audio');
  if (watchAudio) watchAudio.onclick = () => watch('audiobook');
  const watchBoth = document.getElementById('watch-both');
  if (watchBoth) watchBoth.onclick = () => watch('both');
  const unwatchBtn = document.getElementById('unwatch-btn');
  if (unwatchBtn) unwatchBtn.onclick = async () => {
    await api(`/api/watches/${author.watch.id}`, { method: 'DELETE' });
    await renderAuthor(id);
  };
}

let seriesCache = null;

async function renderSeries(id) {
  view.innerHTML = `<p class="muted">Loading series…</p>`;
  seriesCache = await api(`/api/series/${id}`);
  drawSeries(id);
}

function drawSeries(id) {
  const series = seriesCache;
  view.innerHTML = `<h1>${esc(series.name)}</h1>
    <p class="lead">${series.authorId ? `<a class="series-link" href="#/author/${esc(series.authorId)}">${esc(series.author)}</a>` : esc(series.author || '')}${series.booksCount ? ` · ${esc(series.books.length)} books` : ''}</p>
    <p>${esc(series.overview || '')}</p>
    ${bulkButtons('series')}
    ${can('request') ? `<div class="actions">${series.watch ? `<button class="btn secondary" id="unwatch-btn">Stop watching for new books</button>` : `<button class="btn secondary" id="watch-series">Watch new books</button>`}</div>` : ''}
    <div class="filters">${viewToggleHtml()}</div>
    ${booksBlock(series.books || [], 'grid', '<p class="muted">No books listed.</p>')}`;
  bindViewToggle(() => drawSeries(id));
  const watchBtn = document.getElementById('watch-series');
  if (watchBtn) watchBtn.onclick = async () => {
    await api('/api/watches', { method: 'POST', body: { seriesId: id, mediaType: 'ebook' } });
    await renderSeries(id);
  };
  const unwatchBtn = document.getElementById('unwatch-btn');
  if (unwatchBtn) unwatchBtn.onclick = async () => {
    await api(`/api/watches/${series.watch.id}`, { method: 'DELETE' });
    await renderSeries(id);
  };
  view.querySelectorAll('[data-bulk]').forEach((b) => b.onclick = async () => {
    if (!confirm(`Request missing ${b.dataset.bulk === 'both' ? 'ebooks and audiobooks' : b.dataset.bulk + 's'} in ${series.name}?`)) return;
    b.disabled = true;
    try {
      const r = await api('/api/requests/series', { method: 'POST', body: { seriesId: id, mediaType: b.dataset.bulk } });
      alert(`Requested ${r.created}. Skipped ${r.skipped} already requested or available.`);
      await renderSeries(id);
    } catch (err) { alert(err.message); b.disabled = false; }
  });
}

async function renderBook(id, editionFromHash = '', mediaFromHash = 'ebook') {
  view.innerHTML = `<p class="muted">Loading book…</p>`;
  const mediaType = mediaFromHash === 'audiobook' ? 'audiobook' : 'ebook';
  const qs = new URLSearchParams();
  if (editionFromHash) qs.set('edition', editionFromHash);
  qs.set('media', mediaType);
  const book = await api(`/api/book/${id}?${qs}`);
  let editionId = editionFromHash || book.editionId || book.request?.book?.editionId || '';
  const req = book.requests?.[mediaType] || book.request;
  const lib = book.library?.[mediaType];
  const draw = () => {
    const bookQs = (media) => {
      const next = new URLSearchParams();
      if (editionId) next.set('edition', editionId);
      next.set('media', media);
      return `#/book/${id}?${next}`;
    };
    view.innerHTML = `<div class="book">
      <div class="book-hero">
        <img class="cover" src="${esc(cover(book.cover))}" alt="" onerror="this.src='/cover-placeholder.svg'">
        <div>
          <div class="chips">${badge(lib || req?.status, req?.progress)}${book.language ? `<span class="badge">${esc(book.language)}</span>` : ''}${book.year ? `<span class="badge">${esc(book.year)}</span>` : ''}${book.library?.ebook?.state === 'available' ? '<span class="badge available">ebook</span>' : ''}${book.library?.audiobook?.state === 'available' ? '<span class="badge available">audio</span>' : ''}</div>
          <h1>${esc(book.title)}</h1>
          ${book.series?.title ? `<p class="facts">${book.series.id ? `<a class="series-link" href="#/series/${esc(book.series.id)}">${esc(book.series.title)}</a>` : esc(book.series.title)}${book.series.seq ? `, Book ${esc(book.series.seq)}` : ''}</p>` : ''}
          <p class="facts">by ${(book.authors || []).map((name, i) => book.authorIds?.[i] ? `<a class="series-link" href="#/author/${esc(book.authorIds[i])}">${esc(name)}</a>` : esc(name)).join(', ') || 'Unknown'}${book.pages ? ` · ${esc(book.pages)} pages` : ''}${book.year ? ` · ${esc(book.year)}` : ''}</p>
          ${hardcoverBookUrl(book) ? `<p class="facts"><a class="series-link" href="${esc(hardcoverBookUrl(book))}" target="_blank" rel="noopener noreferrer">View on Hardcover</a></p>` : ''}
          <div class="format-pick">
            <button type="button" data-media="ebook" class="${mediaType === 'ebook' ? 'active' : ''}">Ebook</button>
            <button type="button" data-media="audiobook" class="${mediaType === 'audiobook' ? 'active' : ''}">Audiobook</button>
          </div>
          ${req?.requestedBy ? `<p class="muted">Requested by ${esc(req.requestedBy.username)} · ${esc(ago(req.createdAt))}</p>` : ''}
          ${req?.message ? `<p class="err">${esc(ERRORS[req.message.code] || req.message.code || '')}</p>` : ''}
          <div class="actions">
            ${lib?.state !== 'available' && (!req || ['declined', 'failed', 'not_found'].includes(req.status)) && can('request') ? `<button class="btn" id="request-btn">Request ${mediaLabel(mediaType).toLowerCase()}</button>` : ''}
            ${can('manageRequests') && req?.status === 'pending' ? `<button class="btn ok" id="approve-btn">Approve</button><button class="btn secondary" id="decline-btn">Decline</button>` : ''}
            ${can('manageRequests') && !config.chaptarr ? `<button class="btn secondary" id="releases-btn">View ${mediaLabel(mediaType).toLowerCase()} releases</button>` : ''}
            ${can('request') && book.series?.id ? `<button class="btn secondary" id="series-btn">Request series</button>` : ''}
            ${can('request') && book.authorIds?.[0] ? `<a class="btn secondary" href="#/author/${esc(book.authorIds[0])}">Author books</a>` : ''}
          </div>
        </div>
      </div>
      <div>
        <h2>Description</h2>
        <p>${esc(book.description || 'No description.')}</p>
        <h2>Editions</h2>
        <div class="editions">${(book.editions || []).map((ed) => `<div class="edition ${ed.id === editionId ? 'active' : ''}" data-ed="${esc(ed.id)}">
          <div><strong>${esc(ed.title)}</strong><div class="muted">${esc([ed.language, ed.format, ed.publisher, ed.year, ed.isbn].filter(Boolean).join(' · '))}</div></div>
          ${ed.ebook ? '<span class="badge available">ebook</span>' : ''}${ed.audiobook ? '<span class="badge available">audio</span>' : ''}
        </div>`).join('') || '<p class="muted">No editions listed.</p>'}</div>
        <div id="releases"></div>
      </div>
      <aside class="meta-card">
        <div><span>Series</span><strong>${book.series?.id ? `<a class="series-link" href="#/series/${esc(book.series.id)}">${esc(book.series.title)}</a>` : esc(book.series?.title || '—')}</strong></div>
        <div><span>Author</span><strong>${book.authorIds?.[0] ? `<a class="series-link" href="#/author/${esc(book.authorIds[0])}">${esc((book.authors || []).join(', ') || '—')}</a>` : esc((book.authors || []).join(', ') || '—')}</strong></div>
        <div><span>Pages</span><strong>${esc(book.pages || '—')}</strong></div>
        <div><span>Released</span><strong>${esc(book.year || '—')}</strong></div>
        <div><span>ISBN</span><strong>${esc(book.isbn || '—')}</strong></div>
        <div><span>Rating</span><strong>${book.rating ? `★ ${Number(book.rating).toFixed(1)}` : '—'}</strong></div>
        ${hardcoverBookUrl(book) ? `<div><span>Hardcover</span><strong><a class="series-link" href="${esc(hardcoverBookUrl(book))}" target="_blank" rel="noopener noreferrer">Open book page</a></strong></div>` : ''}
      </aside>
    </div>`;
    view.querySelectorAll('[data-media]').forEach((el) => el.onclick = () => { location.hash = bookQs(el.dataset.media); });
    view.querySelectorAll('.edition').forEach((el) => el.onclick = () => {
      const next = new URLSearchParams();
      next.set('edition', el.dataset.ed);
      next.set('media', mediaType);
      location.hash = `#/book/${id}?${next}`;
    });
    const reqBtn = document.getElementById('request-btn');
    if (reqBtn) reqBtn.onclick = async () => {
      reqBtn.disabled = true;
      try { await api('/api/requests', { method: 'POST', body: { bookId: id, editionId, mediaType } }); await renderBook(id, editionId, mediaType); }
      catch (err) { alert(err.message); reqBtn.disabled = false; }
    };
    const approveBtn = document.getElementById('approve-btn');
    if (approveBtn) approveBtn.onclick = async () => { await api(`/api/requests/${req.id}/approve`, { method: 'POST', body: {} }); await renderBook(id, editionId, mediaType); };
    const declineBtn = document.getElementById('decline-btn');
    if (declineBtn) declineBtn.onclick = async () => { await api(`/api/requests/${req.id}/decline`, { method: 'POST', body: {} }); await renderBook(id, editionId, mediaType); };
    const relBtn = document.getElementById('releases-btn');
    if (relBtn) relBtn.onclick = () => showReleases(id, mediaType);
    const seriesBtn = document.getElementById('series-btn');
    if (seriesBtn) seriesBtn.onclick = async () => {
      if (!confirm(`Request every missing ${mediaLabel(mediaType).toLowerCase()} in ${book.series.title}?`)) return;
      seriesBtn.disabled = true;
      try {
        const r = await api('/api/requests/series', { method: 'POST', body: { seriesId: book.series.id, mediaType } });
        alert(`Requested ${r.created}. Skipped ${r.skipped} already requested or available.`);
        await renderBook(id, editionId, mediaType);
      } catch (err) { alert(err.message); seriesBtn.disabled = false; }
    };
  };
  draw();
}

async function showReleases(id, mediaType = 'ebook') {
  const box = document.getElementById('releases');
  box.innerHTML = '<p class="muted">Searching indexers…</p>';
  try {
    const rel = await api(`/api/book/${id}/releases?media=${encodeURIComponent(mediaType)}`);
    box.innerHTML = `<h2>${mediaLabel(mediaType)} releases</h2>` + (rel.map((r) => `<div class="panel release">
      <strong>${esc(r.title)}</strong>
      <div class="muted">${esc(r.indexer)} · ${esc(r.protocol)} · score ${r.score} · ${r.format || 'unknown format'} ${r.ok ? '· automatic pick' : ''}</div>
      <div class="muted">${esc([...(r.plus || []), ...(r.minus || [])].join(', '))}</div>
      <button class="btn secondary" data-guid="${esc(r.guid)}">Download</button>
    </div>`).join('') || '<p class="muted">No releases found.</p>');
    box.querySelectorAll('[data-guid]').forEach((b) => b.onclick = async () => {
      await api(`/api/book/${id}/download`, { method: 'POST', body: { guid: b.dataset.guid, mediaType } });
      location.hash = '#/requests';
    });
  } catch (err) { box.innerHTML = `<p class="err">${esc(err.message)}</p>`; }
}

function requestBucket(r) {
  if (r.status === 'pending') return 'pending';
  if (['searching', 'downloading', 'processing'].includes(r.status)) return 'progress';
  if (r.status === 'available') return 'available';
  if (['not_found', 'failed', 'declined'].includes(r.status)) return 'problems';
  return 'all';
}

async function renderRequests() {
  const list = await api('/api/requests');
  const pending = list.filter((r) => r.status === 'pending').length;
  const count = document.getElementById('pending-count');
  count.hidden = !pending;
  count.textContent = pending;
  const mine = list.filter((r) => r.requestedBy?.id === status.user.id);
  const counts = {
    all: list.length,
    pending: list.filter((r) => requestBucket(r) === 'pending').length,
    progress: list.filter((r) => requestBucket(r) === 'progress').length,
    available: list.filter((r) => requestBucket(r) === 'available').length,
    problems: list.filter((r) => requestBucket(r) === 'problems').length,
    mine: mine.length,
  };
  const shown = list.filter((r) => requestFilter === 'all' || (requestFilter === 'mine' ? r.requestedBy?.id === status.user.id : requestBucket(r) === requestFilter));
  view.innerHTML = `<h1>Requests</h1>
    <div class="filters">
      ${[['all', 'All'], ['pending', 'Pending'], ['progress', 'In progress'], ['available', 'Available'], ['problems', 'Problems'], ['mine', 'Mine']].map(([id, label]) =>
        `<button type="button" data-filter="${id}" class="${requestFilter === id ? 'active' : ''}">${label} ${counts[id]}</button>`).join('')}
    </div>
    <div class="actions"><a class="btn secondary" href="#/manual">Manual request</a></div>
    ${shown.map((r) => `<div class="req">
      <img src="${esc(cover(r.book?.cover))}" alt="" onerror="this.src='/cover-placeholder.svg'">
      <div>
        <strong>${esc(r.book?.title)}</strong>
        <div class="muted">${esc((r.book?.authors || []).join(', '))} · ${esc(mediaLabel(r.mediaType))}</div>
        <div class="muted">${esc(r.requestedBy?.username || '')} · ${esc(ago(r.createdAt))}${r.release ? ` · ${esc(r.release.title)}` : ''}</div>
      </div>
      <div class="side">
        ${badge(r.status, r.progress)}
        <div class="actions">
          ${can('manageRequests') && r.status === 'pending' ? `<button class="btn ok" data-approve="${r.id}">Approve</button><button class="btn secondary" data-decline="${r.id}">Decline</button>` : ''}
          ${can('manageRequests') && ['not_found', 'failed'].includes(r.status) ? `<button class="btn secondary" data-retry="${r.id}">Search again</button>` : ''}
          <button class="btn secondary" data-del="${r.id}">Delete</button>
        </div>
      </div>
    </div>`).join('') || '<p class="muted">No requests yet.</p>'}`;
  view.querySelectorAll('[data-filter]').forEach((b) => b.onclick = () => { requestFilter = b.dataset.filter; renderRequests(); });
  view.querySelectorAll('[data-approve]').forEach((b) => b.onclick = async () => { await api(`/api/requests/${b.dataset.approve}/approve`, { method: 'POST', body: {} }); renderRequests(); });
  view.querySelectorAll('[data-decline]').forEach((b) => b.onclick = async () => { await api(`/api/requests/${b.dataset.decline}/decline`, { method: 'POST', body: {} }); renderRequests(); });
  view.querySelectorAll('[data-retry]').forEach((b) => b.onclick = async () => { await api(`/api/requests/${b.dataset.retry}/retry`, { method: 'POST', body: {} }); renderRequests(); });
  view.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => { await api(`/api/requests/${b.dataset.del}`, { method: 'DELETE' }); renderRequests(); });
}

async function renderManual() {
  view.innerHTML = `<h1>Manual request</h1><p class="lead">For a book the catalog does not list, or a specific ISBN.</p>
    <form class="panel" id="manual-form">
      <div class="two"><div><label>Title</label><input name="title" required></div><div><label>Author</label><input name="author"></div></div>
      <div class="two"><div><label>ISBN</label><input name="isbn"></div><div><label>Search term</label><input name="q" placeholder="Optional indexer query"></div></div>
      <label>Format</label><select name="mediaType"><option value="ebook">Ebook</option><option value="audiobook">Audiobook</option></select>
      <div class="actions"><button class="btn" type="submit">Request</button>${can('manageRequests') && !config.chaptarr ? '<button class="btn secondary" type="button" id="manual-search">Search releases</button>' : ''}</div>
    </form><div id="manual-rel"></div>`;
  document.getElementById('manual-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await api('/api/requests/manual', { method: 'POST', body: { title: fd.get('title'), author: fd.get('author'), isbn: fd.get('isbn'), mediaType: fd.get('mediaType') } });
    location.hash = '#/requests';
  };
  const searchBtn = document.getElementById('manual-search');
  if (searchBtn) searchBtn.onclick = async () => {
    const fd = new FormData(document.getElementById('manual-form'));
    const rel = await api('/api/requests/manual/search', { method: 'POST', body: { title: fd.get('title'), author: fd.get('author'), isbn: fd.get('isbn'), q: fd.get('q'), mediaType: fd.get('mediaType') } });
    document.getElementById('manual-rel').innerHTML = rel.map((r) => `<div class="panel release"><strong>${esc(r.title)}</strong><div class="muted">${esc(r.indexer)} · score ${r.score}</div></div>`).join('') || '<p class="muted">No releases.</p>';
  };
}

async function renderUsers() {
  const users = await api('/api/users');
  view.innerHTML = `<h1>Users</h1>
    <form class="panel" id="user-form"><h2>Add a user</h2>
      <div class="two"><div><label>Username</label><input name="username" required></div><div><label>Password</label><input name="password" type="password" required></div></div>
      <div class="actions"><button class="btn" type="submit">Add user</button></div>
    </form>
    ${users.map((u) => `<div class="user-card">
      <div class="avatar">${esc((u.username || '?').slice(0, 1).toUpperCase())}</div>
      <div>
        <strong>${esc(u.username)}</strong> ${u.owner ? '<span class="badge">Owner</span>' : `<span class="badge">${esc(u.role)}</span>`}
        <div class="muted">Local user · Last sign-in: ${esc(u.lastLogin ? ago(u.lastLogin) : 'never')}</div>
        <div>${u.permissions?.request ? '<span class="perm">Request books</span>' : ''}${u.permissions?.autoApprove ? '<span class="perm">Auto-approve</span>' : ''}${u.permissions?.manageRequests ? '<span class="perm">Manage requests</span>' : ''}</div>
      </div>
      <div>
        <div class="muted">${u.requestCount || 0} Requests</div>
        ${u.owner ? '' : `<button class="btn secondary" data-admin="${u.id}">${u.role === 'admin' ? 'Make user' : 'Make admin'}</button>`}
      </div>
    </div>`).join('')}`;
  document.getElementById('user-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await api('/api/users', { method: 'POST', body: { username: fd.get('username'), password: fd.get('password') } });
    renderUsers();
  };
  view.querySelectorAll('[data-admin]').forEach((b) => b.onclick = async () => {
    const u = users.find((x) => x.id === b.dataset.admin);
    await api(`/api/users/${u.id}`, { method: 'PUT', body: { role: u.role === 'admin' ? 'user' : 'admin' } });
    renderUsers();
  });
}

function field(name, label, value, type = 'text') {
  return `<label>${label}</label><input name="${name}" type="${type}" value="${esc(value || '')}">`;
}

async function renderSettings() {
  const s = await api('/api/settings');
  const tabs = [['general', 'General'], ['hardcover', 'Hardcover'], ['chaptarr', 'Chaptarr'], ['downloads', 'Download clients'], ['indexers', 'Indexers'], ['notifications', 'Notifications'], ['about', 'About']];
  const ch = s.chaptarr || {};
  const profileOptions = (list, selected, type) => (list || []).filter((p) => !type || String(p.profileType) === String(type) || p.profileType === type).map((p) => `<option value="${p.id}" ${Number(selected) === Number(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  const rootOptions = (list, selected) => (list || []).map((f) => `<option value="${esc(f.path)}" ${f.path === selected ? 'selected' : ''}>${esc(f.name || f.path)}</option>`).join('');
  view.innerHTML = `<h1>Settings</h1>
    <div class="tabs">${tabs.map(([id, label]) => `<button type="button" data-tab="${id}" class="${settingsTab === id ? 'active' : ''}">${label}</button>`).join('')}</div>
    <form id="settings-form">
      <div class="panel" data-pane="general" ${settingsTab === 'general' ? '' : 'hidden'}><h2>General</h2>
        ${field('appUrl', 'Leafarr address', s.general.appUrl, 'url')}
        ${field('contentLanguage', 'Preferred language', s.general.contentLanguage)}
        ${field('retryHours', 'Search again every (hours)', s.general.retryHours, 'number')}
        ${field('stallHours', 'Stall after (hours)', s.general.stallHours, 'number')}
        <label>Discover genres</label><input name="discoverGenres" type="text" value="${esc((s.general.discoverGenres || []).join(', '))}">
        <label>Folder template</label><input name="folderTemplate" type="text" value="${esc(s.library.folderTemplate)}">
        <p class="muted">Ebook folder: ${esc(s.libraryDir)}</p>
        <p class="muted">Audiobook folder: ${esc(s.audiobookDir)}</p>
        <div class="actions"><a class="btn secondary" href="#/setup">Open library setup</a></div>
      </div>
      <div class="panel" data-pane="hardcover" ${settingsTab === 'hardcover' ? '' : 'hidden'}><h2>Hardcover</h2>
        <label class="check"><input type="checkbox" name="hardcoverOn" ${s.hardcover?.enabled ? 'checked' : ''}> Use Hardcover for search and Discover</label>
        ${field('hardcoverToken', s.hardcover?.hasApiToken ? 'API token (leave blank to keep)' : 'API token', '')}
        <button class="btn secondary" type="button" id="test-hardcover">Test</button> <span id="hardcover-test"></span>
      </div>
      <div class="panel" data-pane="chaptarr" ${settingsTab === 'chaptarr' ? '' : 'hidden'}><h2>Chaptarr</h2>
        <label class="check"><input type="checkbox" name="chaptarrOn" ${ch.enabled ? 'checked' : ''}> Send approved requests to Chaptarr</label>
        ${field('chaptarrUrl', 'Address', ch.url, 'url')}
        ${field('chaptarrKey', ch.hasApiKey ? 'API key (leave blank to keep)' : 'API key', '')}
        <label>Ebook folder</label><select name="chaptarrEbookRoot"><option value="${esc(ch.ebookRoot || '')}">${esc(ch.ebookRoot || 'Detect on test')}</option></select>
        <label>Audiobook folder</label><select name="chaptarrAudioRoot"><option value="${esc(ch.audiobookRoot || '')}">${esc(ch.audiobookRoot || 'Detect on test')}</option></select>
        <label>Ebook quality profile</label><select name="chaptarrEbookQuality"><option value="${esc(ch.ebookQualityProfileId || '')}">${esc(ch.ebookQualityProfileId || 'Detect on test')}</option></select>
        <label>Audiobook quality profile</label><select name="chaptarrAudioQuality"><option value="${esc(ch.audiobookQualityProfileId || '')}">${esc(ch.audiobookQualityProfileId || 'Detect on test')}</option></select>
        <label>Ebook metadata profile</label><select name="chaptarrEbookMeta"><option value="${esc(ch.ebookMetadataProfileId || '')}">${esc(ch.ebookMetadataProfileId || 'Detect on test')}</option></select>
        <label>Audiobook metadata profile</label><select name="chaptarrAudioMeta"><option value="${esc(ch.audiobookMetadataProfileId || '')}">${esc(ch.audiobookMetadataProfileId || 'Detect on test')}</option></select>
        <p class="muted">Chaptarr searches, downloads, and imports the requested format. Download clients and indexers stay available when Chaptarr is off.</p>
        <button class="btn secondary" type="button" id="test-chaptarr">Test</button> <span id="chaptarr-test"></span>
      </div>
      <div data-pane="downloads" ${settingsTab === 'downloads' ? '' : 'hidden'}>
        <div class="panel"><h2>SABnzbd</h2>
          <label class="check"><input type="checkbox" name="sabOn" ${s.sab.enabled ? 'checked' : ''}> Enabled</label>
          ${field('sabUrl', 'Address', s.sab.url, 'url')}
          ${field('sabKey', s.sab.hasApiKey ? 'API key (leave blank to keep)' : 'API key', '')}
          ${field('sabCat', 'Category', s.sab.category)}
          ${field('sabFrom', 'Remote path', s.sab.pathFrom)}
          ${field('sabTo', 'Leafarr path', s.sab.pathTo)}
        </div>
        <div class="panel"><h2>qBittorrent</h2>
          <label class="check"><input type="checkbox" name="qbitOn" ${s.qbit.enabled ? 'checked' : ''}> Enabled</label>
          ${field('qbitUrl', 'Address', s.qbit.url, 'url')}
          ${field('qbitUser', 'Username', s.qbit.username)}
          ${field('qbitPass', s.qbit.hasPassword ? 'Password (leave blank to keep)' : 'Password', '', 'password')}
          ${field('qbitCat', 'Category', s.qbit.category)}
          ${field('qbitFrom', 'Remote path', s.qbit.pathFrom)}
          ${field('qbitTo', 'Leafarr path', s.qbit.pathTo)}
        </div>
        <div class="panel"><h2>NZBGet</h2>
          <label class="check"><input type="checkbox" name="nzbOn" ${s.nzbget.enabled ? 'checked' : ''}> Enabled</label>
          ${field('nzbUrl', 'Address', s.nzbget.url, 'url')}
          ${field('nzbUser', 'Username', s.nzbget.username)}
          ${field('nzbPass', s.nzbget.hasPassword ? 'Password (leave blank to keep)' : 'Password', '', 'password')}
        </div>
        <div class="panel"><h2>Transmission</h2>
          <label class="check"><input type="checkbox" name="trOn" ${s.transmission.enabled ? 'checked' : ''}> Enabled</label>
          ${field('trUrl', 'Address', s.transmission.url, 'url')}
          ${field('trUser', 'Username', s.transmission.username)}
          ${field('trPass', s.transmission.hasPassword ? 'Password (leave blank to keep)' : 'Password', '', 'password')}
        </div>
      </div>
      <div data-pane="indexers" ${settingsTab === 'indexers' ? '' : 'hidden'}>
        <div class="panel"><h2>Prowlarr</h2>
          <label class="check"><input type="checkbox" name="prowlarrOn" ${s.prowlarr.enabled ? 'checked' : ''}> Enabled</label>
          ${field('prowlarrUrl', 'Address', s.prowlarr.url, 'url')}
          ${field('prowlarrKey', s.prowlarr.hasApiKey ? 'API key (leave blank to keep)' : 'API key', '')}
          ${field('prowlarrCats', 'Ebook categories', s.prowlarr.categories)}
          ${field('prowlarrAudioCats', 'Audiobook categories', s.prowlarr.audioCategories || '3030,3000')}
          <p class="muted">Comma-separated. 7020 = ebooks, 3030 = audiobooks in the Newznab standard.</p>
          <button class="btn secondary" type="button" id="test-prowlarr">Test</button>
        </div>
        <div class="panel"><h2>Newznab indexer</h2>
          ${field('ixName', 'Name', s.indexers[0]?.name || '')}
          ${field('ixUrl', 'Newznab URL', s.indexers[0]?.url || '', 'url')}
          ${field('ixKey', s.indexers[0]?.hasApiKey ? 'API key (leave blank to keep)' : 'API key', '')}
          ${field('ixCat', 'Ebook categories', s.indexers[0]?.categories || '7020')}
          ${field('ixAudioCat', 'Audiobook categories', s.indexers[0]?.audioCategories || '3030,3000')}
        </div>
      </div>
      <div class="panel" data-pane="notifications" ${settingsTab === 'notifications' ? '' : 'hidden'}><h2>Notifications</h2>
        <label class="check"><input type="checkbox" name="discordOn" ${s.notifications.discord.enabled ? 'checked' : ''}> Discord</label>
        ${field('discordHook', s.notifications.discord.hasWebhook ? 'Webhook (leave blank to keep)' : 'Webhook', '', 'url')}
        <label class="check"><input type="checkbox" name="ntfyOn" ${s.notifications.ntfy.enabled ? 'checked' : ''}> ntfy</label>
        ${field('ntfyTopic', 'Topic', s.notifications.ntfy.topic)}
      </div>
      <div class="panel" data-pane="about" ${settingsTab === 'about' ? '' : 'hidden'}><h2>About</h2>
        <p>Leafarr ${esc(status.version)} requests ebooks and audiobooks.</p>
        <p class="muted">Ebook folder: ${esc(s.libraryDir)}</p>
        <p class="muted">Audiobook folder: ${esc(s.audiobookDir)}</p>
        <div class="actions"><a class="btn secondary" href="#/setup">Open library setup</a></div>
        <h2>Log</h2><pre id="log" class="muted" style="white-space:pre-wrap"></pre>
      </div>
      <div class="actions"><button class="btn" type="submit">Save changes</button></div>
      <div id="settings-msg"></div>
    </form>`;
  view.querySelectorAll('[data-tab]').forEach((b) => b.onclick = () => { settingsTab = b.dataset.tab; renderSettings(); });
  document.getElementById('settings-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = {
      general: {
        appUrl: fd.get('appUrl'), contentLanguage: fd.get('contentLanguage'),
        retryHours: Number(fd.get('retryHours')), stallHours: Number(fd.get('stallHours')),
        discoverGenres: String(fd.get('discoverGenres') || '').split(/[;,]/).map((x) => x.trim()).filter(Boolean),
      },
      library: { folderTemplate: fd.get('folderTemplate') },
      hardcover: { enabled: !!fd.get('hardcoverOn'), apiToken: fd.get('hardcoverToken') },
      chaptarr: {
        enabled: !!fd.get('chaptarrOn'), url: fd.get('chaptarrUrl'), apiKey: fd.get('chaptarrKey'),
        ebookRoot: fd.get('chaptarrEbookRoot'), audiobookRoot: fd.get('chaptarrAudioRoot'),
        ebookQualityProfileId: Number(fd.get('chaptarrEbookQuality')) || 0,
        audiobookQualityProfileId: Number(fd.get('chaptarrAudioQuality')) || 0,
        ebookMetadataProfileId: Number(fd.get('chaptarrEbookMeta')) || 0,
        audiobookMetadataProfileId: Number(fd.get('chaptarrAudioMeta')) || 0,
      },
      prowlarr: { enabled: !!fd.get('prowlarrOn'), url: fd.get('prowlarrUrl'), apiKey: fd.get('prowlarrKey'), categories: fd.get('prowlarrCats'), audioCategories: fd.get('prowlarrAudioCats') },
      sab: { enabled: !!fd.get('sabOn'), url: fd.get('sabUrl'), apiKey: fd.get('sabKey'), category: fd.get('sabCat'), pathFrom: fd.get('sabFrom'), pathTo: fd.get('sabTo') },
      qbit: { enabled: !!fd.get('qbitOn'), url: fd.get('qbitUrl'), username: fd.get('qbitUser'), password: fd.get('qbitPass'), category: fd.get('qbitCat'), pathFrom: fd.get('qbitFrom'), pathTo: fd.get('qbitTo') },
      nzbget: { enabled: !!fd.get('nzbOn'), url: fd.get('nzbUrl'), username: fd.get('nzbUser'), password: fd.get('nzbPass') },
      transmission: { enabled: !!fd.get('trOn'), url: fd.get('trUrl'), username: fd.get('trUser'), password: fd.get('trPass') },
      indexers: fd.get('ixUrl') ? [{ id: s.indexers[0]?.id, name: fd.get('ixName') || 'Indexer', url: fd.get('ixUrl'), apiKey: fd.get('ixKey'), categories: fd.get('ixCat'), audioCategories: fd.get('ixAudioCat'), enabled: true }] : [],
      notifications: {
        discord: { enabled: !!fd.get('discordOn'), webhook: fd.get('discordHook') },
        ntfy: { enabled: !!fd.get('ntfyOn'), topic: fd.get('ntfyTopic') },
      },
    };
    try {
      await api('/api/settings', { method: 'PUT', body });
      document.getElementById('settings-msg').innerHTML = '<p class="ok">Saved.</p>';
    } catch (err) { document.getElementById('settings-msg').innerHTML = `<p class="err">${esc(err.message)}</p>`; }
  };
  const testHc = document.getElementById('test-hardcover');
  if (testHc) testHc.onclick = async () => {
    const fd = new FormData(document.getElementById('settings-form'));
    try {
      const r = await api('/api/settings/test/hardcover', { method: 'POST', body: { apiToken: fd.get('hardcoverToken') } });
      document.getElementById('hardcover-test').textContent = r.username ? `Signed in as ${r.username}` : 'Connected';
    } catch (err) { document.getElementById('hardcover-test').textContent = err.message; }
  };
  const fillChaptarr = (r) => {
    const setOpts = (name, html) => { const el = document.querySelector(`[name="${name}"]`); if (el) el.innerHTML = html; };
    setOpts('chaptarrEbookRoot', rootOptions(r.roots, ch.ebookRoot || r.defaults?.ebookRoot));
    setOpts('chaptarrAudioRoot', rootOptions(r.roots, ch.audiobookRoot || r.defaults?.audiobookRoot));
    setOpts('chaptarrEbookQuality', profileOptions(r.qualityProfiles, ch.ebookQualityProfileId || r.defaults?.ebookQualityProfileId, 'ebook'));
    setOpts('chaptarrAudioQuality', profileOptions(r.qualityProfiles, ch.audiobookQualityProfileId || r.defaults?.audiobookQualityProfileId, 'audiobook'));
    setOpts('chaptarrEbookMeta', profileOptions(r.metadataProfiles, ch.ebookMetadataProfileId || r.defaults?.ebookMetadataProfileId, 2));
    setOpts('chaptarrAudioMeta', profileOptions(r.metadataProfiles, ch.audiobookMetadataProfileId || r.defaults?.audiobookMetadataProfileId, 1));
  };
  const testCh = document.getElementById('test-chaptarr');
  if (testCh) testCh.onclick = async () => {
    const fd = new FormData(document.getElementById('settings-form'));
    try {
      const r = await api('/api/settings/test/chaptarr', { method: 'POST', body: { url: fd.get('chaptarrUrl'), apiKey: fd.get('chaptarrKey') } });
      fillChaptarr(r);
      document.getElementById('chaptarr-test').textContent = `${r.appName || 'Chaptarr'} ${r.version || ''}`.trim();
    } catch (err) { document.getElementById('chaptarr-test').textContent = err.message; }
  };
  if (ch.url && ch.hasApiKey) {
    api('/api/settings/test/chaptarr', { method: 'POST', body: { url: ch.url, apiKey: '' } }).then(fillChaptarr).catch(() => {});
  }
  const testPr = document.getElementById('test-prowlarr');
  if (testPr) testPr.onclick = async () => {
    const fd = new FormData(document.getElementById('settings-form'));
    try { const r = await api('/api/settings/test/prowlarr', { method: 'POST', body: { url: fd.get('prowlarrUrl'), apiKey: fd.get('prowlarrKey') } }); alert(`Prowlarr ${r.version}`); }
    catch (err) { alert(err.message); }
  };
  const logEl = document.getElementById('log');
  if (logEl) {
    const logs = await api('/api/logs').catch(() => ({ entries: [] }));
    logEl.textContent = (logs.entries || []).map((e) => `${e.at} ${e.level} ${e.text}`).join('\n') || 'No log entries yet.';
  }
}

function renderMore() {
  view.innerHTML = `<h1>More</h1><div class="actions">
    <a class="btn secondary" href="#/lists">My lists</a>
    <a class="btn secondary" href="#/authors">Authors</a>
    <a class="btn secondary" href="#/setup">Library setup</a>
    <a class="btn secondary" href="#/manual">Manual request</a>
    ${status.user?.role === 'admin' ? '<a class="btn secondary" href="#/users">Users</a><a class="btn secondary" href="#/settings">Settings</a>' : ''}
    <button class="btn" id="more-out">Sign out</button>
  </div>`;
  document.getElementById('more-out').onclick = doLogout;
}

const WIZARD_STEPS = ['Scan library', 'Authors and series', 'Add or monitor', 'Finish'];
let wizardStep = 0;
let wizardScan = null;
let wizardPicks = { authors: {}, series: {} };

function wizardKey(kind, item, index) {
  return item.key ? `${kind}:${item.key}` : item.id || `${kind}:${item.name}:${index}`;
}

function wizardStepsHtml() {
  return `<div class="wizard-steps">${WIZARD_STEPS.map((label, i) =>
    `<span class="${i === wizardStep ? 'active' : i < wizardStep ? 'done' : ''}">${i + 1}. ${esc(label)}</span>`).join('')}</div>`;
}

function pickRow(kind, item, index) {
  const key = wizardKey(kind, item, index);
  const pick = wizardPicks[kind][key] || { add: !item.alreadyAdded, monitor: false, auto: true };
  if (pick.auto) pick.add = !item.alreadyAdded;
  wizardPicks[kind][key] = pick;
  const sub = kind === 'authors'
    ? `${item.booksCount || 0} book${item.booksCount === 1 ? '' : 's'}${item.matched ? ' · matched in catalog' : ' · from folder name'}${item.alreadyAdded ? ' · already added' : ''}`
    : `${esc(item.author || '')}${item.booksCount ? ` · ${esc(item.booksCount)} book${item.booksCount === 1 ? '' : 's'}` : ''}${item.matched ? ' · matched in catalog' : ''}${item.alreadyAdded ? ' · already added' : ''}`;
  const img = kind === 'authors' ? cover(item.image) : '/cover-placeholder.svg';
  const canMonitor = can('request') && (kind === 'authors' ? !!item.id : /^HC\d+$/.test(item.id || ''));
  return `<tr data-row="${esc(key)}">
    <td><div class="pick-name">
      <img src="${esc(img)}" alt="" onerror="this.src='/cover-placeholder.svg'">
      <div><strong>${esc(item.name)}</strong><div class="muted">${sub}</div></div>
    </div></td>
    <td class="pick-col"><input type="checkbox" data-pick="${kind}" data-key="${esc(key)}" data-field="add" aria-label="Add ${esc(item.name)}" ${pick.add ? 'checked' : ''}></td>
    <td class="pick-col"><input type="checkbox" data-pick="${kind}" data-key="${esc(key)}" data-field="monitor" aria-label="Monitor ${esc(item.name)}" ${pick.monitor ? 'checked' : ''} ${canMonitor ? '' : 'disabled'}></td>
  </tr>`;
}

function pickTable(kind, items) {
  if (!items?.length) return '';
  const head = (field, label) => `<th scope="col" class="pick-col">
    <span>${label}</span>
    <button type="button" class="pick-all" data-pick-all="${field}" aria-label="Select all ${label} for ${kind}">Select all</button>
  </th>`;
  return `<div class="pick-wrap"><table class="pick-table" data-pick-table="${kind}">
    <thead><tr><th scope="col">Name</th>${head('add', 'Add')}${head('monitor', 'Monitor')}</tr></thead>
    <tbody>${items.map((item, i) => pickRow(kind, item, i)).join('')}</tbody>
  </table></div>`;
}

function setWizardPick(el, checked) {
  const pick = wizardPicks[el.dataset.pick][el.dataset.key] || { add: false, monitor: false };
  pick.auto = false;
  pick[el.dataset.field] = checked;
  if (el.dataset.field === 'monitor' && checked) pick.add = true;
  wizardPicks[el.dataset.pick][el.dataset.key] = pick;
}

function syncPickTable(table) {
  const kind = table.dataset.pickTable;
  table.querySelectorAll('[data-pick]').forEach((el) => {
    el.checked = !!wizardPicks[kind][el.dataset.key]?.[el.dataset.field];
  });
  table.querySelectorAll('[data-pick-all]').forEach((btn) => {
    const field = btn.dataset.pickAll;
    const available = [...table.querySelectorAll(`[data-pick][data-field="${field}"]:not(:disabled)`)];
    const all = available.length > 0 && available.every((el) => el.checked);
    btn.disabled = !available.length;
    btn.textContent = all ? 'Clear' : 'Select all';
    btn.setAttribute('aria-label', `${all ? 'Clear' : 'Select all'} ${field === 'add' ? 'Add' : 'Monitor'} for ${kind}`);
  });
}

function bindPick(table, el) {
  el.onchange = () => {
    setWizardPick(el, el.checked);
    syncPickTable(table);
  };
}

function libHint(lib) {
  return lib.empty ? 'No ebook or audiobook files are in the library folders yet. You can still finish, or add authors and series you own after a later scan.' : 'Review the folders, then scan to list authors and series already on disk.';
}

function bindWizardPicks() {
  view.querySelectorAll('[data-pick-table]').forEach((table) => {
    table.querySelectorAll('[data-pick]').forEach((el) => bindPick(table, el));
    table.querySelectorAll('[data-pick-all]').forEach((btn) => {
      btn.onclick = () => {
        const available = [...table.querySelectorAll(`[data-pick][data-field="${btn.dataset.pickAll}"]:not(:disabled)`)];
        const next = !available.every((el) => el.checked);
        available.forEach((el) => setWizardPick(el, next));
        syncPickTable(table);
      };
    });
    syncPickTable(table);
  });
}

function selectedWizardItems() {
  const take = (kind, list) => (list || []).map((item, index) => {
    const key = wizardKey(kind, item, index);
    const pick = wizardPicks[kind][key] || {};
    const { books, ...rest } = item;
    return { ...rest, add: !!pick.add, monitor: !!pick.monitor };
  }).filter((item) => item.add || item.monitor);
  return {
    authors: take('authors', wizardScan?.authors),
    series: take('series', wizardScan?.series),
  };
}

let matchTimer = null;
const matchingNow = () => wizardScan?.matching?.state === 'running';

function matchLabel(m) {
  const catalog = config.catalog || status.catalog || 'the catalog';
  if (m.retryAt) return `${catalog} is rate limiting requests. Matching will continue shortly… ${m.done} of ${m.total}`;
  return m.total ? `Matching with ${catalog}… ${m.done} of ${m.total}` : 'Checking the library folder…';
}

function matchProgressHtml() {
  const m = wizardScan?.matching;
  if (!m || m.state === 'idle') return '';
  if (m.state === 'running') {
    return `<div class="match-progress">
      <div class="match-text"><div>${esc(matchLabel(m))}</div>
      <progress max="${esc(m.total || 1)}" value="${esc(m.done)}" aria-label="Matching progress"></progress></div>
      <button type="button" class="btn secondary" id="stop-matching">Stop matching</button>
    </div>`;
  }
  const resume = '<button type="button" class="btn secondary" id="resume-matching">Resume matching</button>';
  if (m.error) return `<div class="match-progress"><div class="match-text">Matching stopped after ${esc(m.done)} of ${esc(m.total)}. ${esc(ERRORS[m.error] || m.error)}</div>${resume}</div>`;
  if (m.state === 'cancelled') return `<div class="match-progress"><div class="match-text muted">Matching stopped after ${esc(m.done)} of ${esc(m.total)}.</div>${resume}</div>`;
  return '';
}

function drawMatchProgress() {
  const box = document.getElementById('match-progress');
  if (!box) return;
  const m = wizardScan?.matching;
  const bar = box.querySelector('progress');
  if (m?.state === 'running' && bar) {
    bar.previousElementSibling.textContent = matchLabel(m);
    bar.max = m.total || 1;
    bar.value = m.done;
    return;
  }
  box.innerHTML = matchProgressHtml();
  const stop = document.getElementById('stop-matching');
  if (stop) stop.onclick = () => stopMatching();
  const resume = document.getElementById('resume-matching');
  if (resume) resume.onclick = async () => {
    resume.disabled = true;
    const scan = wizardScan;
    try {
      const next = await api('/api/library/scan', { method: 'POST' });
      if (scan !== wizardScan || !location.hash.startsWith('#/setup')) {
        api('/api/library/scan', { method: 'DELETE' }).catch(() => {});
        return;
      }
      scan.matching = next.matching;
      mergeMatches(next);
      drawMatchProgress();
      pollMatching();
    } catch (err) {
      resume.disabled = false;
      alert(err.message);
    }
  };
}

function mergeMatches(next) {
  if (!next.authors) return;
  const reshaped = ['authors', 'series'].some((kind) => {
    const have = (wizardScan[kind] || []).filter((row) => row.key).map((row) => row.key).join('\n');
    return have !== (next[kind] || []).map((row) => row.key).join('\n');
  });
  Object.assign(wizardScan, { fileCount: next.fileCount, bookCount: next.bookCount, empty: next.empty });
  if (reshaped) {
    for (const kind of ['authors', 'series']) {
      const added = (wizardScan[kind] || []).filter((row) => !row.key && !next[kind].some((x) => x.id && x.id === row.id));
      wizardScan[kind] = [...next[kind], ...added];
      wizardScan[kind].forEach((item, index) => {
        const key = wizardKey(kind, item, index);
        wizardPicks[kind][key] ||= { add: !item.alreadyAdded, monitor: false, auto: true };
      });
    }
    if (wizardStep === 1 && location.hash.startsWith('#/setup')) redrawWizardTables();
    return;
  }
  for (const kind of ['authors', 'series']) {
    const byKey = new Map((next[kind] || []).map((row) => [row.key, row]));
    const table = view.querySelector(`[data-pick-table="${kind}"]`);
    const trs = table ? new Map([...table.querySelectorAll('tr[data-row]')].map((tr) => [tr.dataset.row, tr])) : new Map();
    let changed = false;
    (wizardScan[kind] || []).forEach((item, index) => {
      const fresh = item.key && byKey.get(item.key);
      if (!fresh || (fresh.id === item.id && fresh.matched === item.matched && fresh.name === item.name && fresh.booksCount === item.booksCount && fresh.alreadyAdded === item.alreadyAdded)) return;
      Object.assign(item, fresh);
      const key = wizardKey(kind, item, index);
      const pick = wizardPicks[kind][key];
      if (pick && !item.matched) pick.monitor = false;
      const tr = trs.get(key);
      if (!tr) return;
      const tpl = document.createElement('tbody');
      tpl.innerHTML = pickRow(kind, item, index);
      const row = tpl.firstElementChild;
      row.querySelectorAll('[data-pick]').forEach((el) => bindPick(table, el));
      tr.replaceWith(row);
      changed = true;
    });
    if (changed) syncPickTable(table);
  }
}

function redrawWizardTables() {
  for (const kind of ['authors', 'series']) {
    const box = document.getElementById(`wizard-${kind}`);
    if (box) box.innerHTML = wizardTable(kind);
  }
  const stats = view.querySelectorAll('.stat strong');
  if (stats.length === 3) {
    stats[0].textContent = wizardScan.fileCount || 0;
    stats[1].textContent = (wizardScan.authors || []).length;
    stats[2].textContent = (wizardScan.series || []).length;
  }
  bindWizardPicks();
}

function wizardTable(kind) {
  return pickTable(kind, wizardScan[kind]) || (kind === 'authors'
    ? '<p class="muted">No authors found. Add files to the library folder and scan again, or finish setup.</p>'
    : '<p class="muted">No series found. Series appear when folder metadata or the catalog lists them.</p>');
}

function pollMatching() {
  clearTimeout(matchTimer);
  if (!matchingNow()) return;
  const scan = wizardScan;
  matchTimer = setTimeout(async () => {
    if (scan !== wizardScan || !matchingNow()) return;
    try {
      const next = await api('/api/library/scan/progress');
      if (scan !== wizardScan || !matchingNow()) return;
      const changed = next.matching.revision !== scan.matching.revision || next.matching.state !== scan.matching.state;
      scan.matching = next.matching;
      if (changed) {
        mergeMatches(next);
        drawMatchProgress();
      }
    } catch { /* try again on the next tick */ }
    pollMatching();
  }, 1500);
}

async function stopMatching({ keepalive = false } = {}) {
  clearTimeout(matchTimer);
  if (!matchingNow()) return;
  wizardScan.matching = { ...wizardScan.matching, state: 'cancelled' };
  drawMatchProgress();
  await api('/api/library/scan', { method: 'DELETE', keepalive }).catch(() => {});
}

async function renderLibrarySetup() {
  const lib = status.library || await api('/api/library');
  if (wizardStep === 0) {
    view.innerHTML = `<h1>Library setup</h1>
      <p class="lead">Walk through authors and series you already own. This records what is in your library, and does not request missing books.</p>
      ${wizardStepsHtml()}
      <div class="stat-row">
        <div class="stat"><strong id="lib-files">${lib.indexing ? '…' : esc(lib.fileCount || 0)}</strong><span>Files found</span></div>
        <div class="stat"><strong id="lib-books">${lib.indexing ? '…' : esc(lib.bookCount || 0)}</strong><span>Books</span></div>
        <div class="stat"><strong>${lib.wizardCompleted ? 'Finished' : 'Not finished'}</strong><span>Setup</span></div>
      </div>
      <div class="panel">
        <h2>Scan library</h2>
        <p class="muted">Ebook folder: ${esc(lib.libraryDir || '')}</p>
        <p class="muted">Audiobook folder: ${esc(lib.audiobookDir || '')}</p>
        <p id="lib-hint">${libHint(lib)}</p>
        <div class="actions">
          <button class="btn" id="scan-library">Scan library</button>
          <a class="btn secondary" href="#/">Not now</a>
        </div>
        <div id="setup-msg"></div>
      </div>`;
    if (lib.indexing) {
      api('/api/library').then((counts) => {
        status.library = { ...status.library, ...counts };
        const files = document.getElementById('lib-files');
        if (!files) return;
        files.textContent = counts.fileCount || 0;
        document.getElementById('lib-books').textContent = counts.bookCount || 0;
        document.getElementById('lib-hint').textContent = libHint(counts);
      }).catch(() => {});
    }
    document.getElementById('scan-library').onclick = async () => {
      const btn = document.getElementById('scan-library');
      btn.disabled = true;
      document.getElementById('setup-msg').innerHTML = '<p class="muted">Scanning library folders…</p>';
      try {
        await stopMatching();
        const scan = await api('/api/library/scan', { method: 'POST' });
        wizardScan = scan;
        wizardPicks = { authors: {}, series: {} };
        wizardStep = 1;
        status.library = { ...status.library, fileCount: scan.fileCount, bookCount: scan.bookCount, empty: scan.empty, indexing: false };
        if (!location.hash.startsWith('#/setup')) { stopMatching(); return; }
        await renderLibrarySetup();
        pollMatching();
      } catch (err) {
        document.getElementById('setup-msg').innerHTML = `<p class="err">${esc(err.message)}</p>`;
        btn.disabled = false;
      }
    };
    return;
  }
  if (!wizardScan) {
    wizardStep = 0;
    return renderLibrarySetup();
  }
  if (wizardStep === 1) {
    view.innerHTML = `<h1>Library setup</h1>
      <p class="lead">Authors and series found in the library folders.</p>
      ${wizardStepsHtml()}
      <div class="stat-row">
        <div class="stat"><strong>${esc(wizardScan.fileCount || 0)}</strong><span>Files found</span></div>
        <div class="stat"><strong>${esc((wizardScan.authors || []).length)}</strong><span>Authors</span></div>
        <div class="stat"><strong>${esc((wizardScan.series || []).length)}</strong><span>Series</span></div>
      </div>
      <div id="match-progress" aria-live="polite"></div>
      <h2>Authors</h2>
      <div id="wizard-authors">${wizardTable('authors')}</div>
      <h2>Series</h2>
      <div id="wizard-series">${wizardTable('series')}</div>
      <div class="panel">
        <h2>Add another author or series you already own</h2>
        <form class="search" id="setup-search"><input id="setup-q" type="search" placeholder="Search authors or series"></form>
        <div id="setup-results"></div>
      </div>
      <div class="actions">
        <button class="btn secondary" id="setup-back">Back</button>
        <button class="btn" id="setup-next">Continue</button>
      </div>`;
    bindWizardPicks();
    drawMatchProgress();
    document.getElementById('setup-back').onclick = () => { stopMatching(); wizardStep = 0; renderLibrarySetup(); };
    document.getElementById('setup-next').onclick = () => { wizardStep = 2; renderLibrarySetup(); };
    document.getElementById('setup-search').onsubmit = async (e) => {
      e.preventDefault();
      const q = document.getElementById('setup-q').value.trim();
      const box = document.getElementById('setup-results');
      if (!q) return;
      box.innerHTML = '<p class="muted">Searching…</p>';
      try {
        const [authors, series] = await Promise.all([
          api(`/api/authors?q=${encodeURIComponent(q)}`),
          api(`/api/series?q=${encodeURIComponent(q)}`).catch(() => []),
        ]);
        box.innerHTML = `${authors.map((a) => `<button type="button" class="btn secondary" data-add-author="${esc(a.foreignId)}" data-name="${esc(a.name)}">Add ${esc(a.name)}</button>`).join(' ')}
          ${series.map((s) => `<button type="button" class="btn secondary" data-add-series="${esc(s.id)}" data-name="${esc(s.name)}" data-author="${esc(s.author || '')}">Add ${esc(s.name)}</button>`).join(' ')}`
          || '<p class="muted">No matches.</p>';
        box.querySelectorAll('[data-add-author]').forEach((b) => b.onclick = () => {
          if (!(wizardScan.authors || []).some((a) => a.id === b.dataset.addAuthor)) {
            wizardScan.authors.push({ id: b.dataset.addAuthor, name: b.dataset.name, booksCount: 0, matched: true, mediaTypes: ['ebook'] });
          }
          renderLibrarySetup();
        });
        box.querySelectorAll('[data-add-series]').forEach((b) => b.onclick = () => {
          if (!(wizardScan.series || []).some((s) => s.id === b.dataset.addSeries)) {
            wizardScan.series.push({ id: b.dataset.addSeries, name: b.dataset.name, author: b.dataset.author, booksCount: 0, matched: true });
          }
          renderLibrarySetup();
        });
      } catch (err) { box.innerHTML = `<p class="err">${esc(err.message)}</p>`; }
    };
    return;
  }
  if (wizardStep === 2) {
    const chosen = selectedWizardItems();
    view.innerHTML = `<h1>Library setup</h1>
      <p class="lead">Confirm which authors and series to add or monitor. Adding records titles you already have.</p>
      ${wizardStepsHtml()}
      <div id="match-progress" aria-live="polite"></div>
      <h2>Authors</h2>
      ${chosen.authors.map((a) => `<div class="list-row"><div class="list-main"><div class="title">${esc(a.name)}</div><div class="sub">${a.add ? 'Add' : ''}${a.add && a.monitor ? ' · ' : ''}${a.monitor ? 'Monitor new books' : ''}</div></div></div>`).join('') || '<p class="muted">No authors selected.</p>'}
      <h2>Series</h2>
      ${chosen.series.map((s) => `<div class="list-row"><div class="list-main"><div class="title">${esc(s.name)}</div><div class="sub">${s.add ? 'Add' : ''}${s.add && s.monitor ? ' · ' : ''}${s.monitor ? 'Monitor new books' : ''}</div></div></div>`).join('') || '<p class="muted">No series selected.</p>'}
      <div class="actions">
        <button class="btn secondary" id="setup-back">Back</button>
        <button class="btn" id="setup-save">Add selected</button>
      </div>
      <div id="setup-msg"></div>`;
    drawMatchProgress();
    document.getElementById('setup-back').onclick = () => { wizardStep = 1; renderLibrarySetup(); };
    document.getElementById('setup-save').onclick = async () => {
      const btn = document.getElementById('setup-save');
      btn.disabled = true;
      try {
        const latest = selectedWizardItems();
        await stopMatching();
        await api('/api/library/add', { method: 'POST', body: latest });
        wizardStep = 3;
        await renderLibrarySetup();
      } catch (err) {
        document.getElementById('setup-msg').innerHTML = `<p class="err">${esc(err.message)}</p>`;
        btn.disabled = false;
      }
    };
    return;
  }
  view.innerHTML = `<h1>Library setup</h1>
    <p class="lead">Finish setup when you are ready. You can open this wizard again later from Authors, More, or Settings.</p>
    ${wizardStepsHtml()}
    <div class="panel">
      <h2>Finish</h2>
      <p>Owned authors and series are saved in the library data file. Discover, Requests, and Settings are unchanged.</p>
      <div class="actions">
        <button class="btn" id="setup-finish">Finish</button>
        <a class="btn secondary" href="#/authors">View authors</a>
      </div>
      <div id="setup-msg"></div>
    </div>`;
  document.getElementById('setup-finish').onclick = async () => {
    try {
      await api('/api/library/wizard', { method: 'POST', body: { finish: true } });
      await refreshStatus();
      wizardStep = 0;
      wizardScan = null;
      sessionStorage.removeItem('leafarr.wizardSkip');
      location.hash = '#/';
    } catch (err) {
      document.getElementById('setup-msg').innerHTML = `<p class="err">${esc(err.message)}</p>`;
    }
  };
}

async function doLogout() {
  await stopMatching();
  await api('/api/auth/logout', { method: 'POST', body: {} });
  status.user = null;
  discoverRowsCache = [];
  discoverOpen = false;
  wizardStep = 0;
  wizardScan = null;
  await boot();
}

async function route() {
  if (discoverOpen) rememberDiscoverScroll();
  discoverOpen = false;
  discoverRun += 1;
  if (status.setupRequired) return renderSetup();
  if (!status.user) return renderLogin();
  setChrome(true);
  markNav();
  const hash = location.hash.replace(/^#/, '') || '/';
  if (!hash.startsWith('/setup')) stopMatching();
  try {
    if (hash === '/' || hash === '') await renderDiscover();
    else if (hash.startsWith('/search')) await renderSearch(new URLSearchParams(hash.split('?')[1] || '').get('q') || document.getElementById('search-q').value);
    else if (hash.startsWith('/book/')) {
      const [id, qs] = hash.slice(6).split('?');
      const params = new URLSearchParams(qs || '');
      await renderBook(id, params.get('edition') || '', params.get('media') || 'ebook');
    }
    else if (hash.startsWith('/requests')) await renderRequests();
    else if (hash.startsWith('/lists')) await renderLists();
    else if (hash.startsWith('/authors')) await renderAuthors(new URLSearchParams(hash.split('?')[1] || '').get('q') || '');
    else if (hash.startsWith('/author/')) await renderAuthor(hash.slice(8).split('?')[0]);
    else if (hash.startsWith('/series/')) await renderSeries(hash.slice(8).split('?')[0]);
    else if (hash.startsWith('/manual')) await renderManual();
    else if (hash.startsWith('/users') && status.user.role === 'admin') await renderUsers();
    else if (hash.startsWith('/settings') && status.user.role === 'admin') await renderSettings();
    else if (hash.startsWith('/setup')) await renderLibrarySetup();
    else if (hash.startsWith('/more')) renderMore();
    else await renderDiscover();
  } catch (err) {
    if (err.code === 'unauthorized') { status.user = null; return renderLogin(); }
    view.innerHTML = `<p class="err">${esc(err.message)}</p>`;
  }
}

async function boot() {
  try {
    await refreshStatus();
  } catch (err) {
    authBox.hidden = true;
    appBox.hidden = true;
    bootBox.hidden = false;
    bootBox.innerHTML = `<div class="auth-brand"><img src="/logo.svg?v=greenleaf" alt="" width="52" height="52"><span>Leafarr</span></div>
      <p class="err">${esc(err.message || 'Leafarr could not be reached.')}</p>
      <button type="button" class="btn" id="boot-retry">Retry</button>`;
    document.getElementById('boot-retry').onclick = () => {
      bootBox.innerHTML = `<div class="auth-brand"><img src="/logo.svg?v=greenleaf" alt="" width="52" height="52"><span>Leafarr</span></div><p class="muted">Loading…</p>`;
      boot();
    };
    return;
  }
  if (status.user && status.library?.offerWizard && !status.library.wizardCompleted && !location.hash.replace(/^#\/?/, '') && sessionStorage.getItem('leafarr.wizardSkip') !== '1') {
    location.hash = '#/setup';
  }
  await route();
}

document.getElementById('search-form').onsubmit = (e) => {
  e.preventDefault();
  const q = document.getElementById('search-q').value.trim();
  location.hash = `#/search?q=${encodeURIComponent(q)}`;
};
document.getElementById('logout').onclick = doLogout;
window.addEventListener('hashchange', route);
window.addEventListener('pagehide', () => stopMatching({ keepalive: true }));
boot();
