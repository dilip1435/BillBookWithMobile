import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db/connection.ts';
import { createApp } from '../src/app.ts';
import { createAdmin } from '../src/services/auth.ts';
import { startFakeGoogle, type FakeGoogle } from './helpers/fakeGoogle.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'billbook-drive-'));
let google: FakeGoogle;
let cfg: ReturnType<typeof loadConfig>;
let db: ReturnType<typeof openDb>;
let drive: ReturnType<typeof createApp>['drive'];
let server: http.Server;
let base = '';
let host = '';
let cookie = '';

before(async () => {
  google = await startFakeGoogle();
  cfg = loadConfig({ BILLBOOK_ROOT: tmp, JWT_SECRET: 's', BACKUP_EVERY_HOURS: '0', ...google.env } as NodeJS.ProcessEnv);
  db = openDb(cfg.dbFile);
  db.prepare(`INSERT INTO company_profile (id, business_name, address, state_code) VALUES (1, 'Acme Backup Test', 'Pune', '27')`).run();
  createAdmin(db, 'admin', 'correct-horse-battery', false);
  const created = createApp(db, cfg);
  drive = created.drive;
  await new Promise<void>((r) => { server = created.app.listen(0, '127.0.0.1', () => r()); });
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}/api`;
  const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'correct-horse-battery' }) });
  cookie = login.headers.get('set-cookie')!.split(';')[0];
});
after(() => {
  server.closeAllConnections(); server.close();
  google.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const api = async (method: string, url: string, body?: unknown, withCookie = true) => {
  const res = await fetch(base + url, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(withCookie ? { cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null), res };
};

test('drive endpoints require login (except the OAuth callback)', async () => {
  assert.equal((await api('GET', '/drive/status', undefined, false)).status, 401);
  assert.equal((await api('POST', '/drive/sync', {}, false)).status, 401);
  assert.equal((await api('POST', '/drive/sync-cycle', {}, false)).status, 401);
  assert.equal((await api('GET', '/drive/callback?state=x', undefined, false)).status, 400); // reachable, rejects unknown state
});

test('credentials are validated, stored outside the database, and never echoed back', async () => {
  assert.equal((await api('GET', '/drive/status')).json.configured, false);
  assert.equal((await api('PUT', '/drive/credentials', { client_id: 'nope', client_secret: 'shhhhhhhh' })).status, 422);
  const ok = await api('PUT', '/drive/credentials', { client_id: '1234-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-supersecret' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.configured, true);
  assert.ok(!JSON.stringify(ok.json).includes('supersecret'));
  assert.ok(fs.readFileSync(path.join(cfg.dataDir, 'drive.json'), 'utf8').includes('supersecret')); // kept in drive.json, not in billing.db / backups
  assert.ok(!fs.readFileSync(cfg.dbFile).includes('supersecret'));
});

test('connect: builds a PKCE consent URL, rejects non-loopback hosts, completes via one-time state', async () => {
  const bad = await new Promise<number>((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: Number(host.split(':')[1]), path: '/api/drive/connect', method: 'POST', headers: { Host: 'evil.example.com', cookie, 'Content-Type': 'application/json' } }, (res) => resolve(res.statusCode!));
    r.end('{}');
  });
  assert.equal(bad, 400);

  const { auth_url } = (await api('POST', '/drive/connect', {})).json;
  const u = new URL(auth_url);
  assert.equal(u.origin + u.pathname, `${google.base}/auth`);
  assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('redirect_uri'), `http://${host}/api/drive/callback`);
  google.state.challenge = u.searchParams.get('code_challenge')!;
  const state = u.searchParams.get('state')!;

  assert.equal((await api('GET', '/drive/callback?state=forged&code=good-code', undefined, false)).status, 400);
  assert.equal((await api('GET', '/drive/status')).json.connected, false);

  const done = await fetch(`${base}/drive/callback?state=${state}&code=good-code`); // no cookie, like a real cross-site redirect
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Google Drive connected/);
  const s = (await api('GET', '/drive/status')).json;
  assert.equal(s.connected, true);
  assert.equal(s.account, 'owner@example.com');
  assert.equal([...google.state.files.values()].filter((f) => f.folder && f.name === 'BillBook Backups').length, 1);
  assert.equal((await fetch(`${base}/drive/callback?state=${state}&code=good-code`)).status, 400); // state is single-use
});

