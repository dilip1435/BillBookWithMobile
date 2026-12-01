import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDate } from '../api.ts';
import type { DocRow, DocStatus, DocType } from '../types.ts';
import { Button, Card, ErrorMsg, Input, PageHeader, Select, Spinner, StatusBadge } from '../components/ui.tsx';
import { formatINR } from '../../../shared/money.ts';

const STATUSES: Record<DocType, DocStatus[]> = {
  QUOTATION: ['OPEN', 'ACCEPTED', 'REJECTED', 'CONVERTED'],
  TAX_INVOICE: ['ISSUED', 'PAID', 'CANCELLED'],
};

export default function Documents({ type }: { type: DocType }) {
  const isInvoice = type === 'TAX_INVOICE';
  const base = isInvoice ? '/invoices' : '/quotations';
  const [urlParams] = useSearchParams(); // lets the dashboard deep-link to a month: /invoices?from=…&to=…
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [from, setFrom] = useState(urlParams.get('from') ?? '');
  const [to, setTo] = useState(urlParams.get('to') ?? '');
  const [page, setPage] = useState(1);
  const pageSize = 20;

  const params = new URLSearchParams({ type, page: String(page), page_size: String(pageSize) });
  if (q) params.set('q', q);
  if (status) params.set('status', status);
  if (from) params.set('from', from);
  if (to) params.set('to', to);

  const list = useQuery({
    queryKey: ['documents', params.toString()],
    queryFn: () => api<{ rows: DocRow[]; total: number }>('GET', `/documents?${params}`),
    placeholderData: (prev) => prev,
  });
  const reset = <T,>(set: (v: T) => void) => (v: T) => { set(v); setPage(1); };
  const pages = Math.max(1, Math.ceil((list.data?.total ?? 0) / pageSize));

  return (
    <>
      <PageHeader title={isInvoice ? 'Tax Invoices' : 'Quotations / Estimates'}>
        <Link to={`${base}/new`}><Button>+ New {isInvoice ? 'invoice' : 'quotation'}</Button></Link>
      </PageHeader>

      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Input placeholder="Search number or client…" value={q} onChange={(e) => reset(setQ)(e.target.value)} className="w-full sm:w-64" />
        <Select value={status} onChange={(e) => reset(setStatus)(e.target.value)} className="w-40">
          <option value="">All statuses</option>
          {STATUSES[type].map((s) => <option key={s}>{s}</option>)}
        </Select>
        <label className="text-xs text-slate-500">From <Input type="date" value={from} onChange={(e) => reset(setFrom)(e.target.value)} /></label>
        <label className="text-xs text-slate-500">To <Input type="date" value={to} onChange={(e) => reset(setTo)(e.target.value)} /></label>
      </div>

      <ErrorMsg error={list.error} />
      <Card className="!p-0">
        {list.isLoading ? <Spinner /> : (
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-4 py-2">Number</th><th className="px-4 py-2">Client</th><th className="px-4 py-2">Date</th>
                <th className="px-4 py-2">{isInvoice ? 'Due' : 'Valid until'}</th><th className="px-4 py-2 text-right">Total (₹)</th><th className="px-4 py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {list.data?.rows.map((d) => (
                <tr key={d.id} className="border-t border-slate-100 hover:bg-slate-50">
                  <td className="px-4 py-2 font-medium"><Link className="text-indigo-600 hover:underline" to={`/documents/${d.id}`}>{d.doc_number}</Link></td>
                  <td className="px-4 py-2">{d.client_name}</td>
                  <td className="px-4 py-2">{fmtDate(d.issue_date)}</td>
                  <td className="px-4 py-2">{fmtDate(d.due_date)}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{formatINR(d.grand_total_paise)}</td>
                  <td className="px-4 py-2"><StatusBadge status={d.status} /></td>
                </tr>
              ))}
              {list.data?.rows.length === 0 && <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-400">Nothing here yet.</td></tr>}
            </tbody>
          </table>
        )}
      </Card>

      <div className="mt-3 flex items-center justify-between text-sm text-slate-500">
        <span>{list.data?.total ?? 0} documents</span>
        <div className="flex items-center gap-2">
          <Button variant="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
          <span>Page {page} / {pages}</span>
          <Button variant="secondary" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      </div>
    </>
  );
}
