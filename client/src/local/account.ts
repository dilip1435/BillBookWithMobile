import { HttpError } from '../../../server/src/lib/errors.ts';
import { checkOtp, issueOtp, otpMail, testMail, type Mail, type Mailer, type OtpState, type OtpStore, type SmtpSettings } from '../../../server/src/services/otp.ts';
import { maskEmail, normalizeEmail } from '../../../shared/identity.ts';
import type { LocalAuth } from './auth.ts';
import { getJson, putJson, type KV } from './kv.ts';

/** Sends one email through the given SMTP account (the Android app does this with a native plugin). */
export type SendMail = (settings: SmtpSettings, mail: Mail) => Promise<void>;

class KvOtpStore implements OtpStore {
  private kv: KV;
  constructor(kv: KV) { this.kv = kv; }
  get(key: string) { return getJson<OtpState>(this.kv, `otp:${key}`); }
  set(key: string, s: OtpState) { return putJson(this.kv, `otp:${key}`, s); }
  delete(key: string) { return this.kv.delete(`otp:${key}`); }
}

const NOT_SET_UP = () => new HttpError(409, 'RECOVERY_NOT_SET_UP', 'Password reset by email is not set up on this phone. Sign in and add your email settings and a recovery email under Account. If you cannot sign in, use Import database or reinstall the app.');

/** Profile, recovery email, password reset and outgoing-mail settings on the phone. Mirrors the PC's account service. */
export class LocalAccount {
  private auth: LocalAuth;
  private kv: KV;
  private sendMail: SendMail | undefined;
  private otp: OtpStore;
  private now: () => number;

  constructor(auth: LocalAuth, kv: KV, sendMail: SendMail | undefined, now: () => number = Date.now) {
    this.auth = auth; this.kv = kv; this.sendMail = sendMail; this.now = now;
    this.otp = new KvOtpStore(kv);
  }

  private async smtp(): Promise<SmtpSettings | null> {
    return (await getJson<SmtpSettings>(this.kv, 'smtp')) ?? null;
  }

  private async mailer(): Promise<Mailer> {
    const s = await this.smtp();
    if (!s) throw new HttpError(409, 'SMTP_NOT_CONFIGURED', 'Email sending is not set up yet. Add your email settings below.');
    const send = this.sendMail;
    if (!send) throw new HttpError(501, 'SMTP_UNSUPPORTED', 'Sending email only works in the Android app.');
    return { send: (mail) => send(s, mail) };
  }

  private async deliver(key: string, purpose: 'reset' | 'verify-email', to: string) {
    const mailer = await this.mailer();
    const code = await issueOtp(this.otp, key, purpose, to, this.now());
    try { await mailer.send(otpMail(purpose, to, code)); } catch (e) { await this.otp.delete(key); throw e; }
  }

  async describeSmtp() {
    const s = await this.smtp();
    return { configured: !!s, host: s?.host ?? '', port: s?.port ?? 465, secure: s?.secure ?? true, user: s?.user ?? '', has_password: !!s?.password, from_email: s?.from_email ?? '', from_name: s?.from_name ?? 'BillBook' };
  }

  async profile() {
    return { ...(await this.auth.profile()), smtp: await this.describeSmtp() };
  }

  async updateProfile(p: { username: string; mobile: string | null }) {
    await this.auth.updateProfile(p.username, p.mobile);
    return this.profile();
  }

  async startEmailChange(email: string, currentPassword: string) {
    await this.auth.checkPassword(currentPassword);
    if (!(await this.smtp())) throw new HttpError(409, 'SMTP_NOT_CONFIGURED', 'Set up email sending below first, so a code can be sent to this address.');
    const addr = normalizeEmail(email);
    await this.deliver('email', 'verify-email', addr);
    return { sent: true, hint: maskEmail(addr) };
  }

  async confirmEmailChange(code: string) {
    const addr = await checkOtp(this.otp, 'email', 'verify-email', code, this.now());
    await this.auth.setEmail(addr);
    return this.profile();
  }

  async removeEmail(currentPassword: string) {
    await this.auth.checkPassword(currentPassword);
    await this.auth.setEmail(null);
    return this.profile();
  }

  async saveSmtp(input: Omit<SmtpSettings, 'password'> & { password?: string }) {
    const prev = await this.smtp();
    await putJson(this.kv, 'smtp', { ...input, password: input.password ?? prev?.password ?? '' });
    return this.describeSmtp();
  }

  async sendTest(to?: string) {
    const dest = to ?? (await this.auth.profile()).email;
    if (!dest) throw new HttpError(422, 'VALIDATION_ERROR', 'Enter the address to send the test email to.');
    await (await this.mailer()).send(testMail(dest));
    return { sent: true, to: dest };
  }

  async forgot(identifier: string) {
    const acct = await this.auth.find(identifier);
    if (!acct) return { sent: true, hint: null };
    if (!acct.email || !(await this.smtp())) throw NOT_SET_UP();
    await this.deliver('reset', 'reset', acct.email);
    return { sent: true, hint: maskEmail(acct.email) };
  }

  async reset(identifier: string, code: string, newPassword: string) {
    if (!(await this.auth.find(identifier))) throw new HttpError(401, 'INVALID_CODE', 'Incorrect code.');
    if (newPassword.length < 6) throw new HttpError(422, 'VALIDATION_ERROR', 'Use at least 6 characters');
    await checkOtp(this.otp, 'reset', 'reset', code, this.now());
    await this.auth.resetPassword(newPassword);
    return { ok: true };
  }
}
