// Local accounts, sessions and permissions
import crypto from 'node:crypto';
import { DEFAULT_PERMISSIONS, save, state } from './store.mjs';
import { clientIp, isHttps, log, randomId, UserError } from './util.mjs';

const COOKIE = 'leafarr_session';
const SESSION_DAYS = 30;

export const setupRequired = () => !state.users.some((u) => u.owner);

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [kind, saltHex, hashHex] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), 32);
  const expected = Buffer.from(hashHex, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

export function publicUser(u, withStats = false) {
  if (!u) return null;
  const base = {
    id: u.id, username: u.username, role: u.role, owner: !!u.owner, source: 'local',
    permissions: u.role === 'admin' ? { request: true, autoApprove: true, manageRequests: true } : (u.permissions || { ...DEFAULT_PERMISSIONS }),
    createdAt: u.createdAt, lastLogin: u.lastLogin || null,
  };
  if (withStats) {
    base.disabled = !!u.disabled;
    const mine = state.requests.filter((r) => r.requestedBy === u.id);
    base.requestCount = mine.length;
    base.availableCount = mine.filter((r) => r.status === 'available').length;
  }
  return base;
}
export const can = (u, perm) => !!u && (u.role === 'admin' || !!u.permissions?.[perm]);

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    let value = part.slice(i + 1).trim();
    try { value = decodeURIComponent(value); } catch { /* keep */ }
    out[part.slice(0, i).trim()] = value;
  }
  return out;
}
const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

const rememberRequested = (value) => value === true || value === 1 || value === 'true' || value === 'on' || value === '1';
const sessionRemembered = (s) => s?.remember !== false;

function cookieHeader(req, token, { remember = true, clear = false } = {}) {
  const secure = isHttps(req);
  const persist = clear ? '; Max-Age=0' : remember ? `; Max-Age=${SESSION_DAYS * 86400}` : '';
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${persist}${secure ? '; Secure' : ''}`;
}

export function sessionUser(req, res) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return null;
  const s = state.sessions[hash(token)];
  if (!s || s.expires < Date.now()) return null;
  const u = state.users.find((x) => x.id === s.userId);
  if (!u || u.disabled) return null;
  if (s.expires - Date.now() < (SESSION_DAYS - 1) * 864e5) {
    s.expires = Date.now() + SESSION_DAYS * 864e5;
    save.sessions();
    res?.setHeader('Set-Cookie', cookieHeader(req, token, { remember: sessionRemembered(s) }));
  }
  return u;
}

const failures = new Map();
function checkRate(ip) {
  const f = failures.get(ip);
  if (f && f.count >= 8 && Date.now() - f.first < 15 * 60e3) throw new UserError('login_rate_limited', {}, 429);
}
function noteFailure(ip) {
  const f = failures.get(ip);
  if (!f || Date.now() - f.first > 15 * 60e3) failures.set(ip, { count: 1, first: Date.now() });
  else f.count++;
}

async function startSession(req, res, user, remember = false) {
  const ip = clientIp(req);
  if (user.disabled) throw new UserError('login_disabled', {}, 403);
  user.lastLogin = new Date().toISOString();
  await save.users();
  const token = crypto.randomBytes(32).toString('hex');
  const keep = rememberRequested(remember);
  state.sessions[hash(token)] = { userId: user.id, created: Date.now(), expires: Date.now() + SESSION_DAYS * 864e5, remember: keep };
  for (const [k, s] of Object.entries(state.sessions)) if (s.expires < Date.now()) delete state.sessions[k];
  await save.sessions();
  failures.delete(ip);
  res.setHeader('Set-Cookie', cookieHeader(req, token, { remember: keep }));
  return user;
}

export async function setupOwner({ username, password }) {
  if (!setupRequired()) throw new UserError('already_setup', {}, 403);
  const name = String(username || '').trim();
  if (name.length < 2) throw new UserError('invalid_username');
  if (!String(password || '')) throw new UserError('password_short');
  const user = {
    id: randomId(5), username: name, passwordHash: hashPassword(password), source: 'local',
    role: 'admin', owner: true, permissions: { request: true, autoApprove: true, manageRequests: true },
    createdAt: new Date().toISOString(),
  };
  state.users.push(user);
  await save.users();
  log(`Owner account ${user.username} created`);
  return user;
}

export async function createLocalUser({ username, password, role = 'user' }) {
  const name = String(username || '').trim();
  if (name.length < 2) throw new UserError('invalid_username');
  if (!String(password || '')) throw new UserError('password_short');
  if (state.users.some((u) => u.username.toLowerCase() === name.toLowerCase())) throw new UserError('username_taken', {}, 409);
  const user = {
    id: randomId(5), username: name, passwordHash: hashPassword(password), source: 'local',
    role: role === 'admin' ? 'admin' : 'user',
    permissions: { ...DEFAULT_PERMISSIONS, ...state.settings.general.defaultPermissions },
    createdAt: new Date().toISOString(),
  };
  state.users.push(user);
  await save.users();
  return user;
}

export async function login(req, res, { username, password, remember }) {
  const ip = clientIp(req);
  checkRate(ip);
  if (!username || !password) throw new UserError('login_failed', {}, 401);
  const user = state.users.find((u) => u.username.toLowerCase() === String(username).toLowerCase());
  if (!user || !verifyPassword(password, user.passwordHash)) {
    noteFailure(ip);
    throw new UserError('login_failed', {}, 401);
  }
  return startSession(req, res, user, remember);
}

export async function logout(req, res) {
  const token = parseCookies(req)[COOKIE];
  if (token) { delete state.sessions[hash(token)]; await save.sessions(); }
  res.setHeader('Set-Cookie', cookieHeader(req, '', { clear: true }));
}

export async function endSessionsOf(userId) {
  for (const [k, s] of Object.entries(state.sessions)) if (s.userId === userId) delete state.sessions[k];
  await save.sessions();
}
