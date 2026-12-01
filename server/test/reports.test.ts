import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fyMonths, fyOf, fyRange, isValidFy } from '../../shared/fy.ts';
import { openDb } from '../src/db/connection.ts';
import { createDocument, setDocumentStatus, type DocumentInput } from '../src/services/documents.ts';
import { overview } from '../src/services/reports.ts';

test('financial year helpers', () => {
  assert.equal(fyOf('2026-03-31'), '2025-26');
  assert.equal(fyOf('2026-04-01'), '2026-27');
  assert.equal(fyOf('2026-01-15'), '2025-26');
  assert.equal(fyOf('2099-12-31'), '2099-00');
  assert.deepEqual(fyRange('2025-26'), { from: '2025-04-01', to: '2026-03-31' });
  assert.deepEqual(fyMonths('2025-26'), ['2025-04', '2025-05', '2025-06', '2025-07', '2025-08', '2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03']);
  assert.equal(isValidFy('2025-26'), true);
  assert.equal(isValidFy('2025-27'), false);
  assert.equal(isValidFy('25-26'), false);
  assert.throws(() => fyRange('bad'));
});

function setup() {
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO company_profile (id, business_name, address, state_code) VALUES (1, 'Acme', 'Pune', '27')`).run();
  db.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES ('Local Co', 'Mumbai', '27'), ('Remote Co', 'Bengaluru', '29')`).run();
  return db;
}
const doc = (client_id: number, issue_date: string, rate_paise: number, doc_type: DocumentInput['doc_type'] = 'TAX_INVOICE'): DocumentInput => ({
  doc_type, client_id, issue_date, items: [{ description: 'X', hsn_sac: '8471', unit: 'PCS', qty: 1, rate_paise, gst_rate_bp: 1800 }],
});

test('overview groups invoices by month and financial year, excludes cancelled, tracks paid/outstanding', () => {
  const db = setup();
  createDocument(db, doc(1, '2025-04-01', 100000)); // FY 2025-26, April, intra-state -> CGST+SGST
  createDocument(db, doc(2, '2025-04-30', 200000)); // April, inter-state -> IGST
  const may = createDocument(db, doc(1, '2025-05-10', 100000));
  setDocumentStatus(db, may.id, 'PAID');
  const cancelled = createDocument(db, doc(1, '2025-05-11', 999900));
  setDocumentStatus(db, cancelled.id, 'CANCELLED');
  createDocument(db, doc(1, '2026-03-31', 100000)); // last day of FY 2025-26
  createDocument(db, doc(1, '2026-04-01', 500000)); // first day of FY 2026-27
  createDocument(db, doc(1, '2025-04-05', 777700, 'QUOTATION')); // quotations never count as sales

  const r = overview(db, '2025-26');
  assert.equal(r.months.length, 12);
  const apr = r.months[0];
  assert.equal(apr.month, '2025-04');
  assert.equal(apr.invoices, 2);
  assert.equal(apr.taxable_paise, 300000);
  assert.equal(apr.cgst_paise, 9000);
  assert.equal(apr.sgst_paise, 9000);
  assert.equal(apr.igst_paise, 36000);
  assert.equal(apr.total_paise, 354000);
  const mayRow = r.months[1];
  assert.deepEqual([mayRow.invoices, mayRow.total_paise, mayRow.paid_paise, mayRow.outstanding_paise, mayRow.cancelled], [1, 118000, 118000, 0, 1]);
  assert.equal(r.months[11].invoices, 1); // March 31 belongs to this FY
  assert.equal(r.totals.invoices, 4);
  assert.equal(r.totals.total_paise, 354000 + 118000 + 118000);
  assert.equal(r.totals.outstanding_paise, r.totals.total_paise - 118000);
  assert.equal(r.totals.cancelled, 1);
  assert.equal(r.quotations.OPEN.count, 1);

  assert.deepEqual(r.fy_summary.map((x) => [x.fy, x.invoices]), [['2026-27', 1], ['2025-26', 4]]);
  assert.equal(r.top_clients[0].name, 'Local Co');
  assert.ok(r.fys.includes('2026-27') && r.fys.includes('2025-26'));
  assert.equal(overview(db, '2026-27').totals.total_paise, 590000);
  assert.equal(overview(db, '2020-21').totals.invoices, 0); // empty year is zero-filled, not an error
});
