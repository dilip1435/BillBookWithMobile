import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api.ts';
import { useAuth } from '../auth.tsx';
import { Button, ErrorMsg, Field, PasswordInput } from '../components/ui.tsx';
import type { User } from '../types.ts';
import { IS_LOCAL } from '../platform.ts';

const MIN_PW = IS_LOCAL ? 6 : 10;

export default function ChangePassword() {
  const { user, setUser, logout } = useAuth();
  const nav = useNavigate();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (next !== confirm) return setError(new Error('New passwords do not match'));
    setBusy(true);
    try {
      const { user: u } = await api<{ user: User }>('POST', '/auth/change-password', { current_password: current, new_password: next });
      setUser(u);
      nav('/', { replace: true });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-lg border border-slate-200 bg-white p-6 shadow">
        <div>
          <h1 className="text-xl font-bold">Change password</h1>
          {user?.mustChangePassword && <p className="text-sm text-amber-700">You are using a one-time password. Choose a new one to continue.</p>}
        </div>
        <Field label="Current password"><PasswordInput value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required /></Field>
        <Field label="New password" hint={`At least ${MIN_PW} characters`}><PasswordInput value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" minLength={MIN_PW} required /></Field>
        <Field label="Confirm new password"><PasswordInput value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required /></Field>
        <ErrorMsg error={error} />
        <div className="flex gap-2">
          <Button type="submit" className="flex-1" disabled={busy}>{busy ? 'Saving…' : 'Change password'}</Button>
          <Button variant="secondary" onClick={() => logout()}>Log out</Button>
        </div>
      </form>
    </div>
  );
}
