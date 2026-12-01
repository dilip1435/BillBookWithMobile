import type { Db } from '../db/core.ts';
import { fyLabel, fyMonths, fyOf, fyRange } from '../../../shared/fy.ts';

type Row = Record<string, any>;

export interface MonthRow {
  month: string; // YYYY-MM
  invoices: number;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  tax_paise: number;
  total_paise: number;
  paid_paise: number;
  outstanding_paise: number;
  cancelled: number;
}

const n = (v: unknown) => Number(v ?? 0);
const todayISO = () => new Date().toLocaleDateString('en-CA');

/**
 * Dashboard numbers for one financial year (default: the current one).
 * Cancelled invoices are excluded from every amount and only counted; amounts are summed in integer paise.
 * Invoices are bucketed by invoice date (issue_date), which is what GST returns use.
 */
export function overview(db: Db, requestedFy?: string) {
  const currentFy = fyOf(todayISO());
  const fy = requestedFy ?? currentFy;
  const { from, to } = fyRange(fy);

  const live = `doc_type = 'TAX_INVOICE' AND status <> 'CANCELLED' AND issue_date BETWEEN ? AND ?`;

  const byMonth = new Map<string, Row>();
  for (const r of db
    .prepare(
      `SELECT substr(issue_date, 1, 7) AS month, COUNT(*) AS invoices, SUM(subtotal_paise) AS taxable, SUM(cgst_paise) AS cgst,
              SUM(sgst_paise) AS sgst, SUM(igst_paise) AS igst, SUM(total_tax_paise) AS tax, SUM(grand_total_paise) AS total,
              SUM(CASE WHEN status = 'PAID' THEN grand_total_paise ELSE 0 END) AS paid
       FROM documents WHERE ${live} GROUP BY month`,
    )
    .all(from, to) as Row[]) byMonth.set(r.month, r);

  const cancelledBy = new Map<string, number>();
  for (const r of db
    .prepare(`SELECT substr(issue_date, 1, 7) AS month, COUNT(*) AS c FROM documents WHERE doc_type = 'TAX_INVOICE' AND status = 'CANCELLED' AND issue_date BETWEEN ? AND ? GROUP BY month`)
    .all(from, to) as Row[]) cancelledBy.set(r.month, n(r.c));

  const months: MonthRow[] = fyMonths(fy).map((month) => {
    const r = byMonth.get(month);
    const total = n(r?.total);
    const paid = n(r?.paid);
    return {
      month, invoices: n(r?.invoices), taxable_paise: n(r?.taxable), cgst_paise: n(r?.cgst), sgst_paise: n(r?.sgst), igst_paise: n(r?.igst),
      tax_paise: n(r?.tax), total_paise: total, paid_paise: paid, outstanding_paise: total - paid, cancelled: cancelledBy.get(month) ?? 0,
    };
  });

  const sum = (k: keyof MonthRow) => months.reduce((a, m) => a + (m[k] as number), 0);
  const totals = {
    invoices: sum('invoices'), taxable_paise: sum('taxable_paise'), cgst_paise: sum('cgst_paise'), sgst_paise: sum('sgst_paise'),
    igst_paise: sum('igst_paise'), tax_paise: sum('tax_paise'), total_paise: sum('total_paise'), paid_paise: sum('paid_paise'),
    outstanding_paise: sum('outstanding_paise'), cancelled: sum('cancelled'),
  };

  const topClients = (db
    .prepare(
      `SELECT c.id AS client_id, c.name, COUNT(*) AS invoices, SUM(d.grand_total_paise) AS total
       FROM documents d JOIN clients c ON c.id = d.client_id
       WHERE d.doc_type = 'TAX_INVOICE' AND d.status <> 'CANCELLED' AND d.issue_date BETWEEN ? AND ?
       GROUP BY c.id ORDER BY total DESC LIMIT 5`,
    )
    .all(from, to) as Row[]).map((r) => ({ client_id: r.client_id, name: r.name, invoices: n(r.invoices), total_paise: n(r.total) }));

  const quotations = Object.fromEntries(
    (['OPEN', 'ACCEPTED', 'REJECTED', 'CONVERTED'] as const).map((s) => [s, { count: 0, total_paise: 0 }]),
  ) as Record<string, { count: number; total_paise: number }>;
  for (const r of db
    .prepare(`SELECT status, COUNT(*) AS c, SUM(grand_total_paise) AS total FROM documents WHERE doc_type = 'QUOTATION' AND issue_date BETWEEN ? AND ? GROUP BY status`)
    .all(from, to) as Row[]) quotations[r.status] = { count: n(r.c), total_paise: n(r.total) };

  // Year-over-year across every financial year that has invoices.
  const fyRows = (db
    .prepare(
      `SELECT CASE WHEN CAST(substr(issue_date, 6, 2) AS INTEGER) >= 4 THEN CAST(substr(issue_date, 1, 4) AS INTEGER)
                   ELSE CAST(substr(issue_date, 1, 4) AS INTEGER) - 1 END AS start_year,
              COUNT(*) AS invoices, SUM(subtotal_paise) AS taxable, SUM(total_tax_paise) AS tax, SUM(grand_total_paise) AS total,
              SUM(CASE WHEN status = 'PAID' THEN grand_total_paise ELSE 0 END) AS paid
       FROM documents WHERE doc_type = 'TAX_INVOICE' AND status <> 'CANCELLED' GROUP BY start_year ORDER BY start_year DESC`,
    )
    .all() as Row[]).map((r) => ({
    fy: fyLabel(n(r.start_year)), invoices: n(r.invoices), taxable_paise: n(r.taxable), tax_paise: n(r.tax), total_paise: n(r.total),
    outstanding_paise: n(r.total) - n(r.paid),
  }));

  const fys = [...new Set([currentFy, fy, ...fyRows.map((r) => r.fy)])].sort().reverse();
  return { fy, from, to, current_fy: currentFy, fys, totals, months, top_clients: topClients, quotations, fy_summary: fyRows };
}
