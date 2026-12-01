import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db/connection.ts';
import { createApp } from '../src/app.ts';
import { createAdmin } from '../src/services/auth.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'billbook-'));
const cfg = loadConfig({ BILLBOOK_ROOT: tmp, JWT_SECRET: 'test-secret', BACKUP_EVERY_HOURS: '0' } as NodeJS.ProcessEnv);
const db = openDb(cfg.dbFile);
const { app, pdf } = createApp(db, cfg);
let server: Server;
let base = '';
let cookie = '';

before(async () => {
  createAdmin(db, 'admin', 'correct-horse-battery', false);
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(async () => {
  await pdf.close();
  server.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function api(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') ?? '';
  return { res, status: res.status, json: type.includes('json') ? await res.json() : null, setCookie: res.headers.get('set-cookie') };
}

test('protected routes require login; bad credentials rejected', async () => {
  assert.equal((await api('GET', '/clients')).status, 401);
  assert.equal((await api('POST', '/auth/login', { username: 'admin', password: 'nope' })).status, 401);
  const ok = await api('POST', '/auth/login', { username: 'admin', password: 'correct-horse-battery' });
  assert.equal(ok.status, 200);
  assert.match(ok.setCookie!, /HttpOnly/i);
  assert.match(ok.setCookie!, /SameSite=Strict/i);
  cookie = ok.setCookie!.split(';')[0];
  assert.equal((await api('GET', '/auth/me')).json.user.username, 'admin');
});

test('foreign Origin is rejected on writes', async () => {
  const r = await api('POST', '/clients', {}, { Origin: 'https://evil.example' });
  assert.equal(r.status, 403);
});

let clientId = 0;
let qid = 0;

test('masters: company, validation, client, product', async () => {
  const bad = await api('PUT', '/company', { business_name: 'X', address: '', state_code: '27', gstin: '27AAPFU0939F1ZX', pan: '', mobile: '', email: '', bank_account_name: '', bank_name: '', bank_account_no: '', bank_ifsc: '', default_terms: '' });
  assert.equal(bad.status, 422);
  const good = await api('PUT', '/company', { business_name: 'Acme Traders', address: 'Pune\nMH', state_code: '27', gstin: '27AAPFU0939F1ZV', pan: 'AAPFU0939F', mobile: '9876543210', email: 'a@b.in', bank_account_name: 'Acme', bank_name: 'HDFC', bank_account_no: '123456', bank_ifsc: 'HDFC0001234', default_terms: '1. Goods once sold\n2. Subject to Pune jurisdiction' });
  assert.equal(good.status, 200);

  const c = await api('POST', '/clients', { name: 'Remote Co', billing_address: 'Bengaluru', state_code: '29' });
  assert.equal(c.status, 201);
  assert.equal(c.json.client.shipping_address, 'Bengaluru'); // same-as-billing default copies address
  clientId = c.json.client.id;
  const p = await api('POST', '/products', { name: 'Laptop', hsn_sac: '8471', unit: 'PCS', default_rate_paise: 5000000, gst_rate_bp: 1800 });
  assert.equal(p.status, 201);
});

test('signature upload checks magic bytes', async () => {
  const send = async (bytes: Buffer, name: string) => {
    const fd = new FormData();
    fd.append('signature', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), name);
    return fetch(`${base}/company/signature`, { method: 'POST', headers: { cookie }, body: fd });
  };
  assert.equal((await send(Buffer.from('<script>alert(1)</script>'), 'x.png')).status, 400);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const ok = await send(png, 'sig.png');
  assert.equal(ok.status, 200);
  assert.equal(fs.readdirSync(cfg.uploadDir).length, 1);
  assert.equal((await api('GET', '/company/signature')).status, 200);
});

test('documents: create quotation, convert, double-convert conflicts, list', async () => {
  const body = { doc_type: 'QUOTATION', client_id: clientId, issue_date: '2026-04-01', due_date: '2026-04-30',
    items: [{ description: 'Laptop', hsn_sac: '8471', unit: 'PCS', qty: 2, rate_paise: 5000000, gst_rate_bp: 1800 }] };
  const q = await api('POST', '/documents', body);
  assert.equal(q.status, 201);
  assert.equal(q.json.document.doc_number, 'QTN-001');
  assert.equal(q.json.document.igst_paise, 1800000);
  qid = q.json.document.id;

  assert.equal((await api('POST', '/documents', { ...body, items: [] })).status, 422);
  assert.equal((await api('POST', '/documents', { ...body, client_id: 999 })).status, 400);

  assert.equal((await api('POST', '/documents', { ...body, doc_number: 'bad number!' })).status, 422);
  assert.equal((await api('GET', '/documents/next-number?type=TAX_INVOICE')).json.doc_number, 'INV-001');

  const conv = await api('POST', `/documents/${qid}/convert`, { issue_date: '2026-04-05' });
  assert.equal(conv.status, 201);
  assert.equal(conv.json.document.doc_number, 'INV-001');
  assert.equal(conv.json.quotation.status, 'CONVERTED');
  assert.equal((await api('POST', `/documents/${qid}/convert`, { issue_date: '2026-04-05' })).status, 409);

  const list = await api('GET', '/documents?type=TAX_INVOICE&q=INV');
  assert.equal(list.json.total, 1);
  assert.equal(list.json.rows[0].client_name, 'Remote Co');
});

test('preview HTML contains the GST layout blocks', async () => {
  const r = await fetch(`${base}/documents/${qid + 1}/preview`, { headers: { cookie } });
  const html = await r.text();
  for (const s of ['TAX INVOICE', 'ORIGINAL FOR RECIPIENT', 'BILL TO', 'SHIP TO', 'HSN/SAC', 'IGST', 'Total Amount (in words)', 'BANK DETAILS', 'TERMS AND CONDITIONS', 'Authorized Signatory', '1,18,000.00', 'One Lakh Eighteen Thousand Rupees']) {
    assert.ok(html.includes(s), `missing ${s}`);
  }
});

test('backup: VACUUM INTO snapshot is a valid, complete database; traversal blocked', async () => {
  const b = await api('POST', '/backups');
  assert.equal(b.status, 201);
  const file = path.join(cfg.backupDir, b.json.backup.file);
  const snap = new DatabaseSync(file, { readOnly: true });
  assert.equal((snap.prepare('SELECT COUNT(*) AS n FROM documents').get() as any).n, 2);
  snap.close();
  assert.equal((await api('GET', `/backups/${b.json.backup.file}`)).res.status, 200);
  assert.equal((await api('GET', '/backups/..%2F..%2Fbilling.db')).status, 400);
  assert.equal((await api('GET', '/backups')).json.backups.length, 1);
});

test('PDF export returns an A4 PDF (skipped without Chrome/Edge)', async (t) => {
  const r = await fetch(`${base}/documents/${qid + 1}/pdf`, { headers: { cookie } });
  if (r.status === 500) return t.skip('no Chromium available');
  assert.equal(r.status, 200);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  fs.writeFileSync(path.join(os.tmpdir(), 'billbook-sample.pdf'), buf);
});
