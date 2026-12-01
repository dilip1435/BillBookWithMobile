import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import initSqlJs from 'sql.js';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db/connection.ts';
import { createApp } from '../src/app.ts';
import { createAdmin } from '../src/services/auth.ts';
import { createDocument } from '../src/services/documents.ts';
import { LocalEngine } from '../../client/src/local/engine.ts';
import { MemoryKV } from '../../client/src/local/kv.ts';
import { startFakeGoogle, type FakeGoogle } from './helpers/fakeGoogle.ts';

const SQL = await initSqlJs();
const schema = fs.readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'billbook-phone-'));
let google: FakeGoogle;
const servers: http.Server[] = [];
const dbs: { close(): void }[] = [];

before(async () => { google = await startFakeGoogle(); });
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } for (const d of dbs) d.close(); google.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const googleEndpoints = () => ({ authUrl: google.env.GOOGLE_AUTH_URL, tokenUrl: google.env.GOOGLE_TOKEN_URL, revokeUrl: google.env.GOOGLE_REVOKE_URL, apiBase: google.env.GOOGLE_API_BASE, uploadBase: google.env.GOOGLE_UPLOAD_BASE });

async function phone(kv = new MemoryKV(), device = 'Pixel 8', driveDebounceMs = 600_000) {
  const e = await LocalEngine.create({ SQL, kv, schemaSql: schema, google: googleEndpoints(), device, saveDelayMs: 5, driveDebounceMs });
  return e;
}
const ok = async (e: LocalEngine, m: string, u: string, b?: unknown) => {
  const r = await e.request(m, u, b);
  assert.ok(r.status < 400, `${m} ${u} -> ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
};
const company = { business_name: 'Acme Traders', address: 'Pune', state_code: '27', gstin: '27AAPFU0939F1ZV', pan: 'AAPFU0939F', mobile: '', email: '', bank_account_name: '', bank_name: '', bank_account_no: '', bank_ifsc: '', default_terms: 'T&C' };
const invoiceBody = (client_id: number) => ({ doc_type: 'TAX_INVOICE', client_id, issue_date: '2026-11-24', items: [{ description: 'Laptop', hsn_sac: '8471', unit: 'PCS', qty: 2, rate_paise: 5000000, gst_rate_bp: 1800 }] });

/** Connect a phone to the fake Google the way the real app does: PKCE consent URL, then the custom-scheme redirect. */
async function connectPhone(e: LocalEngine) {
  await ok(e, 'PUT', '/drive/credentials', { client_id: '999-android.apps.googleusercontent.com' });
  const { auth_url } = await ok(e, 'POST', '/drive/connect', {});
  const u = new URL(auth_url);
  assert.equal(u.searchParams.get('redirect_uri'), 'in.billbook.mobile:/oauth2redirect');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  google.state.challenge = u.searchParams.get('code_challenge')!;
  await e.drive.completeFromRedirect(`in.billbook.mobile:/oauth2redirect?state=${u.searchParams.get('state')}&code=good-code`);
  await ok(e, 'PUT', '/drive/settings', { live_sync: true });
}

/** A PC server instance with its own database, signed in, sharing the same Drive. */
async function desktop(name: string) {
  const root = fs.mkdtempSync(path.join(tmp, `${name}-`));
  const cfg = loadConfig({ BILLBOOK_ROOT: root, JWT_SECRET: 's', BACKUP_EVERY_HOURS: '0', DRIVE_SYNC_DEBOUNCE_MS: '600000', ...google.env } as NodeJS.ProcessEnv);
  const db = openDb(cfg.dbFile);
  dbs.push(db);
  createAdmin(db, name, 'correct-horse-battery', false);
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.dataDir, 'drive.json'), JSON.stringify({ client_id: 'x.apps.googleusercontent.com', client_secret: 'secretsecret', refresh_token: 'rt-1', live_sync: true }));
  const { app, drive } = createApp(db, cfg);
  const server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  servers.push(server);
  return { cfg, db, drive, addr: (server.address() as AddressInfo).port };
}

test('phone app: locked until a password is created; wrong passwords are rejected and throttled', async () => {
  let now = 1_000_000;
  const kv = new MemoryKV();
  const e = await LocalEngine.create({ SQL, kv, schemaSql: schema, saveDelayMs: 5, now: () => now });
  assert.equal((await e.request('GET', '/clients')).status, 401);
  assert.equal((await e.request('GET', '/auth/status')).json.needs_setup, true);
  assert.equal((await e.request('POST', '/auth/login', { username: 'admin', password: 'whatever' })).status, 409); // nothing to log in to yet
  assert.equal((await e.request('POST', '/auth/setup', { password: 'abc' })).status, 422);
  assert.equal((await e.request('POST', '/auth/setup', { password: 'my-phone-pw' })).status, 200);
  assert.equal((await e.request('POST', '/auth/setup', { password: 'again-again' })).status, 409);
  assert.equal((await e.request('GET', '/clients')).status, 200);
  assert.ok(!JSON.stringify([...(await kv.keys())]).includes('my-phone-pw'));
  assert.ok(!(await kv.get('auth') as string).includes('my-phone-pw')); // only a salted hash is stored

  await e.request('POST', '/auth/logout');
  assert.equal((await e.request('GET', '/clients')).status, 401);
  for (let i = 0; i < 5; i++) assert.equal((await e.request('POST', '/auth/login', { username: 'admin', password: 'nope' })).status, 401);
  assert.equal((await e.request('POST', '/auth/login', { username: 'admin', password: 'my-phone-pw' })).status, 429); // locked even with the right password
  now += 61_000;
  assert.equal((await e.request('POST', '/auth/login', { username: 'admin', password: 'my-phone-pw' })).status, 200);
  assert.equal((await e.request('POST', '/auth/change-password', { current_password: 'wrong', new_password: 'brand-new-pw' })).status, 401);
  assert.equal((await e.request('POST', '/auth/change-password', { current_password: 'my-phone-pw', new_password: 'brand-new-pw' })).status, 200);
});

test('phone app: the UI-facing API behaves like the server (validation, CRUD, documents, dashboard) and survives a restart', async () => {
  const kv = new MemoryKV();
  const e = await phone(kv);
  await ok(e, 'POST', '/auth/setup', { password: 'my-phone-pw' });

  assert.equal((await e.request('PUT', '/company', { ...company, gstin: '27AAPFU0939F1ZX' })).status, 422); // bad GSTIN checksum, same message shape as the server
  assert.equal((await e.request('PUT', '/company', company)).status, 200);
  const c = (await ok(e, 'POST', '/clients', { name: 'Remote Co', billing_address: 'Bengaluru', state_code: '29' })).client;
  assert.equal(c.shipping_address, 'Bengaluru');
  await ok(e, 'POST', '/products', { name: 'Laptop', hsn_sac: '8471', unit: 'PCS', default_rate_paise: 5000000, gst_rate_bp: 1800 });

  assert.equal((await ok(e, 'GET', '/documents/next-number?type=TAX_INVOICE')).doc_number, 'INV-001');
  assert.equal((await e.request('POST', '/documents', { ...invoiceBody(c.id), items: [] })).status, 422);
  assert.equal((await e.request('POST', '/documents', { ...invoiceBody(999) })).status, 400);
  const inv = (await ok(e, 'POST', '/documents', invoiceBody(c.id))).document;
  assert.equal(inv.doc_number, 'INV-001');
  assert.equal(inv.igst_paise, 1800000); // Maharashtra -> Karnataka: inter-state
  assert.equal(inv.grand_total_paise, 11800000);
  const q = (await ok(e, 'POST', '/documents', { ...invoiceBody(c.id), doc_type: 'QUOTATION' })).document;
  const conv = await ok(e, 'POST', `/documents/${q.id}/convert`, { issue_date: '2026-11-24', doc_number: 'INV-050' });
  assert.equal(conv.document.doc_number, 'INV-050');
  assert.equal(conv.quotation.status, 'CONVERTED');
  assert.equal((await e.request('POST', `/documents/${q.id}/convert`, { issue_date: '2026-11-24' })).status, 409);
  assert.equal((await e.request('POST', '/documents', { ...invoiceBody(c.id), doc_number: 'inv-050' })).status, 409);
  assert.equal((await ok(e, 'GET', '/documents?type=TAX_INVOICE&q=INV')).total, 2);
  assert.equal((await ok(e, 'GET', '/reports/overview?fy=2026-27')).totals.invoices, 2);
  assert.equal((await e.request('GET', '/reports/overview?fy=bad')).status, 400);
  assert.equal((await e.request('GET', '/nope')).status, 404);

  // the preview HTML is the same template the PC uses
  const html = (await ok(e, 'GET', `/documents/${inv.id}/preview`)).html as string;
  for (const s of ['TAX INVOICE', 'ORIGINAL FOR RECIPIENT', 'BILL TO', 'IGST', 'One Lakh Eighteen Thousand Rupees']) assert.ok(html.includes(s), s);

  // signature upload (FormData, like the real UI) and magic-byte check
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const fd = (bytes: Uint8Array) => { const f = new FormData(); f.append('signature', new Blob([bytes as BlobPart], { type: 'image/png' }), 's.png'); return f; };
  assert.equal((await e.request('POST', '/company/signature', fd(new TextEncoder().encode('<script>')))).status, 400);
  const sig = await ok(e, 'POST', '/company/signature', fd(new Uint8Array(png)));
  assert.match(sig.signature_file, /^signature-[a-z0-9]+\.png$/);
  assert.match((await ok(e, 'GET', '/company/signature')).data_uri, /^data:image\/png;base64,/);
  // invoices snapshot the company details when created, so the signature appears on invoices made after it was uploaded
  const withSig = (await ok(e, 'POST', '/documents', invoiceBody(c.id))).document;
  assert.equal(withSig.doc_number, 'INV-002');
  assert.ok((await e.documentHtml(withSig.id)).includes('data:image/png;base64,')); // signature is embedded in the document

  // everything survives closing and reopening the app
  await e.flush();
  const again = await phone(kv);
  await ok(again, 'POST', '/auth/login', { username: 'admin', password: 'my-phone-pw' });
  assert.equal((await ok(again, 'GET', '/documents?page_size=50')).total, 4);
  assert.equal((await ok(again, 'GET', '/company')).company.business_name, 'Acme Traders');
  assert.equal((await ok(again, 'POST', '/documents', invoiceBody(c.id))).document.doc_number, 'INV-003'); // numbering continues
});

test('phone <-> PC: connect, then data and invoice numbers flow both ways through Drive', async () => {
  const pc = await desktop('pc-one');
  pc.db.prepare(`INSERT INTO company_profile (id, business_name, address, state_code) VALUES (1, 'Acme Traders', 'Pune', '27')`).run();
  pc.db.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES ('PC Client', 'Pune', '27')`).run();
  createDocument(pc.db, { doc_type: 'TAX_INVOICE', client_id: 1, issue_date: '2026-11-24', items: [{ description: 'X', hsn_sac: '8471', unit: 'PCS', qty: 1, rate_paise: 10000, gst_rate_bp: 1800 }] });
  assert.equal((await pc.drive.cycle('login')).action, 'pushed');

  const p = await phone();
  await ok(p, 'POST', '/auth/setup', { password: 'my-phone-pw' });
  await connectPhone(p);
  const st = (await ok(p, 'GET', '/drive/status'));
  assert.equal(st.connected, true);
  assert.equal(st.account, 'owner@example.com');

  // PC -> phone
  const r1 = (await ok(p, 'POST', '/drive/sync-cycle', { reason: 'login' })).result;
  assert.equal(r1.action, 'pulled');
  assert.equal((await ok(p, 'GET', '/company')).company.business_name, 'Acme Traders');
  assert.deepEqual((await ok(p, 'GET', '/clients')).clients.map((c: any) => c.name), ['PC Client']);
  assert.equal((await ok(p, 'GET', '/documents')).total, 1);
  assert.equal((await ok(p, 'POST', '/auth/login', { username: 'admin', password: 'my-phone-pw' })).user.username, 'admin'); // phone login untouched by the sync
  assert.equal((await ok(p, 'POST', '/drive/sync-cycle', { reason: 'login' })).result.action, 'none');

  // phone -> PC (including the invoice counter)
  const made = (await ok(p, 'POST', '/documents', invoiceBody(1))).document;
  assert.equal(made.doc_number, 'INV-002');
  assert.equal((await ok(p, 'POST', '/drive/sync-cycle', { reason: 'manual' })).result.action, 'pushed');
  assert.equal(google.latest()!.appProperties.device, 'Pixel 8');
  assert.equal((await pc.drive.cycle('login')).action, 'pulled');
  assert.equal((pc.db.prepare('SELECT COUNT(*) AS n FROM documents').get() as any).n, 2);
  assert.equal(createDocument(pc.db, { doc_type: 'TAX_INVOICE', client_id: 1, issue_date: '2026-11-24', items: [{ description: 'Y', hsn_sac: '8471', unit: 'PCS', qty: 1, rate_paise: 10000, gst_rate_bp: 1800 }] }).doc_number, 'INV-003');
  assert.deepEqual((pc.db.prepare('SELECT username FROM admins').all() as any[]).map((a) => a.username), ['pc-one']); // PC login untouched too
  assert.equal((pc.db.prepare('PRAGMA integrity_check').get() as any).integrity_check, 'ok');

  // the file on Drive never contains any login (neither the PC's nor the phone's)
  const snapshot = new Uint8Array((await import('node:zlib')).gunzipSync(google.latest()!.data));
  const check = new SQL.Database(snapshot);
  assert.equal(check.exec('SELECT COUNT(*) FROM admins')[0].values[0][0], 0);
  check.close();
});

