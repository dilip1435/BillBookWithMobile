import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, withTransaction } from '../src/db/connection.ts';
import { allocateDocNumber, convertQuotationToInvoice, createDocument, getDocument, peekNextDocNumber, updateDocument, setDocumentStatus, type DocumentInput } from '../src/services/documents.ts';

function setup() {
  const db = openDb(':memory:');
  db.prepare(
    `INSERT INTO company_profile (id, business_name, address, state_code, gstin, default_terms) VALUES (1, 'Acme Traders', 'Pune', '27', '27AAPFU0939F1ZV', 'Pay in 15 days')`,
  ).run();
  const local = Number(db.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES ('Local Co', 'Mumbai', '27')`).run().lastInsertRowid);
  const remote = Number(db.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES ('Remote Co', 'Bengaluru', '29')`).run().lastInsertRowid);
  return { db, local, remote };
}

const input = (client_id: number, doc_type: DocumentInput['doc_type'] = 'TAX_INVOICE'): DocumentInput => ({
  doc_type, client_id, issue_date: '2026-04-01',
  items: [
    { description: 'Laptop', hsn_sac: '8471', unit: 'PCS', qty: 2, rate_paise: 5000000, gst_rate_bp: 1800 },
    { description: 'Install', hsn_sac: '9987', unit: 'HRS', qty: 1.5, rate_paise: 100000, gst_rate_bp: 1800 },
  ],
});

test('pragmas are applied', () => {
  const { db } = setup();
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as any).foreign_keys, 1);
  assert.equal((db.prepare('PRAGMA synchronous').get() as any).synchronous, 1); // NORMAL
});

test('create invoice: header, items, HSN summary and sequence move together', () => {
  const { db, local } = setup();
  const d = createDocument(db, input(local));
  assert.equal(d.doc_number, 'INV-001');
  assert.equal(d.status, 'ISSUED');
  assert.equal(d.items.length, 2);
  assert.equal(d.tax_summary.length, 2);
  assert.equal(d.subtotal_paise, 10150000);
  assert.equal(d.cgst_paise, d.sgst_paise);
  assert.equal(d.igst_paise, 0);
  assert.equal(d.grand_total_paise, 10150000 + 1827000);
  assert.match(d.amount_in_words, /Rupees$/);
  assert.equal(d.terms, 'Pay in 15 days');
  assert.equal(createDocument(db, input(local)).doc_number, 'INV-002');
  assert.equal(createDocument(db, input(local, 'QUOTATION')).doc_number, 'QTN-001');
});

test('inter-state client gets IGST', () => {
  const { db, remote } = setup();
  const d = createDocument(db, input(remote));
  assert.equal(d.is_inter_state, 1);
  assert.equal(d.igst_paise, 1827000);
  assert.equal(d.cgst_paise + d.sgst_paise, 0);
});

test('a failure mid-transaction rolls everything back and the number is not burned (gap-free)', () => {
  const { db, local } = setup();
  const bad = input(local);
  bad.items[1].product_id = 9999; // violates FK on document_items -> fails AFTER header + counter were written
  assert.throws(() => createDocument(db, bad));
  const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as any).n;
  assert.equal(count('documents'), 0);
  assert.equal(count('document_items'), 0);
  assert.equal(count('document_tax_summary'), 0);
  assert.equal(createDocument(db, input(local)).doc_number, 'INV-001');
});

test('withTransaction rolls back sequence increments on throw', () => {
  const { db } = setup();
  assert.throws(() => withTransaction(db, () => { allocateDocNumber(db, 'TAX_INVOICE'); throw new Error('boom'); }), /boom/);
  assert.equal(withTransaction(db, () => allocateDocNumber(db, 'TAX_INVOICE')), 'INV-001');
});