test('backup copy: uploads a gzip of a consistent snapshot that opens as a valid database', async () => {
  const r = await api('POST', '/drive/sync', {});
  assert.equal(r.status, 201);
  assert.match(r.json.remote.name, /^billing-\d{8}-\d{6}.*\.db\.gz$/);
  assert.equal(google.backups().length, 1);

  const restored = path.join(tmp, 'restored.db');
  fs.writeFileSync(restored, zlib.gunzipSync(google.backups()[0].data));
  const snap = new DatabaseSync(restored, { readOnly: true });
  assert.equal((snap.prepare('SELECT business_name FROM company_profile').get() as any).business_name, 'Acme Backup Test');
  assert.equal((snap.prepare('PRAGMA integrity_check').get() as any).integrity_check, 'ok');
  snap.close();

  const s = (await api('GET', '/drive/status')).json;
  assert.equal(s.last_error, null);
  assert.ok(s.last_sync_at);
  assert.equal((await api('GET', '/drive/files')).json.files.length, 1);
});

test('retention keeps only the newest N dated copies on Drive', async () => {
  assert.equal((await api('PUT', '/drive/settings', { keep_remote: 2 })).json.keep_remote, 2);
  for (let i = 0; i < 3; i++) assert.equal((await api('POST', '/drive/sync', {})).status, 201);
  assert.equal(google.backups().length, 2);
  assert.equal((await api('PUT', '/drive/settings', { keep_remote: 0 })).status, 422);
});

test('auto dated copy after the scheduled backup: only when enabled and at most about once a day', async () => {
  const before = google.state.uploads;
  const b = { file: fs.readdirSync(cfg.backupDir).filter((f) => f.endsWith('.db')).sort().pop()!, size_bytes: 1, created_at: '' };
  await drive.onBackupCreated(b); // auto_sync is off
  assert.equal(google.state.uploads, before);
  await api('PUT', '/drive/settings', { auto_sync: true });
  await drive.onBackupCreated(b); // enabled, but we synced a moment ago
  assert.equal(google.state.uploads, before);
  const f = path.join(cfg.dataDir, 'drive.json');
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), last_sync_at: new Date(Date.now() - 25 * 3_600_000).toISOString() }));
  await drive.onBackupCreated(b); // enabled and older than a day
  assert.equal(google.state.uploads, before + 1);
});

test('revoked access is reported clearly and flips the app back to "not connected"', async () => {
  google.state.revoked = true; // tokens are short-lived in the fake, so the next call must refresh and gets invalid_grant
  const r = await api('POST', '/drive/sync', {});
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, 'DRIVE_RECONNECT');
  const st = (await api('GET', '/drive/status')).json;
  assert.equal(st.connected, false);
  assert.match(st.last_error, /reconnect/i);
  google.state.revoked = false;
});

test('disconnect revokes the token and removes it from disk', async () => {
  const { auth_url } = (await api('POST', '/drive/connect', {})).json;
  const u = new URL(auth_url);
  google.state.challenge = u.searchParams.get('code_challenge')!;
  assert.equal((await fetch(`${base}/drive/callback?state=${u.searchParams.get('state')}&code=good-code`)).status, 200);
  assert.equal((await api('GET', '/drive/status')).json.connected, true);

  const d = await api('POST', '/drive/disconnect', {});
  assert.equal(d.json.connected, false);
  assert.equal(google.state.revokeCalls, 1);
  assert.ok(!fs.readFileSync(path.join(cfg.dataDir, 'drive.json'), 'utf8').includes('rt-1'));
  assert.equal((await api('POST', '/drive/sync', {})).status, 409);
});
