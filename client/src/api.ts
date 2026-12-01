import { IS_LOCAL } from './platform.ts';

export class ApiError extends Error {
  status: number;
  code: string;
  details?: { path?: string; message: string }[];
  constructor(status: number, code: string, message: string, details?: ApiError['details']) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function toApiError(status: number, data: any): ApiError {
  const e = data?.error;
  return new ApiError(status, e?.code ?? 'ERROR', e?.message ?? `Request failed (${status})`, Array.isArray(e?.details) ? e.details : undefined);
}

export async function api<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
  if (IS_LOCAL) {
    const { getEngine } = await import('./local/runtime.ts');
    const res = await (await getEngine()).request(method, url, body);
    if (res.status === 204) return undefined as T;
    if (res.status >= 400) throw toApiError(res.status, res.json);
    return res.json as T;
  }
  const isForm = body instanceof FormData;
  const res = await fetch(`/api${url}`, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : undefined,
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw toApiError(res.status, data);
  return data as T;
}

export const todayISO = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
export const fmtDate = (iso: string | null | undefined) => (iso ? iso.split('-').reverse().join('/') : '-');
export const pct = (bp: number) => `${+(bp / 100).toFixed(2)}%`;
