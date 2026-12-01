import { createContext, useContext, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, useLocation } from 'react-router-dom';
import { api, ApiError } from './api.ts';
import type { User } from './types.ts';
import { Spinner } from './components/ui.tsx';

interface AuthCtx {
  user: User | null;
  login: (username: string, password: string) => Promise<User>;
  logout: () => Promise<void>;
  setUser: (u: User) => void;
}
const Ctx = createContext<AuthCtx | null>(null);
export const useAuth = () => useContext(Ctx)!;

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const me = useQuery({
    queryKey: ['me'],
    retry: false,
    staleTime: Infinity,
    queryFn: async () => {
      try {
        return (await api<{ user: User }>('GET', '/auth/me')).user;
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
  });

  if (me.isLoading) return <Spinner />;
  if (me.isError) return <div className="p-8 text-center text-red-600">Cannot reach the server. Is it running?</div>;

  const value: AuthCtx = {
    user: me.data ?? null,
    setUser: (u) => qc.setQueryData(['me'], u),
    async login(username, password) {
      const { user } = await api<{ user: User }>('POST', '/auth/login', { username, password });
      qc.setQueryData(['me'], user);
      return user;
    },
    async logout() {
      sessionStorage.removeItem('bb-login-synced'); // next login syncs with Google Drive again
      await api('POST', '/auth/logout').catch(() => {});
      qc.setQueryData(['me'], null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' }); // drop cached business data
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const loc = useLocation();
  if (!user) return <Navigate to="/login" replace state={{ from: loc.pathname }} />;
  if (user.mustChangePassword && loc.pathname !== '/change-password') return <Navigate to="/change-password" replace />;
  return <>{children}</>;
}
