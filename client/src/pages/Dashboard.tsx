import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api.ts';
import { deliverFile } from '../platform.ts';
import type { MonthRow, Overview } from '../types.ts';
import { Button, Card, ErrorMsg, PageHeader, Select, Spinner } from '../components/ui.tsx';
import { formatINR } from '../../../shared/money.ts';
import DriveSync from '../components/DriveSync.tsx';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (ym: string, short = false) => {
  const [y, m] = ym.split('-').map(Number);
  return short ? MONTHS[m - 1] : `${MONTHS[m - 1]} ${y}`;
};
const monthRange = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return { from: `${ym}-01`, to: `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}` };
};
const rs = (paise: number) => formatINR(paise);

function Kpi({ label, value, sub, tone = 'text-slate-900' }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`mt-1 text-2xl font-bold tabular-nums ${tone}`}>{value}</div>
      {sub && <div className="mt-1 text-xs text-slate-500">{sub}</div>}
    </div>
  );
}

/** Stacked bars per month: collected (paid) + outstanding = total invoiced. Plain divs, no chart library. */
function MonthlyChart({ months }: { months: MonthRow[] }) {
  const max = Math.max(1, ...months.map((m) => m.total_paise));
  return (
    <div>
      <div className="flex h-56 items-end gap-2 border-b border-slate-200 px-1">
        {months.map((m) => {
          const h = (m.total_paise / max) * 100;
          const paidShare = m.total_paise ? (m.paid_paise / m.total_paise) * 100 : 0;
          return (
            <div key={m.month} className="group flex h-full flex-1 flex-col items-center justify-end" title={`${monthLabel(m.month)}\nInvoices: ${m.invoices}\nTotal: ₹ ${rs(m.total_paise)}\nPaid: ₹ ${rs(m.paid_paise)}\nOutstanding: ₹ ${rs(m.outstanding_paise)}`}>
              {m.total_paise > 0 && <div className="mb-1 hidden whitespace-nowrap text-[10px] text-slate-500 group-hover:block">₹ {formatINR(m.total_paise, { decimals: false })}</div>}
              <div className="flex w-full max-w-10 flex-col justify-end overflow-hidden rounded-t bg-indigo-400" style={{ height: `${h}%`, minHeight: m.total_paise > 0 ? 3 : 0 }}>
                <div className="bg-emerald-500" style={{ height: `${paidShare}%` }} />
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-1 flex gap-2 px-1">
        {months.map((m) => <div key={m.month} className="flex-1 text-center text-[11px] text-slate-500">{monthLabel(m.month, true)}</div>)}
      </div>
      <div className="mt-3 flex gap-4 text-xs text-slate-500">
        <span><i className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-emerald-500" />Paid</span>
        <span><i className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-indigo-400" />Outstanding</span>
      </div>
    </div>
  );
}

function exportCsv(o: Overview) {
  const head = ['Month', 'Invoices', 'Taxable value', 'CGST', 'SGST', 'IGST', 'Total GST', 'Invoice total', 'Paid', 'Outstanding', 'Cancelled'];
  const line = (label: string, m: Omit<MonthRow, 'month'>) =>
    [label, m.invoices, ...[m.taxable_paise, m.cgst_paise, m.sgst_paise, m.igst_paise, m.tax_paise, m.total_paise, m.paid_paise, m.outstanding_paise].map((p) => (p / 100).toFixed(2)), m.cancelled].join(',');
  const csv = [head.join(','), ...o.months.map((m) => line(monthLabel(m.month), m)), line(`Total FY ${o.fy}`, o.totals)].join('\r\n');
  void deliverFile(`invoices-FY-${o.fy}.csv`, '\ufeff' + csv, 'text/csv;charset=utf-8', 'download');
}

export default function Dashboard() {
  const [fy, setFy] = useState<string | undefined>(undefined);
  const q = useQuery({
    queryKey: ['overview', fy ?? 'current'],
    queryFn: () => api<Overview>('GET', `/reports/overview${fy ? `?fy=${fy}` : ''}`),
    placeholderData: (prev) => prev,
  });
  const o = q.data;
  const hasData = useMemo(() => (o?.totals.invoices ?? 0) > 0, [o]);

  if (q.isLoading) return <Spinner />;
  if (q.isError || !o) return <ErrorMsg error={q.error} />;
  const t = o.totals;
  const quoted = o.quotations;
  const quoteCount = Object.values(quoted).reduce((a, x) => a + x.count, 0);

  return (
    <div className="max-w-7xl space-y-4">
      <PageHeader title="Dashboard">
        <Select value={o.fy} onChange={(e) => setFy(e.target.value)} className="w-44" aria-label="Financial year">
          {o.fys.map((f) => <option key={f} value={f}>FY {f}{f === o.current_fy ? ' (current)' : ''}</option>)}
        </Select>
        <Button variant="secondary" onClick={() => exportCsv(o)} disabled={!hasData}>Export CSV</Button>
        <Link to="/invoices/new"><Button>+ New invoice</Button></Link>
      </PageHeader>
      <p className="-mt-2 text-sm text-slate-500">Tax invoices dated 1 Apr {o.from.slice(0, 4)} – 31 Mar {o.to.slice(0, 4)}. Cancelled invoices are excluded from the amounts.</p>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi label="Total invoiced" value={`₹ ${rs(t.total_paise)}`} sub={`${t.invoices} invoice${t.invoices === 1 ? '' : 's'}${t.cancelled ? ` · ${t.cancelled} cancelled` : ''}`} />
        <Kpi label="Taxable value" value={`₹ ${rs(t.taxable_paise)}`} sub="Before GST" />
        <Kpi label="GST" value={`₹ ${rs(t.tax_paise)}`} sub={`CGST ${rs(t.cgst_paise)} · SGST ${rs(t.sgst_paise)} · IGST ${rs(t.igst_paise)}`} />
        <Kpi label="Outstanding" value={`₹ ${rs(t.outstanding_paise)}`} sub={`Paid ₹ ${rs(t.paid_paise)}`} tone={t.outstanding_paise > 0 ? 'text-amber-600' : 'text-emerald-600'} />
      </div>

      <Card title="Invoiced by month">
        {hasData ? <MonthlyChart months={o.months} /> : <p className="py-8 text-center text-sm text-slate-400">No invoices in FY {o.fy} yet.</p>}
      </Card>

      <Card title={`Monthly report — FY ${o.fy}`} className="overflow-x-auto">
        <table className="w-full min-w-[900px] text-sm">
          <thead className="text-left text-xs uppercase text-slate-500">
            <tr>
              <th className="pb-2">Month</th><th className="pb-2 text-right">Invoices</th><th className="pb-2 text-right">Taxable</th><th className="pb-2 text-right">CGST</th>
              <th className="pb-2 text-right">SGST</th><th className="pb-2 text-right">IGST</th><th className="pb-2 text-right">Total</th><th className="pb-2 text-right">Outstanding</th><th />
            </tr>
          </thead>
          <tbody>
            {o.months.map((m) => {
              const r = monthRange(m.month);
              return (
                <tr key={m.month} className={`border-t border-slate-100 ${m.invoices === 0 ? 'text-slate-400' : ''}`}>
                  <td className="py-1.5 font-medium">{monthLabel(m.month)}</td>
                  <td className="text-right tabular-nums">{m.invoices}</td>
                  <td className="text-right tabular-nums">{rs(m.taxable_paise)}</td>
                  <td className="text-right tabular-nums">{rs(m.cgst_paise)}</td>
                  <td className="text-right tabular-nums">{rs(m.sgst_paise)}</td>
                  <td className="text-right tabular-nums">{rs(m.igst_paise)}</td>
                  <td className="text-right font-medium tabular-nums">{rs(m.total_paise)}</td>
                  <td className="text-right tabular-nums">{rs(m.outstanding_paise)}</td>
                  <td className="pl-3 text-right">{m.invoices + m.cancelled > 0 && <Link className="text-indigo-600 hover:underline" to={`/invoices?from=${r.from}&to=${r.to}`}>View</Link>}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-slate-300 font-bold">
              <td className="py-2">Total</td><td className="text-right tabular-nums">{t.invoices}</td><td className="text-right tabular-nums">{rs(t.taxable_paise)}</td>
              <td className="text-right tabular-nums">{rs(t.cgst_paise)}</td><td className="text-right tabular-nums">{rs(t.sgst_paise)}</td><td className="text-right tabular-nums">{rs(t.igst_paise)}</td>
              <td className="text-right tabular-nums">{rs(t.total_paise)}</td><td className="text-right tabular-nums">{rs(t.outstanding_paise)}</td><td />
            </tr>
          </tfoot>
        </table>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="By financial year" className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase text-slate-500">
              <tr><th className="pb-2">FY</th><th className="pb-2 text-right">Invoices</th><th className="pb-2 text-right">Taxable</th><th className="pb-2 text-right">GST</th><th className="pb-2 text-right">Total</th><th className="pb-2 text-right">Outstanding</th></tr>
            </thead>
            <tbody>
              {o.fy_summary.map((r) => (
                <tr key={r.fy} className={`cursor-pointer border-t border-slate-100 hover:bg-slate-50 ${r.fy === o.fy ? 'bg-indigo-50 font-medium' : ''}`} onClick={() => setFy(r.fy)}>
                  <td className="py-1.5">{r.fy}</td><td className="text-right tabular-nums">{r.invoices}</td><td className="text-right tabular-nums">{rs(r.taxable_paise)}</td>
                  <td className="text-right tabular-nums">{rs(r.tax_paise)}</td><td className="text-right tabular-nums">{rs(r.total_paise)}</td><td className="text-right tabular-nums">{rs(r.outstanding_paise)}</td>
                </tr>
              ))}
              {o.fy_summary.length === 0 && <tr><td colSpan={6} className="py-6 text-center text-slate-400">No invoices yet.</td></tr>}
            </tbody>
          </table>
        </Card>

        <div className="space-y-4">
          <Card title={`Top clients — FY ${o.fy}`}>
            {o.top_clients.length === 0 ? <p className="text-sm text-slate-400">No data.</p> : (
              <ol className="space-y-1.5 text-sm">
                {o.top_clients.map((c, i) => (
                  <li key={c.client_id} className="flex justify-between gap-2">
                    <span className="truncate"><span className="mr-2 text-slate-400">{i + 1}.</span>{c.name} <span className="text-xs text-slate-400">({c.invoices})</span></span>
                    <span className="tabular-nums">₹ {rs(c.total_paise)}</span>
                  </li>
                ))}
              </ol>
            )}
          </Card>
          <Card title={`Quotations — FY ${o.fy}`}>
            {quoteCount === 0 ? <p className="text-sm text-slate-400">No quotations.</p> : (
              <ul className="space-y-1.5 text-sm">
                {(['OPEN', 'ACCEPTED', 'CONVERTED', 'REJECTED'] as const).map((s) => (
                  <li key={s} className="flex justify-between"><span>{s[0] + s.slice(1).toLowerCase()} <span className="text-xs text-slate-400">({quoted[s].count})</span></span><span className="tabular-nums">₹ {rs(quoted[s].total_paise)}</span></li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>

      <DriveSync />
    </div>
  );
}
