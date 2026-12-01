import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.ts';
import { IS_LOCAL } from '../platform.ts';
import { Button, ErrorMsg, Field, Input, PasswordInput } from '../components/ui.tsx';

const MIN_PW = IS_LOCAL ? 6 : 10;

/** Forgot password: 1) enter username/email/mobile, a 6-digit code is emailed; 2) enter the code and a new password. */
export default function ForgotPassword() {
  const [identifier, setIdentifier] = useState('');
  const [hint, setHint] = useState<string | null | undefined>(undefined); // undefined = step 1
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [cooldown, setCooldown] = useState(0);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  async function sendCode(e?: FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ hint: string | null }>('POST', '/auth/forgot', { identifier });
      setHint(r.hint);
      setCooldown(60);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function reset(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (pw !== pw2) return setError(new Error('The two passwords do not match'));
    setBusy(true);
    try {
      await api('POST', '/auth/reset', { identifier, code: code.trim(), new_password: pw });
      setDone(true);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <form onSubmit={hint === undefined ? sendCode : reset} className="w-full max-w-sm space-y-4 rounded-lg border border-slate-200 bg-white p-6 shadow">
        <div>
          <h1 className="text-2xl font-bold">Forgot password</h1>
          <p className="text-sm text-slate-500">
            {done ? 'Your password was changed.' : hint === undefined ? 'Enter your username, email or mobile number. We will email a 6-digit code to your recovery email.' : hint ? `We sent a code to ${hint}. It is valid for 10 minutes.` : 'If an account matches, a code was sent to its recovery email.'}
          </p>
        </div>

        {done ? (
          <Link to="/login"><Button className="w-full">Back to sign in</Button></Link>
        ) : hint === undefined ? (
          <>
            <Field label="Username, email or mobile"><Input value={identifier} onChange={(e) => setIdentifier(e.target.value)} autoFocus required /></Field>
            <ErrorMsg error={error} />
            <Button type="submit" className="w-full" disabled={busy}>{busy ? 'Sending…' : 'Send code'}</Button>
          </>
        ) : (
          <>
            <Field label="6-digit code"><Input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus required /></Field>
            <Field label="New password" hint={`At least ${MIN_PW} characters`}><PasswordInput value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" minLength={MIN_PW} required /></Field>
            <Field label="Confirm new password"><PasswordInput value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" required /></Field>
            <ErrorMsg error={error} />
            <Button type="submit" className="w-full" disabled={busy || code.length !== 6}>{busy ? 'Please wait…' : 'Change password'}</Button>
            <Button variant="ghost" className="w-full" disabled={busy || cooldown > 0} onClick={() => sendCode()}>{cooldown > 0 ? `Send a new code in ${cooldown}s` : 'Send a new code'}</Button>
          </>
        )}
        {!done && <div className="text-center text-sm"><Link to="/login" className="text-indigo-600 hover:underline">Back to sign in</Link></div>}
      </form>
    </div>
  );
}
