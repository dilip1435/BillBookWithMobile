import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api.ts';
import { IS_LOCAL } from '../platform.ts';
import type { AccountInfo, SmtpInfo } from '../types.ts';
import { Button, Card, ErrorMsg, Field, Input, PageHeader, PasswordInput, Select, Spinner } from '../components/ui.tsx';

const MIN_PW = IS_LOCAL ? 6 : 10;
const Saved = ({ show }: { show: boolean }) => (show ? <span className="text-sm text-green-700">Saved.</span> : null);

function SignInDetails({ a }: { a: AccountInfo }) {
  const qc = useQueryClient();
  const [username, setUsername] = useState(a.username);
  const [mobile, setMobile] = useState(a.mobile ?? '');
  const save = useMutation({
    mutationFn: () => api<AccountInfo>('PUT', '/account', { username, mobile }),
    onSuccess: (r) => qc.setQueryData(['account'], r),
  });
  return (
    <Card title="Sign-in details">
      <form className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <Field label="Username" hint="3–40 letters, digits, . _ -"><Input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required /></Field>
        <Field label="Mobile number (optional)" hint="10-digit Indian number; +91 is fine"><Input value={mobile} onChange={(e) => setMobile(e.target.value)} inputMode="tel" autoComplete="tel" /></Field>
        <p className="text-xs text-slate-500 sm:col-span-2">You can sign in with your username, your verified email or your mobile number. Reset codes are sent by email only.</p>
        <div className="sm:col-span-2"><ErrorMsg error={save.error} /></div>
        <div className="flex items-center gap-3 sm:col-span-2"><Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button><Saved show={save.isSuccess} /></div>
      </form>
    </Card>
  );
}

function RecoveryEmail({ a }: { a: AccountInfo }) {
  const qc = useQueryClient();
  const [email, setEmail] = useState('');
  const [pw, setPw] = useState('');
  const [code, setCode] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const done = (r: AccountInfo) => { qc.setQueryData(['account'], r); setHint(null); setCode(''); setEmail(''); setPw(''); };
  const send = useMutation({ mutationFn: () => api<{ hint: string }>('POST', '/account/email/send-code', { email, current_password: pw }), onSuccess: (r) => setHint(r.hint) });
  const verify = useMutation({ mutationFn: () => api<AccountInfo>('POST', '/account/email/verify', { code }), onSuccess: done });
  const remove = useMutation({ mutationFn: () => api<AccountInfo>('POST', '/account/email/remove', { current_password: pw }), onSuccess: done });

  return (
    <Card title="Recovery email">
      <p className="mb-3 text-sm text-slate-600">
        {a.email ? <>Password reset codes go to <b>{a.email}</b>.</> : <span className="text-amber-700">No recovery email yet. Add one so you can reset a forgotten password.</span>}
      </p>
      {!a.smtp.configured && <p className="mb-3 rounded bg-amber-50 p-2 text-sm text-amber-900">Set up <b>Email sending</b> below first; BillBook needs it to send you a code.</p>}
      {hint === null ? (
        <form className="grid gap-4 sm:grid-cols-2" onSubmit={(e: FormEvent) => { e.preventDefault(); send.mutate(); }}>
          <Field label={a.email ? 'New email address' : 'Email address'}><Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required /></Field>
          <Field label="Your current password" hint="Needed to change recovery details"><PasswordInput value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" required /></Field>
          <div className="sm:col-span-2"><ErrorMsg error={send.error ?? remove.error} /></div>
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <Button type="submit" disabled={send.isPending || !a.smtp.configured}>{send.isPending ? 'Sending…' : 'Send verification code'}</Button>
            {a.email && <Button variant="danger" disabled={!pw || remove.isPending} onClick={() => confirm('Remove the recovery email? You will not be able to reset a forgotten password by email.') && remove.mutate()}>Remove email</Button>}
          </div>
        </form>
      ) : (
        <form className="space-y-3" onSubmit={(e: FormEvent) => { e.preventDefault(); verify.mutate(); }}>
          <p className="text-sm text-slate-600">We sent a 6-digit code to <b>{hint}</b>. It is valid for 10 minutes.</p>
          <Field label="6-digit code"><Input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus required /></Field>
          <ErrorMsg error={verify.error} />
          <div className="flex gap-2">
            <Button type="submit" disabled={verify.isPending || code.length !== 6}>{verify.isPending ? 'Checking…' : 'Verify and save'}</Button>
            <Button variant="secondary" onClick={() => { setHint(null); setCode(''); }}>Cancel</Button>
          </div>
        </form>
      )}
    </Card>
  );
}

const PRESETS: Record<string, Partial<SmtpInfo>> = {
  Gmail: { host: 'smtp.gmail.com', port: 465, secure: true },
  'Outlook / Microsoft 365': { host: 'smtp.office365.com', port: 587, secure: false },
  'Yahoo Mail': { host: 'smtp.mail.yahoo.com', port: 465, secure: true },
};

