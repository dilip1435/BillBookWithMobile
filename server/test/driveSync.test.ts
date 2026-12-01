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
import { createDocument } from '../src/services/documents.ts';
import { startFakeGoogle, type FakeGoogle } from './helpers/fakeGoogle.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'billbook-livesync-'));
let google: FakeGoogle;
const devices: Device[] = [];

interface Device {
  name: string;
  cfg: ReturnType<typeof loadConfig>;
  db: ReturnType<typeof openDb>;
  drive: ReturnType<typeof createApp>['drive'];
  server: http.Server;
  base: string;
  cookie: string;
}

/** One "device" = its own data folder + database + server; all devices share the same (fake) Google Drive. */
async function device(name: string, debounceMs = 600_000): Promise<Device> {
  const root = fs.mkdtempSync(path.join(tmp, `${name}-`));
  const cfg = loadConfig({ BILLBOOK_ROOT: root, JWT_SECRET: 's', BACKUP_EVERY_HOURS: '0', DRIVE_SYNC_DEBOUNCE_MS: String(debounceMs), ...google.env } as NodeJS.ProcessEnv);
  const db = openDb(cfg.dbFile);
  createAdmin(db, name, 'correct-horse-battery', false);
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.dataDir, 'drive.json'), JSON.stringify({ client_id: 'x.apps.googleusercontent.com', client_secret: 'secretsecret', refresh_token: 'rt-1', live_sync: true }));
  const { app, drive } = createApp(db, cfg);
  const server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: name, password: 'correct-horse-battery' }) });
  const d = { name, cfg, db, drive, server, base, cookie: login.headers.get('set-cookie')!.split(';')[0] };
  devices.push(d);
  return d;
}

