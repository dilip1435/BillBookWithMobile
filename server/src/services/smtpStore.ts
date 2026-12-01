import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import type { Config } from '../config.ts';
import { HttpError } from '../lib/errors.ts';
import type { Mail, Mailer, SmtpSettings } from './otp.ts';

/**
 * Outgoing-mail settings live in a small file next to the database (not inside it), so they are never uploaded to
 * Google Drive with the data. The password is encrypted with a key derived from the server's secret.
 */
export function createSmtpStore(cfg: Config, secret: string) {
  const file = path.join(cfg.dataDir, 'smtp.json');
  const key = crypto.createHash('sha256').update(`smtp|${secret}`).digest();

  const seal = (plain: string) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
  };
  const open = (sealed: string) => {
    const b = Buffer.from(sealed, 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  };

  function get(): SmtpSettings | null {
    if (!fs.existsSync(file)) return null;
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { host: j.host, port: j.port, secure: !!j.secure, user: j.user ?? '', password: j.password ? open(j.password) : '', from_email: j.from_email, from_name: j.from_name ?? 'BillBook' };
    } catch {
      return null; // unreadable (e.g. the secret changed): treat as not configured
    }
  }

  return {
    get,
    /** What the UI may see: everything except the password. */
    describe() {
      const s = get();
      return { configured: !!s, host: s?.host ?? '', port: s?.port ?? 465, secure: s?.secure ?? true, user: s?.user ?? '', has_password: !!s?.password, from_email: s?.from_email ?? '', from_name: s?.from_name ?? 'BillBook' };
    },
    save(input: Omit<SmtpSettings, 'password'> & { password?: string }) {
      const prev = get();
      const password = input.password ?? prev?.password ?? '';
      fs.mkdirSync(cfg.dataDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ ...input, password: password ? seal(password) : '' }), { mode: 0o600 });
    },
    clear() { fs.rmSync(file, { force: true }); },
  };
}
export type SmtpStore = ReturnType<typeof createSmtpStore>;

export function createSmtpMailer(store: SmtpStore): Mailer {
  return {
    async send(mail: Mail) {
      const s = store.get();
      if (!s) throw new HttpError(409, 'SMTP_NOT_CONFIGURED', 'Email sending is not set up yet. Add your email settings under Account.');
      const transport = nodemailer.createTransport({
        host: s.host, port: s.port, secure: s.secure, requireTLS: !s.secure,
        auth: s.user ? { user: s.user, pass: s.password } : undefined,
        connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 20_000,
      });
      try {
        await transport.sendMail({ from: { name: s.from_name, address: s.from_email }, to: mail.to, subject: mail.subject, text: mail.text, html: mail.html });
      } catch (e: any) {
        const code = String(e?.code ?? '');
        const msg = code === 'EAUTH' ? 'The mail server rejected the username or password. For Gmail use an App Password.'
          : code === 'ESOCKET' || code === 'ECONNECTION' || code === 'ETIMEDOUT' || code === 'EDNS' ? 'Could not reach the mail server. Check the host, port and your internet connection.'
          : `Could not send the email (${(e?.responseCode ?? code) || 'error'}).`;
        throw new HttpError(502, 'SMTP_ERROR', msg);
      } finally {
        transport.close();
      }
    },
  };
}
