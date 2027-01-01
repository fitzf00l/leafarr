import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword, verifyPassword } from '../src/auth.mjs';

const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';

test('password hashes verify and reject the wrong password', () => {
  const stored = hashPassword('correct horse');
  assert.equal(verifyPassword('correct horse', stored), true);
  assert.equal(verifyPassword('wrong', stored), false);
});

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

async function waitFor(url) {
  const start = Date.now();
  while (Date.now() - start < 10000) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server did not start: ${url}`);
}

function cookieOf(res) {
  const header = res.headers.getSetCookie?.() || [];
  if (header.length) return header.find((c) => c.startsWith('leafarr_session=')) || header[0];
  return res.headers.get('set-cookie') || '';
}

async function withServer(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'leafarr-auth-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: path.join(dir, 'data'),
      LIBRARY_DIR: path.join(dir, 'library'),
      AUDIOBOOK_DIR: path.join(dir, 'audiobooks'),
      GOODREADS_REFRESH: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(`${base}/api/health`);
    await fn(base);
  } finally {
    const exited = new Promise((ok) => (child.exitCode !== null ? ok() : child.once('exit', ok)));
    child.kill('SIGTERM');
    await exited;
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function json(base, pathname, { method = 'GET', body, cookie } = {}) {
  const r = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  const data = await r.json().catch(() => ({}));
  return { r, data, cookie: cookieOf(r) };
}

test('keep me signed in controls cookie persistence without weakening login', async () => {
  await withServer(async (base) => {
    const setup = await json(base, '/api/setup', { method: 'POST', body: { username: 'owner', password: 'secret' } });
    assert.equal(setup.r.status, 200);
    assert.match(setup.cookie, /Max-Age=2592000/);

    const bad = await json(base, '/api/auth/login', { method: 'POST', body: { username: 'owner', password: 'nope', remember: true } });
    assert.equal(bad.r.status, 401);
    assert.equal(bad.data.error, 'login_failed');

    const omitted = await json(base, '/api/auth/login', { method: 'POST', body: { username: 'owner', password: 'secret' } });
    assert.equal(omitted.r.status, 200);
    assert.doesNotMatch(omitted.cookie, /Max-Age=/);

    const session = await json(base, '/api/auth/login', { method: 'POST', body: { username: 'owner', password: 'secret', remember: false } });
    assert.equal(session.r.status, 200);
    assert.match(session.cookie, /^leafarr_session=/);
    assert.doesNotMatch(session.cookie, /Max-Age=/);
    const sessionToken = session.cookie.split(';')[0];
    const stillIn = await json(base, '/api/status', { cookie: sessionToken });
    assert.equal(stillIn.data.user?.username, 'owner');

    const persistent = await json(base, '/api/auth/login', { method: 'POST', body: { username: 'owner', password: 'secret', remember: true } });
    assert.equal(persistent.r.status, 200);
    assert.match(persistent.cookie, /Max-Age=2592000/);
    const persistentToken = persistent.cookie.split(';')[0];

    const out = await json(base, '/api/auth/logout', { method: 'POST', cookie: persistentToken, body: {} });
    assert.equal(out.r.status, 200);
    assert.match(out.cookie, /Max-Age=0/);
    const after = await json(base, '/api/status', { cookie: persistentToken });
    assert.equal(after.data.user, null);

    const settings = await json(base, '/api/settings', { cookie: sessionToken });
    assert.equal(settings.r.status, 200);

    const guestSettings = await json(base, '/api/settings');
    assert.equal(guestSettings.r.status, 401);

    const user = await json(base, '/api/auth/register', { method: 'POST', body: { username: 'reader', password: 'books' } });
    assert.equal(user.r.status, 200);
    const readerSettings = await json(base, '/api/settings', { cookie: user.cookie.split(';')[0] });
    assert.equal(readerSettings.r.status, 403);
  });
});
