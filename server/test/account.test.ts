import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db/connection.ts';
import { createApp } from '../src/app.ts';
import { createAdmin, createAuth } from '../src/services/auth.ts';
import { createAccountService } from '../src/services/account.ts';
import { MemoryOtpStore, checkOtp, issueOtp, type Mail, type Mailer } from '../src/services/otp.ts';
import { identifierKeys, maskEmail, normalizeMobile } from '../../shared/identity.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'billbook-acct-'));
const cfg = loadConfig({ BILLBOOK_ROOT: tmp, JWT_SECRET: 'test-secret', BACKUP_EVERY_HOURS: '0' } as NodeJS.ProcessEnv);
const db = openDb(cfg.dbFile);
const inbox: Mail[] = [];
const mailer: Mailer = { async send(m) { inbox.push(m); } };
const { app, pdf } = createApp(db, cfg, { mailer });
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

async function api(method: string, url: string, body?: unknown, withCookie = true) {
  const res = await fetch(base + url, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(withCookie && cookie ? { cookie } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (res.headers.get('content-type') ?? '').includes('json') ? await res.json() : null, setCookie: res.headers.get('set-cookie') };
}
const login = async (username: string, password: string) => {
  const r = await api('POST', '/auth/login', { username, password }, false);
  if (r.status === 200) cookie = r.setCookie!.split(';')[0]!;
  return r;
};
const lastCode = () => /\b(\d{6})\b/.exec(inbox.at(-1)!.text)![1]!;

test('identifiers: Indian mobile formats, email, masking', () => {
  for (const m of ['9876543210', '+91 98765 43210', '919876543210', '09876543210', '98765-43210']) assert.equal(normalizeMobile(m), '9876543210', m);
  for (const m of ['1234567890', '98765432', '+1 9876543210', 'abc']) assert.equal(normalizeMobile(m), null, m);
  assert.deepEqual(identifierKeys('  Me@Example.COM '), { username: 'Me@Example.COM', email: 'me@example.com', mobile: null });
  assert.equal(maskEmail('dilip@gmail.com'), 'd****@g****.com');
});

test('OTP: single use, expiry, wrong-code limit, resend delay', async () => {
  const store = new MemoryOtpStore();
  const t0 = 1_000_000;
  const code = await issueOtp(store, 'k', 'reset', 'a@b.in', t0);
  await assert.rejects(issueOtp(store, 'k', 'reset', 'a@b.in', t0 + 5_000), /wait/);
  assert.equal(await checkOtp(store, 'k', 'reset', code, t0 + 1000), 'a@b.in');
  await assert.rejects(checkOtp(store, 'k', 'reset', code, t0 + 2000), /new code/); // consumed

  const c2 = await issueOtp(store, 'k', 'reset', 'a@b.in', t0 + 100_000);
  const wrong = c2 === '000000' ? '000001' : '000000';
  for (let i = 0; i < 4; i++) await assert.rejects(checkOtp(store, 'k', 'reset', wrong, t0 + 101_000), /Incorrect/);
  await assert.rejects(checkOtp(store, 'k', 'reset', wrong, t0 + 101_000), /Too many/);
  await assert.rejects(checkOtp(store, 'k', 'reset', c2, t0 + 101_000), /new code/); // burned even for the right code

  const c3 = await issueOtp(store, 'k', 'reset', 'a@b.in', t0 + 300_000);
  await assert.rejects(checkOtp(store, 'k', 'reset', c3, t0 + 300_000 + 11 * 60_000), /expired/);
  const c4 = await issueOtp(store, 'x', 'verify-email', 'a@b.in', t0);
  await assert.rejects(checkOtp(store, 'x', 'reset', c4, t0), /new code/); // purposes are not interchangeable
});

test('forgot password is refused until email sending and a recovery email are set up', async () => {
  const r = await api('POST', '/auth/forgot', { identifier: 'admin' }, false);
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'RECOVERY_NOT_SET_UP');
  assert.equal(inbox.length, 0);
  const unknown = await api('POST', '/auth/forgot', { identifier: 'nobody' }, false);
  assert.equal(unknown.status, 200); // does not reveal whether the account exists
  assert.equal(inbox.length, 0);
});

