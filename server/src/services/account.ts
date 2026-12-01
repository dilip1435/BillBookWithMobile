import bcrypt from 'bcryptjs';
import type { Db } from '../db/connection.ts';
import { HttpError } from '../lib/errors.ts';
import { maskEmail, normalizeEmail } from '../../../shared/identity.ts';
import { findAdmin, RateLimiter, type Auth } from './auth.ts';
import { checkOtp, issueOtp, otpMail, testMail, MemoryOtpStore, type Mailer, type OtpStore, type SmtpSettings } from './otp.ts';
import type { SmtpStore } from './smtpStore.ts';

const smtpMissing = () => new HttpError(409, 'RECOVERY_NOT_SET_UP', 'Password reset by email is not set up. Sign in and add your email settings and a recovery email under Account (or run "npm run reset-password" on this PC).');

/** Profile, recovery email, password reset and outgoing-mail settings for the (single) admin. */
export function createAccountService(db: Db, auth: Auth, smtp: SmtpStore, mailer: Mailer, otp: OtpStore = new MemoryOtpStore()) {
  const forgotLimit = new RateLimiter(10, 15 * 60_000);

  const adminRow = (id: number) => db.prepare('SELECT id, username, email, mobile, password_hash FROM admins WHERE id = ?').get(id) as Record<string, any>;

  async function requirePassword(id: number, password: string) {
    if (!(await bcrypt.compare(password, adminRow(id).password_hash))) throw new HttpError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
  }

  async function send(key: string, purpose: 'reset' | 'verify-email', to: string) {
    const code = await issueOtp(otp, key, purpose, to);
    try {
      await mailer.send(otpMail(purpose, to, code));
    } catch (e) {
      await otp.delete(key); // nothing was delivered: let the user retry immediately
      throw e;
    }
  }

  return {
    profile(id: number) {
      const a = adminRow(id);
      return { username: a.username as string, email: (a.email as string | null) ?? null, mobile: (a.mobile as string | null) ?? null, smtp: smtp.describe() };
    },

    updateProfile(id: number, p: { username: string; mobile: string | null }) {
      try {
        db.prepare('UPDATE admins SET username = ?, mobile = ? WHERE id = ?').run(p.username, p.mobile, id);
      } catch (e) {
        if (/UNIQUE/i.test(String((e as Error).message))) throw new HttpError(409, 'CONFLICT', 'That username or mobile number is already in use.');
        throw e;
      }
      return this.profile(id);
    },

    async startEmailChange(id: number, email: string, currentPassword: string) {
      await requirePassword(id, currentPassword);
      if (!smtp.get()) throw new HttpError(409, 'SMTP_NOT_CONFIGURED', 'Set up email sending below first, so a code can be sent to this address.');
      const addr = normalizeEmail(email);
      const taken = db.prepare('SELECT id FROM admins WHERE email = ? AND id <> ?').get(addr, id);
      if (taken) throw new HttpError(409, 'CONFLICT', 'That email address is already in use.');
      await send(`email:${id}`, 'verify-email', addr);
      return { sent: true, hint: maskEmail(addr) };
    },

    async confirmEmailChange(id: number, code: string) {
      const addr = await checkOtp(otp, `email:${id}`, 'verify-email', code);
      db.prepare('UPDATE admins SET email = ? WHERE id = ?').run(addr, id);
      return this.profile(id);
    },

    async removeEmail(id: number, currentPassword: string) {
      await requirePassword(id, currentPassword);
      db.prepare('UPDATE admins SET email = NULL WHERE id = ?').run(id);
      return this.profile(id);
    },

    saveSmtp(input: Omit<SmtpSettings, 'password'> & { password?: string }) {
      smtp.save(input);
      return smtp.describe();
    },

    async sendTest(id: number, to?: string) {
      const dest = to ?? (adminRow(id).email as string | null);
      if (!dest) throw new HttpError(422, 'VALIDATION_ERROR', 'Enter the address to send the test email to.');
      await mailer.send(testMail(dest));
      return { sent: true, to: dest };
    },

    /** Public. Always answers the same way for unknown accounts, so it cannot be used to probe for usernames. */
    async forgot(identifier: string, ip: string) {
      forgotLimit.hit(ip);
      const admin = findAdmin(db, identifier);
      if (!admin) return { sent: true, hint: null };
      if (!admin.email || !smtp.get()) throw smtpMissing();
      await send(`reset:${admin.id}`, 'reset', admin.email);
      return { sent: true, hint: maskEmail(admin.email) };
    },

    async reset(identifier: string, code: string, newPassword: string, ip: string) {
      forgotLimit.hit(`${ip}|reset`);
      const admin = findAdmin(db, identifier);
      if (!admin) throw new HttpError(401, 'INVALID_CODE', 'Incorrect code.');
      await checkOtp(otp, `reset:${admin.id}`, 'reset', code);
      auth.resetPassword(admin.id, newPassword);
      auth.limiter.ok(`${ip}|${identifier.trim().toLowerCase()}`);
      return { ok: true };
    },
  };
}
export type AccountService = ReturnType<typeof createAccountService>;
