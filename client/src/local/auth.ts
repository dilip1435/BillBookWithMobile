import { HttpError } from '../../../server/src/lib/errors.ts';
import { identifierKeys, normalizeEmail } from '../../../shared/identity.ts';
import { getJson, putJson, type KV } from './kv.ts';

const ITERATIONS = 150_000;
const enc = new TextEncoder();

const toB64 = (b: Uint8Array) => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations }, key, 256));
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]); // both are hashes of equal length

interface Credentials { username: string; salt: string; hash: string; iterations: number; email?: string | null; mobile?: string | null }

/** Password lock for the phone app. Stored only on this device (salted PBKDF2); never synced to Drive. */
export class LocalAuth {
  private kv: KV;
  private creds: Credentials | undefined;
  private loaded = false;
  private fails = 0;
  private lockedUntil = 0;
  loggedIn = false;
  readonly now: () => number;

  constructor(kv: KV, now: () => number = Date.now) { this.kv = kv; this.now = now; }

  private async load() {
    if (!this.loaded) { this.creds = await getJson<Credentials>(this.kv, 'auth'); this.loaded = true; }
    return this.creds;
  }

  async needsSetup() { return !(await this.load()); }
  get username() { return this.creds?.username ?? 'admin'; }

  private async store(username: string, password: string) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    this.creds = { ...this.creds, username, salt: toB64(salt), hash: toB64(await derive(password, salt, ITERATIONS)), iterations: ITERATIONS };
    await putJson(this.kv, 'auth', this.creds);
  }

  async setup(password: string) {
    if (await this.load()) throw new HttpError(409, 'ALREADY_SETUP', 'A password is already set on this device');
    if (password.length < 6) throw new HttpError(422, 'VALIDATION_ERROR', 'Use at least 6 characters');
    await this.store('admin', password);
    this.loggedIn = true;
  }

  async login(username: string, password: string) {
    const c = await this.load();
    if (!c) throw new HttpError(409, 'NEEDS_SETUP', 'Create a password first');
    if (this.now() < this.lockedUntil) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed attempts. Try again in a minute.');
    const k = identifierKeys(username);
    const known = username.trim().toLowerCase() === c.username.toLowerCase() || (!!k.email && k.email === c.email) || (!!k.mobile && k.mobile === c.mobile);
    const ok = known && same(await derive(password, fromB64(c.salt), c.iterations), fromB64(c.hash)); // derive even when unknown: equal timing
    if (!ok) {
      if (++this.fails >= 5) { this.lockedUntil = this.now() + 60_000; this.fails = 0; }
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');
    }
    this.fails = 0;
    this.loggedIn = true;
  }

  logout() { this.loggedIn = false; }

  async change(current: string, next: string) {
    const c = await this.load();
    if (!c || !same(await derive(current, fromB64(c.salt), c.iterations), fromB64(c.hash))) throw new HttpError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
    if (next.length < 6) throw new HttpError(422, 'VALIDATION_ERROR', 'Use at least 6 characters');
    await this.store(c.username, next);
  }

  // ---- account details (kept next to the password on this device only)

  async profile() {
    const c = await this.load();
    return { username: c?.username ?? 'admin', email: c?.email ?? null, mobile: c?.mobile ?? null };
  }

  async updateProfile(username: string, mobile: string | null) {
    const c = await this.load();
    if (!c) throw new HttpError(409, 'NEEDS_SETUP', 'Create a password first');
    this.creds = { ...c, username, mobile };
    await putJson(this.kv, 'auth', this.creds);
  }

  async setEmail(email: string | null) {
    const c = await this.load();
    if (!c) throw new HttpError(409, 'NEEDS_SETUP', 'Create a password first');
    this.creds = { ...c, email: email === null ? null : normalizeEmail(email) };
    await putJson(this.kv, 'auth', this.creds);
  }

  async checkPassword(password: string) {
    const c = await this.load();
    if (!c || !same(await derive(password, fromB64(c.salt), c.iterations), fromB64(c.hash))) throw new HttpError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
  }

  /** Finds the account for a typed username, email or mobile; null when nothing matches. */
  async find(identifier: string) {
    const c = await this.load();
    if (!c) return null;
    const k = identifierKeys(identifier);
    return identifier.trim().toLowerCase() === c.username.toLowerCase() || (!!k.email && k.email === c.email) || (!!k.mobile && k.mobile === c.mobile) ? c : null;
  }

  /** After a verified email code: sets a new password without asking for the old one. */
  async resetPassword(next: string) {
    const c = await this.load();
    if (!c) throw new HttpError(409, 'NEEDS_SETUP', 'Create a password first');
    if (next.length < 6) throw new HttpError(422, 'VALIDATION_ERROR', 'Use at least 6 characters');
    await this.store(c.username, next);
    this.loggedIn = false;
  }
}