test('phone: conflicts are detected and resolved without losing the other side', async () => {
  const pc = await desktop('pc-two');
  const p = await phone(new MemoryKV(), 'Pixel 8');
  await ok(p, 'POST', '/auth/setup', { password: 'my-phone-pw' });
  await connectPhone(p);
  assert.equal((await ok(p, 'POST', '/drive/sync-cycle', { reason: 'login' })).result.action, 'pulled'); // takes whatever the previous test left on Drive
  await pc.drive.cycle('login');

  // both sides change something
  pc.db.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES ('Added on PC', 'x', '27')`).run();
  assert.equal((await pc.drive.cycle('manual')).action, 'pushed');
  await ok(p, 'POST', '/clients', { name: 'Added on phone', billing_address: 'x', state_code: '27' });
  assert.equal((await ok(p, 'POST', '/drive/sync-cycle', { reason: 'login' })).result.action, 'conflict');
  assert.ok((await ok(p, 'GET', '/drive/status')).conflict);
  assert.ok((await ok(p, 'GET', '/clients')).clients.some((c: any) => c.name === 'Added on phone')); // nothing overwritten yet

  // "use Drive": the phone's own change is kept as a local backup
  assert.equal((await ok(p, 'POST', '/drive/resolve', { choice: 'drive' })).result.action, 'pulled');
  const names = (await ok(p, 'GET', '/clients')).clients.map((c: any) => c.name);
  assert.ok(names.includes('Added on PC') && !names.includes('Added on phone'));
  const backups = (await ok(p, 'GET', '/backups')).backups;
  assert.ok(backups.length >= 1);
  const kept = new SQL.Database((await p.kv.get(backups[0].file)) as Uint8Array);
  assert.ok(JSON.stringify(kept.exec('SELECT name FROM clients')[0].values).includes('Added on phone'));
  kept.close();
  assert.equal((await ok(p, 'GET', '/drive/status')).conflict, null);

  // "keep this device" overwrites Drive with the phone's data
  await ok(p, 'POST', '/clients', { name: 'Phone wins', billing_address: 'x', state_code: '27' });
  pc.db.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES ('PC loses', 'x', '27')`).run();
  await pc.drive.cycle('manual');
  assert.equal((await ok(p, 'POST', '/drive/sync-cycle', { reason: 'login' })).result.action, 'conflict');
  assert.equal((await ok(p, 'POST', '/drive/resolve', { choice: 'local' })).result.action, 'pushed');
  assert.equal((await pc.drive.cycle('login')).action, 'pulled');
  const pcNames = (pc.db.prepare('SELECT name FROM clients').all() as any[]).map((c) => c.name);
  assert.ok(pcNames.includes('Phone wins') && !pcNames.includes('PC loses'));

  // background runs never pull under a working user
  pc.db.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES ('Later from PC', 'x', '27')`).run();
  await pc.drive.cycle('manual');
  assert.equal((await p.drive.cycle('change')).action, 'remote_newer');
});

test('phone: signature image travels both ways; newer-schema copies are refused; revoked access is explained', async () => {
  const pc = await desktop('pc-three');
  pc.db.prepare(`INSERT INTO company_profile (id, business_name, address, state_code, signature_file) VALUES (1, 'Sig Co', 'Pune', '27', 'signature-pcsig1.png')`).run();
  fs.mkdirSync(pc.cfg.uploadDir, { recursive: true });
  fs.writeFileSync(path.join(pc.cfg.uploadDir, 'signature-pcsig1.png'), Buffer.from('PC-SIGNATURE-BYTES'));
  const p = await phone();
  await ok(p, 'POST', '/auth/setup', { password: 'my-phone-pw' });
  await connectPhone(p);
  await p.drive.cycle('login'); // pull whatever is there, so the next conflict-free push works
  // PC pushes with its signature; the phone (still unchanged) pulls it
  assert.equal((await pc.drive.cycle('manual')).action, 'conflict'); // PC has data but a different history
  assert.equal((await pc.drive.resolve('local')).action, 'pushed');
  assert.equal((await p.drive.cycle('login')).action, 'pulled');
  assert.equal(new TextDecoder().decode((await p.kv.get('file:signature-pcsig1.png')) as Uint8Array), 'PC-SIGNATURE-BYTES');
  assert.match((await ok(p, 'GET', '/company/signature')).data_uri, /^data:image\/png;base64,/);

  // newer schema on Drive -> refused, nothing changes
  await ok(p, 'POST', '/clients', { name: 'Trigger', billing_address: 'x', state_code: '27' });
  await p.drive.cycle('manual');
  await pc.drive.cycle('login');
  pc.db.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES ('From PC again', 'x', '27')`).run();
  await pc.drive.cycle('manual');
  google.latest()!.appProperties.schema = '99';
  const before = (await ok(p, 'GET', '/clients')).clients.length;
  const r = (await ok(p, 'POST', '/drive/sync-cycle', { reason: 'login' })).result;
  assert.equal(r.action, 'error');
  assert.match(r.message, /newer version/i);
  assert.equal((await ok(p, 'GET', '/clients')).clients.length, before);
  google.latest()!.appProperties.schema = '3';

  // revoked access
  google.state.revoked = true;
  const rr = await p.request('POST', '/drive/sync', {});
  assert.equal(rr.status, 401);
  assert.equal(rr.json.error.code, 'DRIVE_RECONNECT');
  assert.equal((await ok(p, 'GET', '/drive/status')).connected, false);
  google.state.revoked = false;
});