const addClient = (d: Device, name: string) => d.db.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES (?, 'Addr', '27')`).run(name);
const setCompany = (d: Device, name = 'Acme Traders') =>
  d.db.prepare(`INSERT INTO company_profile (id, business_name, address, state_code) VALUES (1, ?, 'Pune', '27') ON CONFLICT (id) DO UPDATE SET business_name = excluded.business_name`).run(name);
const clients = (d: Device) => (d.db.prepare('SELECT name FROM clients ORDER BY name').all() as { name: string }[]).map((r) => r.name);
const rev = () => google.latest()?.appProperties.rev;
const status = (d: Device) => d.drive.status();

before(async () => { google = await startFakeGoogle(); });
after(() => {
  for (const d of devices) { d.server.closeAllConnections(); d.server.close(); d.db.close(); }
  google.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

let A: Device, B: Device;

test('first device pushes its data to Drive; nothing to do on the next check', async () => {
  A = await device('alice');
  setCompany(A);
  addClient(A, 'Remote Co');
  assert.equal((await A.drive.cycle('login')).action, 'pushed');
  assert.ok(google.latest());
  assert.ok(rev());
  assert.equal(google.latest()!.appProperties.schema, '3');
  const r1 = rev();
  assert.equal((await A.drive.cycle('login')).action, 'none');
  assert.equal(rev(), r1); // no pointless re-upload
  // the Drive copy is a valid database holding A's data, and does NOT contain logins
  const f = path.join(tmp, 'latest.db');
  fs.writeFileSync(f, zlib.gunzipSync(google.latest()!.data));
  const snap = new DatabaseSync(f, { readOnly: true });
  assert.equal((snap.prepare('SELECT COUNT(*) AS n FROM clients').get() as any).n, 1);
  assert.equal((snap.prepare('SELECT COUNT(*) AS n FROM admins').get() as any).n, 0); // logins never leave the machine
  snap.close();
});

test('a fresh device pulls the latest data at login and keeps its own admin account', async () => {
  B = await device('bob');
  assert.deepEqual(clients(B), []);
  const r = await B.drive.cycle('login');
  assert.equal(r.action, 'pulled');
  assert.deepEqual(clients(B), ['Remote Co']);
  assert.equal((B.db.prepare('SELECT business_name FROM company_profile').get() as any).business_name, 'Acme Traders');
  // logins are per-device: Bob's account survived, Alice's was not imported, Bob's session still works
  assert.deepEqual((B.db.prepare('SELECT username FROM admins').all() as any[]).map((a) => a.username), ['bob']);
  assert.equal((await fetch(`${B.base}/clients`, { headers: { cookie: B.cookie } })).status, 200);
  assert.equal((B.db.prepare('PRAGMA integrity_check').get() as any).integrity_check, 'ok');
  assert.equal(B.db.prepare('PRAGMA foreign_key_check').all().length, 0);
  assert.equal((await B.drive.cycle('login')).action, 'none');
});

test('changes flow both ways, and invoice numbering continues across devices', async () => {
  const inv = (d: Device) => createDocument(d.db, { doc_type: 'TAX_INVOICE', client_id: 1, issue_date: '2026-11-24', items: [{ description: 'X', hsn_sac: '8471', unit: 'PCS', qty: 1, rate_paise: 10000, gst_rate_bp: 1800 }] });
  assert.equal(inv(B).doc_number, 'INV-001'); // B works...
  assert.equal((await B.drive.cycle('manual')).action, 'pushed');
  assert.equal((await A.drive.cycle('login')).action, 'pulled'); // ...A logs in later and gets it
  assert.equal((A.db.prepare('SELECT COUNT(*) AS n FROM documents').get() as any).n, 1);
  assert.equal(inv(A).doc_number, 'INV-002'); // the sequence counter travelled too: no duplicate numbers
  assert.equal((await A.drive.cycle('manual')).action, 'pushed');
  assert.equal((await B.drive.cycle('login')).action, 'pulled');
  assert.equal(inv(B).doc_number, 'INV-003');
  await B.drive.cycle('manual');
  await A.drive.cycle('login');
});

test('pulling first saves this PC\'s data as a local backup', async () => {
  addClient(B, 'Added on Bob');
  await B.drive.cycle('manual');
  addClient(A, 'Never pushed');
  const before = fs.existsSync(A.cfg.backupDir) ? fs.readdirSync(A.cfg.backupDir).length : 0;
  // A has local changes AND Drive moved on => conflict, nothing is overwritten
  const r = await A.drive.cycle('login');
  assert.equal(r.action, 'conflict');
  assert.equal(status(A).conflict !== null, true);
  assert.deepEqual(clients(A), ['Never pushed', 'Remote Co']);
  assert.equal((fs.existsSync(A.cfg.backupDir) ? fs.readdirSync(A.cfg.backupDir).length : 0), before);
  // background runs never resolve a conflict either
  assert.equal((await A.drive.cycle('change')).action, 'conflict');
  assert.equal((await A.drive.cycle('quit')).action, 'conflict');
});

test('conflict -> "use Drive": Drive wins, the local-only changes are kept in a local backup', async () => {
  const r = await A.drive.resolve('drive');
  assert.equal(r.action, 'pulled');
  assert.deepEqual(clients(A), ['Added on Bob', 'Remote Co']);
  assert.equal(status(A).conflict, null);
  const backups = fs.readdirSync(A.cfg.backupDir).filter((f) => f.endsWith('.db'));
  assert.ok(backups.length >= 1);
  const hasName = (file: string, name: string) => {
    const c = new DatabaseSync(path.join(A.cfg.backupDir, file), { readOnly: true });
    try { return (c.prepare('SELECT name FROM clients').all() as any[]).some((r) => r.name === name); } finally { c.close(); }
  };
  assert.ok(backups.some((f) => hasName(f, 'Never pushed'))); // nothing was lost: the local-only change is in a backup
  assert.equal((await A.drive.cycle('login')).action, 'none');
});

test('conflict -> "keep this PC": this PC wins, Drive is replaced, the other device pulls it (keeping its own data in a backup)', async () => {
  addClient(B, 'Bob only');
  await B.drive.cycle('manual');
  addClient(A, 'Alice wins');
  assert.equal((await A.drive.cycle('login')).action, 'conflict');
  assert.equal((await A.drive.resolve('local')).action, 'pushed');
  assert.equal(status(A).conflict, null);
  // Bob had already synced, so he has no unsynced work: his next login simply pulls Alice's version...
  assert.equal((await B.drive.cycle('login')).action, 'pulled');
  assert.ok(clients(B).includes('Alice wins'));
  assert.ok(!clients(B).includes('Bob only'));
  // ...and his previous data is still recoverable from the automatic pre-pull backup
  const kept = fs.readdirSync(B.cfg.backupDir).filter((f) => f.endsWith('.db')).some((f) => {
    const c = new DatabaseSync(path.join(B.cfg.backupDir, f), { readOnly: true });
    try { return (c.prepare('SELECT name FROM clients').all() as any[]).some((r) => r.name === 'Bob only'); } finally { c.close(); }
  });
  assert.ok(kept);
});

test('background runs never change data under a working user (remote_newer), but a login run pulls', async () => {
  addClient(B, 'Fresh from Bob');
  await B.drive.cycle('manual');
  const before = clients(A);
  assert.equal((await A.drive.cycle('change')).action, 'remote_newer');
  assert.deepEqual(clients(A), before);
  assert.equal((await A.drive.cycle('login')).action, 'pulled');
  assert.ok(clients(A).includes('Fresh from Bob'));
});

test('a device that already has data but never synced is asked before anything is overwritten', async () => {
  const C = await device('carol');
  addClient(C, 'Carols own client');
  assert.equal((await C.drive.cycle('login')).action, 'conflict');
  assert.deepEqual(clients(C), ['Carols own client']);
});

test('a copy from a newer app version is refused and nothing changes', async () => {
  addClient(B, 'Trigger');
  await B.drive.cycle('manual');
  google.latest()!.appProperties.schema = '99';
  const before = clients(A);
  const r = await A.drive.cycle('login');
  assert.equal(r.action, 'error');
  assert.match(r.message!, /newer version/i);
  assert.deepEqual(clients(A), before);
  assert.match(status(A).last_error!, /newer version/i);
  google.latest()!.appProperties.schema = '3';
});

test('the signature image travels with the data', async () => {
  const D = await device('dave');
  setCompany(D, 'Dave Traders');
  fs.mkdirSync(D.cfg.uploadDir, { recursive: true });
  fs.writeFileSync(path.join(D.cfg.uploadDir, 'signature-abc123.png'), Buffer.from('PNGDATA'));
  D.db.prepare(`UPDATE company_profile SET signature_file = 'signature-abc123.png' WHERE id = 1`).run();
  assert.equal((await D.drive.cycle('manual')).action, 'conflict'); // dave has data, no base, Drive has Alice's
  assert.equal((await D.drive.resolve('local')).action, 'pushed');
  assert.ok([...google.state.files.values()].some((f) => f.name === 'billbook-signature-signature-abc123.png'));

  const E = await device('erin');
  assert.equal((await E.drive.cycle('login')).action, 'pulled');
  assert.equal(fs.readFileSync(path.join(E.cfg.uploadDir, 'signature-abc123.png'), 'utf8'), 'PNGDATA');
});

test('live sync off or disconnected does nothing', async () => {
  const F = await device('frank');
  const f = path.join(F.cfg.dataDir, 'drive.json');
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), live_sync: false }));
  assert.equal((await F.drive.cycle('login')).action, 'disabled');
  assert.deepEqual(clients(F), []);
});

test('saving something schedules a debounced push; the HTTP endpoints drive the same logic', async () => {
  const G = await device('gina', 40);
  assert.equal((await G.drive.cycle('login')).action, 'pulled'); // empty device -> latest
  const before = rev();
  const res = await fetch(`${G.base}/clients`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: G.cookie }, body: JSON.stringify({ name: 'Saved in UI', billing_address: 'x', state_code: '27' }) });
  assert.equal(res.status, 201);
  for (let i = 0; i < 40 && rev() === before; i++) await new Promise((r) => setTimeout(r, 50));
  assert.notEqual(rev(), before); // pushed by itself shortly after the save
  for (let i = 0; i < 40 && G.drive.status().syncing; i++) await new Promise((r) => setTimeout(r, 25)); // let the background run finish

  const cyc = await fetch(`${G.base}/drive/sync-cycle`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: G.cookie }, body: JSON.stringify({ reason: 'login' }) });
  assert.equal((await cyc.json()).result.action, 'none');
  const bad = await fetch(`${G.base}/drive/sync-cycle`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: G.cookie }, body: JSON.stringify({ reason: 'change' }) });
  assert.equal(bad.status, 422); // clients may only ask for login/manual runs
  assert.equal((await fetch(`${G.base}/drive/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: G.cookie }, body: JSON.stringify({ choice: 'maybe' }) })).status, 422);
});

test('flush (logout/quit) pushes pending changes immediately', async () => {
  const H = await device('hank', 600_000);
  await H.drive.cycle('login');
  const before = rev();
  addClient(H, 'Unsynced at quit');
  await H.drive.flush(5000);
  assert.notEqual(rev(), before);
});
