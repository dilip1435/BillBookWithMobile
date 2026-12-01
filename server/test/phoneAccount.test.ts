import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import initSqlJs from 'sql.js';
import { LocalEngine } from '../../client/src/local/engine.ts';
import { MemoryKV } from '../../client/src/local/kv.ts';
import type { Mail } from '../src/services/otp.ts';

const SQL = await initSqlJs();
const schema = fs.readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8');
const inbox: Mail[] = [];
const sent: unknown[] = [];

const boot = (kv: MemoryKV, now = () => Date.now()) =>
  LocalEngine.create({ SQL, kv, schemaSql: schema, saveDelayMs: 5, now, sendMail: async (settings, mail) => { sent.push(settings); inbox.push(mail); } });
const call = async (e: LocalEngine, m: string, u: string, b?: unknown) => e.request(m, u, b);
const code = () => /\b(\d{6})\b/.exec(inbox.at(-1)!.text)![1]!;
const smtp = { host: 'smtp.example.com', port: 465, secure: true, user: 'u', password: 'app-pass', from_email: 'owner@example.com', from_name: 'BillBook' };

test('phone: recovery email, login by email/mobile, forgot + reset (code survives an app restart)', async () => {
  const kv = new MemoryKV();
  let clock = 1_000_000_000_000;
  let e = await boot(kv, () => clock);
  assert.equal((await call(e, 'POST', '/auth/setup', { password: 'first-pass' })).status, 200);

  // email can only be added once mail settings exist, and only after proving the address with a code
  assert.equal((await call(e, 'POST', '/account/email/send-code', { email: 'owner@example.com', current_password: 'first-pass' })).status, 409);
  assert.equal((await call(e, 'PUT', '/account/smtp', smtp)).status, 200);
  assert.equal((await call(e, 'POST', '/account/email/send-code', { email: 'owner@example.com', current_password: 'nope' })).status, 401);
  assert.equal((await call(e, 'POST', '/account/email/send-code', { email: 'Owner@Example.com', current_password: 'first-pass' })).status, 200);
  assert.equal(inbox.at(-1)!.to, 'owner@example.com');
  assert.equal((await call(e, 'GET', '/account')).json.email, null);
  assert.equal((await call(e, 'POST', '/account/email/verify', { code: code() })).json.email, 'owner@example.com');
  assert.equal((await call(e, 'PUT', '/account', { username: 'admin', mobile: '+91 98765 43210' })).json.mobile, '9876543210');
  assert.ok(!JSON.stringify((await call(e, 'GET', '/account')).json).includes('app-pass')); // password is never sent to the UI
  assert.equal(sent.length, 1);

  for (const id of ['admin', 'owner@example.com', '9876543210', '09876543210']) {
    e.auth.logout();
    assert.equal((await call(e, 'POST', '/auth/login', { username: id, password: 'first-pass' })).status, 200, id);
  }
  e.auth.logout();

  // forgot password while signed out
  assert.equal((await call(e, 'POST', '/auth/forgot', { identifier: 'nobody' })).json.hint, null);
  const f = await call(e, 'POST', '/auth/forgot', { identifier: '9876543210' });
  assert.equal(f.json.hint, 'o****@e*****.com');
  const otp = code();

  e = await boot(kv, () => clock); // the app was killed while the user checked their email
  assert.equal((await call(e, 'POST', '/auth/reset', { identifier: 'admin', code: otp === '000000' ? '000001' : '000000', new_password: 'second-pass' })).status, 401);
  assert.equal((await call(e, 'POST', '/auth/reset', { identifier: 'admin', code: otp, new_password: 'abc' })).status, 422);
  assert.equal((await call(e, 'POST', '/auth/reset', { identifier: 'owner@example.com', code: otp, new_password: 'second-pass' })).status, 200);
  assert.equal((await call(e, 'POST', '/auth/reset', { identifier: 'admin', code: otp, new_password: 'third-pass' })).status, 400); // single use

  assert.equal((await call(e, 'POST', '/auth/login', { username: 'admin', password: 'first-pass' })).status, 401);
  assert.equal((await call(e, 'POST', '/auth/login', { username: 'owner@example.com', password: 'second-pass' })).status, 200);

  // expiry
  e.auth.logout();
  clock += 5 * 60_000;
  await call(e, 'POST', '/auth/forgot', { identifier: 'admin' });
  clock += 11 * 60_000;
  assert.equal((await call(e, 'POST', '/auth/reset', { identifier: 'admin', code: code(), new_password: 'fourth-pass' })).status, 410);
});

test('phone: forgot password without email set up explains what to do', async () => {
  const e = await boot(new MemoryKV());
  await call(e, 'POST', '/auth/setup', { password: 'first-pass' });
  e.auth.logout();
  const r = await call(e, 'POST', '/auth/forgot', { identifier: 'admin' });
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'RECOVERY_NOT_SET_UP');
});
