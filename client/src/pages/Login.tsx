import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api.ts';
import { useAuth } from '../auth.tsx';
import { IS_LOCAL } from '../platform.ts';
import type { User } from '../types.ts';
import { Button, ErrorMsg, Field, Input, PasswordInput, Spinner } from '../components/ui.tsx';
import logo from '../assets/logo.png';

export default function Login() {
  const { user, login, setUser } = useAuth();
  const nav = useNavigate();
  const from = (useLocation().state as { from?: string } | null)?.from ?? '/';
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  // The phone app has no seeded admin: the first launch asks you to choose a password.
  const status = useQuery({
    queryKey: ['auth-status'],
    enabled: IS_LOCAL,
    gcTime: 0,
    queryFn: () => api<{ needs_setup: boolean }>('GET', '/auth/status'),
  });
  const setup = IS_LOCAL && status.data?.needs_setup === true;

  if (user) return <Navigate to={user.mustChangePassword ? '/change-password' : from} replace />;
  if (IS_LOCAL && status.isLoading) return <Spinner />;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (setup) {
        if (password !== confirmPw) throw new Error('The two passwords do not match');
        const { user: u } = await api<{ user: User }>('POST', '/auth/setup', { password });
        setUser(u);
        nav(from, { replace: true });
      } else {
        const u = await login(username, password);
        nav(u.mustChangePassword ? '/change-password' : from, { replace: true });
      }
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
          <img src={logo} alt="" className="mb-2 h-12 w-12" />
          <h1 className="text-2xl font-bold">BillBook</h1>
          <p className="text-sm text-slate-500">{setup ? 'Welcome! Choose a password to protect BillBook on this phone.' : 'GST invoicing & quotations — admin login'}</p>
        </div>
        {!setup && <Field label="Username, email or mobile"><Input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus={!IS_LOCAL} required /></Field>}
        <Field label={setup ? 'New password' : 'Password'} hint={setup ? 'At least 6 characters. Stored only on this phone.' : undefined}>
          <PasswordInput value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={setup ? 'new-password' : 'current-password'} minLength={setup ? 6 : undefined} autoFocus={IS_LOCAL} required />
        </Field>
        {setup && <Field label="Confirm password"><PasswordInput value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} autoComplete="new-password" required /></Field>}
        <ErrorMsg error={error} />
        <Button type="submit" className="w-full" disabled={busy}>{busy ? 'Please wait…' : setup ? 'Create password' : 'Sign in'}</Button>
        {!setup && <div className="text-center text-sm"><Link to="/forgot" className="text-indigo-600 hover:underline">Forgot password?</Link></div>}
      </form>
    </div>
  );
}
