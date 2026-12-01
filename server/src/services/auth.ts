import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { Db } from '../db/connection.ts';
import type { Config } from '../config.ts';
import { HttpError } from '../lib/errors.ts';
import { identifierKeys } from '../../../shared/identity.ts';

export interface AuthUser {
  id: number;
  username: string;
  mustChangePassword: boolean;
}

export const COOKIE_NAME = 'bb_session';
const BCRYPT_COST = 12;
// Used to equalise timing when the username does not exist.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 4);

export function resolveJwtSecret(cfg: Config): string {
  if (cfg.jwtSecret) return cfg.jwtSecret;
  const file = path.join(cfg.dataDir, '.jwt_secret');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const secret = crypto.randomBytes(48).toString('base64url');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

export const hashPassword = (pw: string) => bcrypt.hashSync(pw, BCRYPT_COST);

/** Finds the admin by username, email address or Indian mobile number (any format of the number). */
export function findAdmin(db: Db, identifier: string): Record<string, any> | undefined {
  const k = identifierKeys(identifier);
  return db.prepare('SELECT * FROM admins WHERE username = ? OR email = ? OR mobile = ? LIMIT 1') // "= NULL" never matches
    .get(k.username, k.email, k.mobile) as Record<string, any> | undefined;
}

/** Sliding-window counter, e.g. at most 10 password-reset requests per IP per 15 minutes. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private max: number;
  private windowMs: number;
  constructor(max: number, windowMs: number) { this.max = max; this.windowMs = windowMs; }
  hit(key: string) {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (recent.length >= this.max) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many requests. Try again in a few minutes.');
    this.hits.set(key, [...recent, now]);
  }
}

export function createAdmin(db: Db, username: string, password: string, mustChange: boolean) {
  db.prepare('INSERT INTO admins (username, password_hash, must_change_password) VALUES (?, ?, ?)').run(
    username, hashPassword(password), mustChange ? 1 : 0,
  );
}

/** Simple in-memory brute-force guard: 5 failures per (ip, username) => 15 minute lockout. */
export class LoginLimiter {
  private fails = new Map<string, { n: number; until: number }>();
  check(key: string) {
    const e = this.fails.get(key);
    if (e && e.n >= 5 && e.until > Date.now()) {
      throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed attempts. Try again in a few minutes.');
    }
  }
  fail(key: string) {
    const e = this.fails.get(key);
    const n = e && e.until > Date.now() ? e.n + 1 : 1;
    this.fails.set(key, { n, until: Date.now() + 15 * 60_000 });
  }
  ok(key: string) {
    this.fails.delete(key);
  }
}

export function createAuth(db: Db, cfg: Config) {
  const secret = resolveJwtSecret(cfg);
  const limiter = new LoginLimiter();

  return {
    limiter,
    async login(username: string, password: string, ip: string) {
      const key = `${ip}|${username.toLowerCase()}`;
      limiter.check(key);
      const row = findAdmin(db, username);
      const valid = await bcrypt.compare(password, row?.password_hash ?? DUMMY_HASH);
      if (!row || !valid) {
        limiter.fail(key);
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');
      }
      limiter.ok(key);
      db.prepare(`UPDATE admins SET last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(row.id);
      const token = jwt.sign({ sub: String(row.id), tv: row.token_version }, secret, { expiresIn: `${cfg.jwtTtlHours}h` });
      const user: AuthUser = { id: row.id, username: row.username, mustChangePassword: !!row.must_change_password };
      return { token, user };
    },

    verify(token: string): AuthUser | null {
      try {
        const p = jwt.verify(token, secret) as jwt.JwtPayload;
        const row = db.prepare('SELECT id, username, must_change_password, token_version FROM admins WHERE id = ?').get(Number(p.sub)) as
          | Record<string, any> | undefined;
        if (!row || row.token_version !== p.tv) return null; // revoked
        return { id: row.id, username: row.username, mustChangePassword: !!row.must_change_password };
      } catch {
        return null;
      }
    },

    async changePassword(userId: number, current: string, next: string) {
      const row = db.prepare('SELECT password_hash FROM admins WHERE id = ?').get(userId) as Record<string, any> | undefined;
      if (!row || !(await bcrypt.compare(current, row.password_hash))) {
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
      }
      db.prepare('UPDATE admins SET password_hash = ?, must_change_password = 0, token_version = token_version + 1 WHERE id = ?').run(
        hashPassword(next), userId,
      );
    },

    /** Used after an OTP check: sets a new password and signs out every existing session. */
    resetPassword(userId: number, next: string) {
      db.prepare('UPDATE admins SET password_hash = ?, must_change_password = 0, token_version = token_version + 1 WHERE id = ?').run(hashPassword(next), userId);
    },
  };
}
export type Auth = ReturnType<typeof createAuth>;