test('account: profile, SMTP settings, verified recovery email', async () => {
  assert.equal((await login('admin', 'correct-horse-battery')).status, 200);

  const bad = await api('PUT', '/account', { username: 'ad', mobile: '' });
  assert.equal(bad.status, 422);
  const badMobile = await api('PUT', '/account', { username: 'admin', mobile: '12345' });
  assert.equal(badMobile.status, 422);
  const prof = await api('PUT', '/account', { username: 'admin', mobile: '+91 98765 43210' });
  assert.equal(prof.json.mobile, '9876543210');

  // Needs mail settings first
  assert.equal((await api('POST', '/account/email/send-code', { email: 'owner@example.com', current_password: 'correct-horse-battery' })).status, 409);
  const smtp = await api('PUT', '/account/smtp', { host: 'smtp.example.com', port: 465, secure: true, user: 'u', password: 'super-secret-app-password', from_email: 'owner@example.com', from_name: 'BillBook' });
  assert.equal(smtp.status, 200);
  assert.equal(smtp.json.smtp.has_password, true);
  assert.ok(!JSON.stringify((await api('GET', '/account')).json).includes('super-secret'));
  assert.ok(!fs.readFileSync(path.join(cfg.dataDir, 'smtp.json'), 'utf8').includes('super-secret')); // encrypted at rest
  // saving again without a password keeps the stored one
  await api('PUT', '/account/smtp', { host: 'smtp.example.com', port: 587, secure: false, user: 'u', from_email: 'owner@example.com' });
  assert.equal((await api('GET', '/account')).json.smtp.has_password, true);

  // Changing the recovery email needs the current password and a code sent to the NEW address
  assert.equal((await api('POST', '/account/email/send-code', { email: 'owner@example.com', current_password: 'wrong' })).status, 401);
  const sent = await api('POST', '/account/email/send-code', { email: 'Owner@Example.com', current_password: 'correct-horse-battery' });
  assert.equal(sent.status, 200);
  assert.equal(inbox.at(-1)!.to, 'owner@example.com');
  assert.equal((await api('GET', '/account')).json.email, null); // not saved until verified
  assert.equal((await api('POST', '/account/email/verify', { code: lastCode() === '000000' ? '000001' : '000000' })).status, 401);
  const ok = await api('POST', '/account/email/verify', { code: lastCode() });
  assert.equal(ok.json.email, 'owner@example.com');

  const test = await api('POST', '/account/smtp/test', {});
  assert.equal(test.json.to, 'owner@example.com');
  assert.match(inbox.at(-1)!.subject, /test/i);
});

test('login works with username, email or mobile (any format)', async () => {
  for (const id of ['admin', 'ADMIN', 'owner@example.com', 'Owner@Example.com', '9876543210', '+91 98765-43210', '09876543210']) {
    assert.equal((await login(id, 'correct-horse-battery')).status, 200, id);
  }
  assert.equal((await login('owner@example.com', 'wrong')).status, 401);
  assert.equal((await login('9999999999', 'correct-horse-battery')).status, 401);
});

test('forgot password: emailed code resets the password and signs out old sessions', async () => {
  assert.equal((await login('admin', 'correct-horse-battery')).status, 200);
  const oldCookie = cookie;

  const f = await api('POST', '/auth/forgot', { identifier: '9876543210' }, false); // identified by mobile, code goes to email
  assert.equal(f.status, 200);
  assert.equal(f.json.hint, 'o****@e*****.com');
  assert.equal(inbox.at(-1)!.to, 'owner@example.com');
  assert.equal((await api('POST', '/auth/forgot', { identifier: 'admin' }, false)).status, 429); // resend delay
  const code = lastCode();

  const wrong = await api('POST', '/auth/reset', { identifier: 'admin', code: code === '000000' ? '000001' : '000000', new_password: 'a-brand-new-password' }, false);
  assert.equal(wrong.status, 401);
  assert.equal((await api('POST', '/auth/reset', { identifier: 'admin', code, new_password: 'short' }, false)).status, 422);
  const done = await api('POST', '/auth/reset', { identifier: 'owner@example.com', code, new_password: 'a-brand-new-password' }, false);
  assert.equal(done.status, 200);
  assert.equal((await api('POST', '/auth/reset', { identifier: 'admin', code, new_password: 'another-password-123' }, false)).status, 400); // code is single use

  assert.equal((await login('admin', 'correct-horse-battery')).status, 401);
  assert.equal((await api('GET', '/clients', undefined, false)).status, 401);
  cookie = oldCookie;
  assert.equal((await api('GET', '/clients')).status, 401); // the session from before the reset is revoked
  assert.equal((await login('owner@example.com', 'a-brand-new-password')).status, 200);
});


test('failed delivery discards the code so the user can retry at once', async () => {
  const db2 = openDb(':memory:');
  createAdmin(db2, 'admin', 'correct-horse-battery', false);
  db2.prepare("UPDATE admins SET email = 'o@e.in' WHERE username = 'admin'").run();
  const smtpStub = { get: () => ({ host: 'h', port: 1, secure: true, user: '', password: '', from_email: 'o@e.in', from_name: 'B' }), describe: () => ({}) } as any;
  let fail = true;
  const sent: Mail[] = [];
  const svc = createAccountService(db2, createAuth(db2, cfg), smtpStub, { async send(m) { if (fail) throw new Error('smtp down'); sent.push(m); } });
  await assert.rejects(svc.forgot('admin', '1.1.1.1'), /smtp down/);
  fail = false;
  assert.equal((await svc.forgot('admin', '1.1.1.1')).sent, true); // no 60 s cooldown after a failed send
  assert.equal(sent.length, 1);
  db2.close();
});
