// One-time codes (OTP) for password reset and recovery-email verification. Runtime-neutral: the Node server keeps the
// state in memory, the phone app keeps it in its local storage. Only a salted hash of the code is ever stored.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { HttpError } from '../lib/errors.ts';

export const OTP_TTL_MS = 10 * 60_000;
export const OTP_RESEND_MS = 60_000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_MAX_SENDS_PER_HOUR = 5;

export type OtpPurpose = 'reset' | 'verify-email';

export interface OtpState {
  purpose: OtpPurpose;
  target: string; // the email address the code was sent to
  salt: string;
  hash: string;
  expires: number;
  attempts: number;
  sent_at: number;
  sends: number[]; // timestamps of recent sends (kept across re-issues for the hourly cap)
}

export interface OtpStore {
  get(key: string): Promise<OtpState | undefined>;
  set(key: string, state: OtpState): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemoryOtpStore implements OtpStore {
  private m = new Map<string, OtpState>();
  async get(key: string) { return this.m.get(key); }
  async set(key: string, state: OtpState) { this.m.set(key, state); }
  async delete(key: string) { this.m.delete(key); }
}

function randomCode(): string {
  const a = new Uint32Array(1);
  do { crypto.getRandomValues(a); } while (a[0]! >= 4_000_000_000); // 4e9 is a multiple of 1e6: no modulo bias
  return String(a[0]! % 1_000_000).padStart(6, '0');
}

const digest = (salt: string, purpose: string, target: string, code: string) =>
  bytesToHex(sha256(new TextEncoder().encode(`${salt}|${purpose}|${target}|${code}`)));

const sameHex = (a: string, b: string) => {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

/** Creates a fresh 6-digit code for `key` and returns it (the caller emails it). Enforces resend delay and hourly cap. */
export async function issueOtp(store: OtpStore, key: string, purpose: OtpPurpose, target: string, now = Date.now()): Promise<string> {
  const prev = await store.get(key);
  if (prev && now - prev.sent_at < OTP_RESEND_MS) {
    const wait = Math.ceil((OTP_RESEND_MS - (now - prev.sent_at)) / 1000);
    throw new HttpError(429, 'OTP_COOLDOWN', `Please wait ${wait} seconds before asking for another code.`);
  }
  const sends = (prev?.sends ?? []).filter((t) => t > now - 3_600_000);
  if (sends.length >= OTP_MAX_SENDS_PER_HOUR) throw new HttpError(429, 'OTP_LIMIT', 'Too many codes requested. Try again in an hour.');
  const code = randomCode();
  const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(8)));
  await store.set(key, { purpose, target, salt, hash: digest(salt, purpose, target, code), expires: now + OTP_TTL_MS, attempts: 0, sent_at: now, sends: [...sends, now] });
  return code;
}

/** Verifies a code. On success the code is consumed and the address it was sent to is returned. */
export async function checkOtp(store: OtpStore, key: string, purpose: OtpPurpose, code: string, now = Date.now()): Promise<string> {
  const st = await store.get(key);
  if (!st || st.purpose !== purpose) throw new HttpError(400, 'NO_CODE', 'Ask for a new code first.');
  if (now > st.expires) { await store.delete(key); throw new HttpError(410, 'CODE_EXPIRED', 'That code has expired. Ask for a new one.'); }
  if (!/^\d{6}$/.test(code) || !sameHex(digest(st.salt, purpose, st.target, code), st.hash)) {
    st.attempts += 1;
    if (st.attempts >= OTP_MAX_ATTEMPTS) {
      await store.delete(key);
      throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many wrong codes. Ask for a new code.');
    }
    await store.set(key, st);
    throw new HttpError(401, 'INVALID_CODE', `Incorrect code. ${OTP_MAX_ATTEMPTS - st.attempts} attempt(s) left.`);
  }
  await store.delete(key);
  return st.target;
}

export interface Mail { to: string; subject: string; text: string; html: string }
export interface Mailer { send(mail: Mail): Promise<void> }

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function otpMail(purpose: OtpPurpose, to: string, code: string): Mail {
  const minutes = OTP_TTL_MS / 60_000;
  const why = purpose === 'reset' ? 'reset your BillBook password' : 'verify this email address for BillBook';
  const subject = `${code} is your BillBook verification code`;
  const text = `Your BillBook code to ${why} is ${code}.\n\nIt is valid for ${minutes} minutes. If you did not ask for it, ignore this email; your password has not changed.`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111">
<p>Your BillBook code to ${esc(why)}:</p>
<p style="font-size:30px;letter-spacing:6px;font-weight:bold;margin:12px 0">${esc(code)}</p>
<p>It is valid for ${minutes} minutes. If you did not ask for it, ignore this email; your password has not changed.</p></div>`;
  return { to, subject, text, html };
}

export interface SmtpSettings { host: string; port: number; secure: boolean; user: string; password: string; from_email: string; from_name: string }

export function testMail(to: string): Mail {
  return {
    to, subject: 'BillBook test email', text: 'Your email settings work. BillBook can now send password-reset codes.',
    html: '<p style="font-family:Arial,sans-serif">Your email settings work. BillBook can now send password-reset codes.</p>',
  };
}