test('convert quotation: invoice created and quotation CONVERTED atomically; second convert rejected', () => {
  const { db, local } = setup();
  const q = createDocument(db, input(local, 'QUOTATION'));
  assert.equal(q.status, 'OPEN');
  const inv = convertQuotationToInvoice(db, q.id, { issue_date: '2026-04-10', due_date: '2026-04-25' });
  assert.equal(inv.doc_type, 'TAX_INVOICE');
  assert.equal(inv.doc_number, 'INV-001');
  assert.equal(inv.source_quotation_id, q.id);
  assert.equal(inv.grand_total_paise, q.grand_total_paise);
  const q2 = getDocument(db, q.id);
  assert.equal(q2.status, 'CONVERTED');
  assert.equal(q2.converted_invoice_id, inv.id);
  assert.throws(() => convertQuotationToInvoice(db, q.id, { issue_date: '2026-04-11' }), /already been converted/);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE doc_type='TAX_INVOICE'`).get() as any).n, 1);
  assert.throws(() => updateDocument(db, q.id, input(local, 'QUOTATION')), /cannot be edited/);
});

test('failed conversion leaves quotation untouched and INV number unconsumed', () => {
  const { db, local } = setup();
  const q = createDocument(db, input(local, 'QUOTATION'));
  db.exec(`CREATE TRIGGER sabotage BEFORE INSERT ON document_tax_summary BEGIN SELECT RAISE(ABORT, 'disk full'); END`); // fails after header + counter + items
  assert.throws(() => convertQuotationToInvoice(db, q.id, { issue_date: '2026-04-10' }));
  assert.equal(getDocument(db, q.id).status, 'OPEN');
  assert.equal((db.prepare(`SELECT next_number AS n FROM sequences WHERE doc_type='TAX_INVOICE'`).get() as any).n, 1);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE doc_type='TAX_INVOICE'`).get() as any).n, 0);
});

test('edit recomputes totals, keeps number; cancelled invoices are frozen', () => {
  const { db, local, remote } = setup();
  const d = createDocument(db, input(local));
  const edited = updateDocument(db, d.id, { ...input(remote), items: [input(remote).items[0]] });
  assert.equal(edited.doc_number, d.doc_number);
  assert.equal(edited.items.length, 1);
  assert.equal(edited.tax_summary.length, 1);
  assert.equal(edited.igst_paise, 1800000);
  setDocumentStatus(db, d.id, 'CANCELLED');
  assert.throws(() => updateDocument(db, d.id, input(local)), /cannot be edited/);
  assert.throws(() => setDocumentStatus(db, d.id, 'PAID'), /final/);
});

test('manual numbers: unique per type, editable, and auto-numbering skips used ones', () => {
  const { db, local } = setup();
  const a = createDocument(db, { ...input(local), doc_number: 'INV-050' });
  assert.equal(a.doc_number, 'INV-050');
  assert.equal((db.prepare(`SELECT next_number AS n FROM sequences WHERE doc_type='TAX_INVOICE'`).get() as any).n, 1); // counter untouched
  assert.throws(() => createDocument(db, { ...input(local), doc_number: 'inv-050' }), /already used/); // case-insensitive
  assert.equal(createDocument(db, { ...input(local, 'QUOTATION'), doc_number: 'INV-050' }).doc_number, 'INV-050'); // other type is independent

  const auto = createDocument(db, input(local));
  assert.equal(auto.doc_number, 'INV-001');
  createDocument(db, { ...input(local), doc_number: 'INV-002' }); // typed number equal to a future auto number
  assert.equal(createDocument(db, input(local)).doc_number, 'INV-003'); // auto-numbering skips INV-002
  assert.equal(peekNextDocNumber(db, 'TAX_INVOICE'), 'INV-004');

  const renamed = updateDocument(db, auto.id, { ...input(local), doc_number: 'ACME/25-26/7' });
  assert.equal(renamed.doc_number, 'ACME/25-26/7');
  assert.throws(() => updateDocument(db, auto.id, { ...input(local), doc_number: 'INV-050' }), /already used/);
  assert.equal(updateDocument(db, auto.id, { ...input(local), doc_number: 'ACME/25-26/7' }).doc_number, 'ACME/25-26/7'); // keeping own number is fine
  assert.equal(updateDocument(db, auto.id, input(local)).doc_number, 'ACME/25-26/7'); // omitted => unchanged
});