test('phone: saving schedules a debounced push; flush() (app goes to background / logout) pushes at once', async () => {
  const p = await phone(new MemoryKV(), 'Pixel 8', 40);
  await ok(p, 'POST', '/auth/setup', { password: 'my-phone-pw' });
  await ok(p, 'PUT', '/company', company);
  await connectPhone(p);
  await p.drive.cycle('login'); // pushes (Drive holds someone else's data or none; either way we end up in sync)
  await p.drive.resolve('local');
  const rev = () => google.latest()?.appProperties.rev;
  const before = rev();
  await ok(p, 'POST', '/clients', { name: 'Saved on phone', billing_address: 'x', state_code: '27' });
  for (let i = 0; i < 60 && rev() === before; i++) await new Promise((r) => setTimeout(r, 50));
  assert.notEqual(rev(), before); // pushed by itself shortly after the save
  for (let i = 0; i < 40 && p.drive.status().syncing; i++) await new Promise((r) => setTimeout(r, 25));

  const q = await phone(new MemoryKV(), 'Pixel 8', 600_000);
  await ok(q, 'POST', '/auth/setup', { password: 'my-phone-pw' });
  await connectPhone(q);
  await q.drive.cycle('login'); // pulls
  const mid = rev();
  await ok(q, 'POST', '/clients', { name: 'Unsynced at background', billing_address: 'x', state_code: '27' });
  await q.drive.flush(5000);
  assert.notEqual(rev(), mid);
});

