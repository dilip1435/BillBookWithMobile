import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import initSqlJs from 'sql.js';
import { openSqlJs, type SqlJsDb } from '../../client/src/local/sqljsAdapter.ts';
import { allocateDocNumber, convertQuotationToInvoice, createDocument, getDocument, updateDocument, setDocumentStatus, listDocuments, type DocumentInput } from '../src/services/documents.ts';
import { overview } from '../src/services/reports.ts';
import * as masters from '../src/services/masters.ts';
import { withTransaction } from '../src/db/core.ts';

const SQL = await initSqlJs();
const schema = fs.readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8');

function setup(): SqlJsDb {
  const db = openSqlJs(SQL, null, schema);
  db.prepare(`INSERT INTO company_profile (id, business_name, address, state_code, default_terms) VALUES (1, 'Acme Traders', 'Pune', '27', 'Pay in 15 days')`).run();
  db.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES ('Local Co', 'Mumbai', '27'), ('Remote Co', 'Bengaluru', '29')`).run();
  return db;
}
const input = (client_id: number, doc_type: DocumentInput['doc_type'] = 'TAX_INVOICE', issue_date = '2026-04-01'): DocumentInput => ({
  doc_type, client_id, issue_date,
  items: [
    { description: 'Laptop', hsn_sac: '8471', unit: 'PCS', qty: 2, rate_paise: 5000000, gst_rate_bp: 1800 },
    { description: 'Install', hsn_sac: '9987', unit: 'HRS', qty: 1.5, rate_paise: 100000, gst_rate_bp: 1800 },
  ],
});

test('schema is created at the current version, with foreign keys on', () => {
  const db = setup();
  assert.equal((db.prepare('PRAGMA user_version').get() as any).user_version, 3);
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as any).foreign_keys, 1);
  assert.throws(() => db.prepare(`INSERT INTO documents (doc_type, doc_number, status, client_id, issue_date, place_of_supply_state_code, is_inter_state, seller_snapshot, bill_to_snapshot, ship_to_snapshot, subtotal_paise, total_tax_paise, grand_total_paise, amount_in_words) VALUES ('TAX_INVOICE','X','ISSUED',999,'2026-01-01','27',0,'{}','{}','{}',0,0,0,'')`).run(), /FOREIGN KEY/i);
});

test('same GST results as the server: totals, numbering, IGST, snapshot, words', () => {
  const db = setup();
  const d = createDocument(db, input(1));
  assert.equal(d.doc_number, 'INV-001');
  assert.equal(d.subtotal_paise, 10150000);
  assert.equal(d.cgst_paise, d.sgst_paise);
  assert.equal(d.grand_total_paise, 10150000 + 1827000);
  assert.match(d.amount_in_words, /Rupees$/);
  assert.equal(d.terms, 'Pay in 15 days');
  assert.equal(createDocument(db, input(1)).doc_number, 'INV-002');
  assert.equal(createDocument(db, input(2)).igst_paise, 1827000);
  db.prepare(`UPDATE clients SET name = 'Renamed' WHERE id = 1`).run();
  assert.equal(getDocument(db, d.id).bill_to.name, 'Local Co'); // immutable snapshot
});

test('transactions roll back completely (and do not burn a number)', () => {
  const db = setup();
  const bad = input(1);
  bad.items[1].product_id = 9999; // FK violation after header + counter were written
  assert.throws(() => createDocument(db, bad));
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM documents').get() as any).n, 0);
  assert.equal(db.isTransaction, false);
  assert.equal(createDocument(db, input(1)).doc_number, 'INV-001');
  assert.throws(() => withTransaction(db, () => { allocateDocNumber(db, 'TAX_INVOICE'); throw new Error('boom'); }), /boom/);
  assert.equal(withTransaction(db, () => allocateDocNumber(db, 'TAX_INVOICE')), 'INV-002');
});

test('quotation -> invoice conversion is atomic, once only; manual numbers are unique', () => {
  const db = setup();
  const q = createDocument(db, input(1, 'QUOTATION'));
  const inv = convertQuotationToInvoice(db, q.id, { issue_date: '2026-04-10', doc_number: 'CUSTOM-9' });
  assert.equal(inv.doc_number, 'CUSTOM-9');
  assert.equal(getDocument(db, q.id).status, 'CONVERTED');
  assert.throws(() => convertQuotationToInvoice(db, q.id, { issue_date: '2026-04-11' }), /already been converted/);
  assert.throws(() => createDocument(db, { ...input(1), doc_number: 'custom-9' }), /already used/);
  const edited = updateDocument(db, inv.id, { ...input(2), doc_number: 'ACME/7' });
  assert.equal(edited.doc_number, 'ACME/7');
  assert.equal(setDocumentStatus(db, inv.id, 'PAID').status, 'PAID');
  assert.equal(listDocuments(db, { type: 'TAX_INVOICE', q: 'acme', page: 1, pageSize: 10 }).total, 1);
});

test('reports / dashboard numbers match', () => {
  const db = setup();
  createDocument(db, input(1, 'TAX_INVOICE', '2025-04-01'));
  const c = createDocument(db, input(1, 'TAX_INVOICE', '2025-05-11'));
  setDocumentStatus(db, c.id, 'CANCELLED');
  createDocument(db, input(1, 'TAX_INVOICE', '2026-04-01'));
  const r = overview(db, '2025-26');
  assert.equal(r.totals.invoices, 1);
  assert.equal(r.totals.cancelled, 1);
  assert.deepEqual(r.fy_summary.map((x) => [x.fy, x.invoices]), [['2026-27', 1], ['2025-26', 1]]);
});

test('master data services work (including RETURNING-free reads, unique/FK errors)', () => {
  const db = setup();
  const p = masters.createProduct(db, { name: 'Laptop', description: '', hsn_sac: '8471', unit: 'PCS', default_rate_paise: 5000000, gst_rate_bp: 1800, is_active: true });
  assert.equal(p.name, 'Laptop');
  assert.equal(masters.listProducts(db, 'lap').length, 1);
  createDocument(db, input(2));
  assert.throws(() => masters.deleteClient(db, 2), /deactivate/); // clients with documents cannot be deleted
  masters.deleteClient(db, 1); // but an unused one can
  assert.equal(masters.listClients(db, '', true).length, 1);
});

test('export -> reopen round trip keeps everything, and stays usable afterwards', () => {
  const db = setup();
  createDocument(db, input(1));
  const bytes = db.export();
  assert.ok(bytes.length > 1000);
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as any).foreign_keys, 1); // restored after export()
  assert.equal(createDocument(db, input(1)).doc_number, 'INV-002'); // still works after export
  const reopened = openSqlJs(SQL, bytes, schema);
  assert.equal((reopened.prepare('SELECT COUNT(*) AS n FROM documents').get() as any).n, 1);
  assert.equal(createDocument(reopened, input(1)).doc_number, 'INV-002');
  assert.equal((reopened.prepare('PRAGMA integrity_check').get() as any).integrity_check, 'ok');
});