test('convert accepts a custom invoice number and fails atomically if it is taken', () => {
  const { db, local } = setup();
  createDocument(db, { ...input(local), doc_number: 'TAKEN-1' });
  const q = createDocument(db, input(local, 'QUOTATION'));
  assert.throws(() => convertQuotationToInvoice(db, q.id, { issue_date: '2026-04-10', doc_number: 'TAKEN-1' }), /already used/);
  assert.equal(getDocument(db, q.id).status, 'OPEN');
  const inv = convertQuotationToInvoice(db, q.id, { issue_date: '2026-04-10', doc_number: 'CUSTOM-9' });
  assert.equal(inv.doc_number, 'CUSTOM-9');
  assert.equal(getDocument(db, q.id).status, 'CONVERTED');
});

test('two processes/connections on one DB file never issue duplicate or skipped numbers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-share-'));
  const file = path.join(dir, 'billing.db');
  const a = openDb(file); // e.g. the desktop app
  const b = openDb(file); // e.g. the dev/web server
  try {
    a.prepare(`INSERT INTO company_profile (id, business_name, address, state_code) VALUES (1, 'Acme', 'Pune', '27')`).run();
    a.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES ('C', 'Mumbai', '27')`).run();
    const numbers: string[] = [];
    for (let i = 0; i < 10; i++) numbers.push(createDocument(i % 2 ? a : b, input(1)).doc_number);
    assert.deepEqual(numbers, Array.from({ length: 10 }, (_, i) => `INV-${String(i + 1).padStart(3, '0')}`));
    // each connection sees the other's writes immediately
    assert.equal((a.prepare('SELECT COUNT(*) AS n FROM documents').get() as any).n, 10);
    assert.equal((b.prepare('SELECT COUNT(*) AS n FROM documents').get() as any).n, 10);
  } finally {
    a.close();
    b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a v1 database is upgraded in place to v2 (new indexes, data untouched)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-mig-'));
  const file = path.join(dir, 'billing.db');
  try {
    const a = openDb(file);
    a.prepare(`INSERT INTO company_profile (id, business_name, address, state_code) VALUES (1, 'Acme', 'Pune', '27')`).run();
    a.prepare(`INSERT INTO clients (name, billing_address, state_code) VALUES ('C', 'Mumbai', '27')`).run();
    createDocument(a, input(1));
    a.exec('DROP INDEX uq_documents_number_nocase; DROP INDEX idx_documents_report; DROP INDEX uq_admins_email; DROP INDEX uq_admins_mobile; ALTER TABLE admins DROP COLUMN email; ALTER TABLE admins DROP COLUMN mobile; PRAGMA user_version = 1;'); // simulate an old file
    a.close();

    const b = openDb(file);
    assert.equal((b.prepare('PRAGMA user_version').get() as any).user_version, 3);
    const idx = (b.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name IN ('uq_documents_number_nocase','idx_documents_report','uq_admins_email','uq_admins_mobile')`).all() as any[]).length;
    assert.equal(idx, 4);
    assert.equal(createDocument(b, input(1)).doc_number, 'INV-002');
    assert.throws(() => createDocument(b, { ...input(1), doc_number: 'inv-001' }), /already used/);
    b.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshots keep issued documents stable when masters change', () => {
  const { db, local } = setup();
  const d = createDocument(db, input(local));
  db.prepare(`UPDATE clients SET name = 'Renamed' WHERE id = ?`).run(local);
  db.prepare(`UPDATE company_profile SET business_name = 'New Name' WHERE id = 1`).run();
  const again = getDocument(db, d.id);
  assert.equal(again.bill_to.name, 'Local Co');
  assert.equal(again.seller.business_name, 'Acme Traders');
});