function EmailSending({ a }: { a: AccountInfo }) {
  const qc = useQueryClient();
  const s = a.smtp;
  const [f, setF] = useState({ host: s.host, port: String(s.port), secure: s.secure, user: s.user, password: '', from_email: s.from_email || a.email || '', from_name: s.from_name });
  useEffect(() => { setF((x) => ({ ...x, host: s.host, port: String(s.port), secure: s.secure, user: s.user, from_email: s.from_email || a.email || x.from_email, from_name: s.from_name })); }, [s.host, s.port, s.secure, s.user, s.from_email, s.from_name, a.email]);
  const [testTo, setTestTo] = useState('');
  const save = useMutation({
    mutationFn: () => api<{ smtp: SmtpInfo }>('PUT', '/account/smtp', { host: f.host, port: Number(f.port), secure: f.secure, user: f.user, from_email: f.from_email, from_name: f.from_name, ...(f.password ? { password: f.password } : {}) }),
    onSuccess: () => { setF((x) => ({ ...x, password: '' })); qc.invalidateQueries({ queryKey: ['account'] }); },
  });
  const test = useMutation({ mutationFn: () => api<{ to: string }>('POST', '/account/smtp/test', testTo ? { to: testTo } : {}) });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const preset = (name: string) => { const p = PRESETS[name]; if (p) setF((x) => ({ ...x, host: p.host!, port: String(p.port), secure: !!p.secure })); };

  return (
    <Card title="Email sending (for reset codes)">
      <p className="mb-3 text-sm text-slate-600">
        BillBook sends the code through your own email account{IS_LOCAL ? ', from this phone' : ''}. For Gmail, turn on 2-step verification and create an <b>App Password</b> (Google Account → Security → App passwords), then use it below instead of your normal password.
        {IS_LOCAL && ' The settings are stored only on this phone.'}
      </p>
      <form className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <Field label="Provider shortcut" className="sm:col-span-2">
          <Select value="" onChange={(e) => preset(e.target.value)}>
            <option value="">Fill in host and port for…</option>
            {Object.keys(PRESETS).map((n) => <option key={n}>{n}</option>)}
          </Select>
        </Field>
        <Field label="SMTP host"><Input value={f.host} onChange={set('host')} placeholder="smtp.gmail.com" required /></Field>
        <Field label="Port"><Input value={f.port} onChange={set('port')} inputMode="numeric" required /></Field>
        <Field label="Security">
          <Select value={f.secure ? 'ssl' : 'starttls'} onChange={(e) => setF((x) => ({ ...x, secure: e.target.value === 'ssl' }))}>
            <option value="ssl">SSL/TLS (usually port 465)</option>
            <option value="starttls">STARTTLS (usually port 587)</option>
          </Select>
        </Field>
        <Field label="Login (usually your email)"><Input value={f.user} onChange={set('user')} autoComplete="off" /></Field>
        <Field label="Password / app password" hint={s.has_password ? 'Leave empty to keep the saved one' : undefined}><PasswordInput value={f.password} onChange={set('password')} placeholder={s.has_password ? '•••••••• (saved)' : ''} autoComplete="new-password" /></Field>
        <Field label="Send from (email address)"><Input type="email" value={f.from_email} onChange={set('from_email')} required /></Field>
        <Field label="Sender name"><Input value={f.from_name} onChange={set('from_name')} /></Field>
        <div className="sm:col-span-2"><ErrorMsg error={save.error} /></div>
        <div className="flex items-center gap-3 sm:col-span-2"><Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save email settings'}</Button><Saved show={save.isSuccess} /></div>
      </form>
      {s.configured && (
        <div className="mt-4 border-t pt-4">
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Send a test email to" className="min-w-0 flex-1"><Input type="email" value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder={a.email ?? 'you@example.com'} /></Field>
            <Button variant="secondary" disabled={test.isPending || (!testTo && !a.email)} onClick={() => test.mutate()}>{test.isPending ? 'Sending…' : 'Send test'}</Button>
          </div>
          <div className="mt-2"><ErrorMsg error={test.error} />{test.isSuccess && <p className="text-sm text-green-700">Test email sent to {test.data.to}. Check the inbox (and spam).</p>}</div>
        </div>
      )}
    </Card>
  );
}

function ChangePasswordCard() {
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [mismatch, setMismatch] = useState(false);
  const change = useMutation({
    mutationFn: () => api('POST', '/auth/change-password', { current_password: cur, new_password: next }),
    onSuccess: () => { setCur(''); setNext(''); setAgain(''); },
  });
  return (
    <Card title="Change password">
      <form className="grid gap-4 sm:grid-cols-3" onSubmit={(e) => { e.preventDefault(); setMismatch(next !== again); if (next === again) change.mutate(); }}>
        <Field label="Current password"><PasswordInput value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" required /></Field>
        <Field label="New password" hint={`At least ${MIN_PW} characters`}><PasswordInput value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" minLength={MIN_PW} required /></Field>
        <Field label="Confirm new password"><PasswordInput value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" required /></Field>
        <div className="sm:col-span-3"><ErrorMsg error={mismatch ? new Error('The new passwords do not match') : change.error} /></div>
        <div className="flex items-center gap-3 sm:col-span-3"><Button type="submit" disabled={change.isPending}>{change.isPending ? 'Saving…' : 'Change password'}</Button>{change.isSuccess && <span className="text-sm text-green-700">Password changed.</span>}</div>
      </form>
    </Card>
  );
}

export default function Account() {
  const q = useQuery({ queryKey: ['account'], queryFn: () => api<AccountInfo>('GET', '/account') });
  if (q.isLoading) return <Spinner />;
  if (q.isError || !q.data) return <ErrorMsg error={q.error} />;
  return (
    <div className="max-w-3xl space-y-4">
      <PageHeader title="Account" />
      <SignInDetails a={q.data} />
      <RecoveryEmail a={q.data} />
      <EmailSending a={q.data} />
      <ChangePasswordCard />
    </div>
  );
}