test('phone: dated backup copies, disconnect, and database export/import', async () => {
  const p = await phone();
  await ok(p, 'POST', '/auth/setup', { password: 'my-phone-pw' });
  await ok(p, 'PUT', '/company', company);
  await connectPhone(p);
  await ok(p, 'PUT', '/drive/settings', { keep_remote: 2 });
  for (let i = 0; i < 3; i++) assert.equal((await p.request('POST', '/drive/sync', {})).status, 201);
  assert.equal(google.backups().length, 2); // retention
  assert.equal((await ok(p, 'GET', '/drive/files')).files.length, 2);

  // export, then restore into a different phone
  const bytes = p.exportDatabase();
  const other = await phone();
  await ok(other, 'POST', '/auth/setup', { password: 'other-phone-pw' });
  await assert.rejects(other.importDatabase(new TextEncoder().encode('not a database file at all')), /not a BillBook database/);
  await other.importDatabase(bytes);
  assert.equal((await ok(other, 'GET', '/company')).company.business_name, 'Acme Traders');
  assert.ok((await ok(other, 'GET', '/backups')).backups.length >= 1); // the previous data was saved first

  // a database file created by the PC server opens on the phone too
  const pc = await desktop('pc-four');
  pc.db.prepare(`INSERT INTO company_profile (id, business_name, address, state_code) VALUES (1, 'From the PC file', 'Pune', '27')`).run();
  const copy = path.join(tmp, 'pc-copy.db');
  pc.db.prepare('VACUUM INTO ?').run(copy);
  await other.importDatabase(new Uint8Array(fs.readFileSync(copy)));
  assert.equal((await ok(other, 'GET', '/company')).company.business_name, 'From the PC file');

  const d = await ok(p, 'POST', '/drive/disconnect', {});
  assert.equal(d.connected, false);
  assert.equal(google.state.revokeCalls >= 1, true);
  assert.equal((await p.request('POST', '/drive/sync', {})).status, 409);
});
