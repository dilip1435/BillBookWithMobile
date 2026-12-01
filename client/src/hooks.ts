import { useQuery } from '@tanstack/react-query';
import { api } from './api.ts';
import type { Company, Meta } from './types.ts';

export const useMeta = () =>
  useQuery({ queryKey: ['meta'], staleTime: Infinity, queryFn: () => api<Meta>('GET', '/meta') });

export const useCompany = () =>
  useQuery({ queryKey: ['company'], queryFn: async () => (await api<{ company: Company | null }>('GET', '/company')).company });

export const stateLabel = (meta: Meta | undefined, code: string) =>
  meta?.states.find((s) => s.code === code)?.name ?? code;
