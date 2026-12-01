import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api.ts';
import { useAuth } from '../auth.tsx';
import type { AccountInfo } from '../types.ts';
import { useCompany } from '../hooks.ts';
import LoginSync from './LoginSync.tsx';
import logo from '../assets/logo.png';

const nav = [
  ['/', 'Dashboard'],
  ['/invoices', 'Tax Invoices'],
  ['/quotations', 'Quotations'],
  ['/clients', 'Clients'],
  ['/products', 'Products'],
  ['/company', 'Company Profile'],
  ['/backups', 'Backups'],
  ['/account', 'Account'],
] as const;

export default function Layout() {
  const { user, logout } = useAuth();
  const company = useCompany();
  const loc = useLocation();
  const [open, setOpen] = useState(false); // mobile drawer
  const missing = company.isSuccess && !company.data;
  const account = useQuery({ queryKey: ['account'], queryFn: () => api<AccountInfo>('GET', '/account'), staleTime: 60_000 });
  const noRecovery = account.isSuccess && !account.data.email;

  useEffect(() => setOpen(false), [loc.pathname]);

  return (
    <div className="flex min-h-screen">
      {open && <div className="fixed inset-0 z-30 bg-slate-900/50 md:hidden" onClick={() => setOpen(false)} />}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-60 shrink-0 flex-col bg-slate-900 pt-[env(safe-area-inset-top)] text-slate-200 transition-transform md:static md:z-auto md:w-56 md:translate-x-0 md:pt-0 ${open ? 'translate-x-0' : '-translate-x-full'}`}
      >
        <div className="flex items-center gap-2 px-4 py-5 text-lg font-bold tracking-tight text-white"><img src={logo} alt="" className="h-7 w-7" />BillBook</div>
        <nav className="flex-1 space-y-1 overflow-y-auto px-2">
          {nav.map(([to, label]) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) => `block rounded-md px-3 py-2.5 text-sm md:py-2 ${isActive ? 'bg-indigo-600 text-white' : 'hover:bg-slate-800'}`}
            >
              {label}
            </NavLink>
          ))}
        </nav>
        <div className="border-t border-slate-800 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] text-xs">
          <div className="mb-2 text-slate-400">Signed in as <b className="text-slate-200">{user?.username}</b></div>
          <button onClick={() => logout()} className="rounded bg-slate-800 px-3 py-1.5 hover:bg-slate-700">Log out</button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex items-center gap-3 bg-slate-900 px-3 pb-2 pt-[calc(env(safe-area-inset-top)+0.5rem)] text-white md:hidden">
          <button onClick={() => setOpen(true)} aria-label="Open menu" className="rounded p-1.5 hover:bg-slate-800">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.8} stroke="currentColor" className="h-6 w-6" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5M3.75 17.25h16.5" /></svg>
          </button>
          <img src={logo} alt="" className="h-6 w-6" />
          <span className="font-bold tracking-tight">BillBook</span>
        </header>
        <main className="min-w-0 flex-1 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:p-6">
          {missing && (
            <div className="mb-4 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              Set up your <Link to="/company" className="font-semibold underline">Company Profile</Link> before creating quotations or invoices.
            </div>
          )}
          {noRecovery && loc.pathname !== '/account' && (
            <div className="mb-4 rounded-md border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900">
              No recovery email yet. Add one under <Link to="/account" className="font-semibold underline">Account</Link> so you can reset a forgotten password.
            </div>
          )}
          <Outlet />
        </main>
      </div>
      <LoginSync />
    </div>
  );
}
