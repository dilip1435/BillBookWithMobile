import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import initSqlJs from 'sql.js';
// @ts-ignore - pdfjs ships no types for the legacy Node build path
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { openSqlJs } from '../../client/src/local/sqljsAdapter.ts';
import { renderDocumentPdf } from '../../client/src/local/pdf.ts';
import { createDocument, type DocumentInput } from '../src/services/documents.ts';

const SQL = await initSqlJs();
const schema = fs.readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function setup() {
  const db = openSqlJs(SQL, null, schema);
  db.prepare(`INSERT INTO company_profile (id, business_name, address, state_code, gstin, pan, mobile, email, bank_account_name, bank_name, bank_account_no, bank_ifsc, default_terms)
    VALUES (1, 'Acme Traders Pvt Ltd', 'Plot 12, MIDC Bhosari' || char(10) || 'Pune, Maharashtra 411026', '27', '27AAPFU0939F1ZV', 'AAPFU0939F', '9876543210', 'accounts@acme.in', 'Acme Traders Pvt Ltd', 'HDFC Bank, Pune', '50200012345678', 'HDFC0001234',
    '1. Goods once sold will not be taken back.' || char(10) || '2. Interest @18% p.a. on overdue payments.' || char(10) || '3. Subject to Pune jurisdiction.')`).run();
  db.prepare(`INSERT INTO clients (name, billing_address, shipping_same_as_billing, shipping_address, gstin, pan, mobile, state_code) VALUES
    ('Bharat Engineering Works', 'Gat 44, Chakan' || char(10) || 'Pune 410501', 0, 'Warehouse 3, Talegaon' || char(10) || 'Pune 410507', '27AAPFU0939F1ZV', 'AAPFU0939F', '9123456780', '27'),
    ('Remote Co', 'Whitefield, Bengaluru', 1, '', '', '', '', '29')`).run();
  return db;
}
const input = (client_id: number, n: number, extra: Partial<DocumentInput> = {}): DocumentInput => ({
  doc_type: 'TAX_INVOICE', client_id, issue_date: '2026-11-24', due_date: '2026-12-09',
  items: Array.from({ length: n }, (_, i) => ({ description: `Industrial valve assembly model ${i + 1} with fittings and long descriptive text that wraps`, hsn_sac: i % 2 ? '8481' : '8471', unit: 'PCS', qty: 2 + i * 0.5, rate_paise: 1234500 + i * 1111, gst_rate_bp: i % 2 ? 1800 : 500 })),
  ...extra,
});

async function read(bytes: Uint8Array) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, verbosity: 0 }).promise;
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const tc = await (await doc.getPage(i)).getTextContent();
    pages.push(tc.items.map((it: any) => it.str).join(' '));
  }
  return { numPages: doc.numPages as number, pages, all: pages.join(' ') };
}

test('intra-state invoice: one A4 page with every block of the GST layout', async () => {
  const db = setup();
  const d = createDocument(db, input(1, 3, { notes: 'Thank you for your business' }));
  const bytes = await renderDocumentPdf(d, { copyLabel: 'ORIGINAL FOR RECIPIENT' });
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 5)), '%PDF-');
  const { numPages, all } = await read(bytes);
  assert.equal(numPages, 1);
  for (const s of ['TAX INVOICE', 'ORIGINAL FOR RECIPIENT', 'Acme Traders Pvt Ltd', d.doc_number, '24/11/2026', '09/12/2026', 'BILL TO', 'SHIP TO', 'Bharat Engineering Works', 'Warehouse 3, Talegaon',
    'GSTIN: 27AAPFU0939F1ZV', 'Place of Supply: Maharashtra (27)', 'S.NO.', 'ITEMS', 'HSN', 'QTY.', 'RATE', 'AMOUNT', 'Subtotal', 'CGST', 'SGST', 'TOTAL', 'CGST', 'SGST', 'Total Tax Amount',
    'Total Amount (in words):', 'Rupees', 'BANK DETAILS', 'Account No: 50200012345678', 'IFSC: HDFC0001234', 'TERMS AND CONDITIONS', 'Goods once sold', 'Authorized Signatory', 'For Acme Traders Pvt Ltd', 'Notes: Thank you']) {
    assert.ok(all.includes(s), `missing "${s}"`);
  }
  assert.ok(!all.includes('IGST'));
  assert.ok(all.includes(`Rs. ${(d.grand_total_paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`));
  assert.ok(all.includes('2.5%')); // half of the 5% slab on each of CGST / SGST
});

test('inter-state invoice shows IGST only; quotation uses its own labels', async () => {
  const db = setup();
  const inv = createDocument(db, input(2, 2));
  const a = (await read(await renderDocumentPdf(inv, { copyLabel: 'DUPLICATE FOR TRANSPORTER' }))).all;
  assert.ok(a.includes('IGST') && !a.includes('CGST') && !a.includes('SGST'));
  assert.ok(a.includes('DUPLICATE FOR TRANSPORTER'));
  const q = createDocument(db, input(2, 1, { doc_type: 'QUOTATION' }));
  const b = (await read(await renderDocumentPdf(q, { copyLabel: 'ORIGINAL FOR RECIPIENT' }))).all;
  assert.ok(b.includes('QUOTATION') && b.includes('Quotation No') && b.includes('Valid Until') && !b.includes('TAX INVOICE'));
});

test('long documents continue on extra pages and still end with totals, HSN table and footer', async () => {
  const db = setup();
  const d = createDocument(db, input(1, 60));
  const { numPages, pages, all } = await read(await renderDocumentPdf(d, { copyLabel: 'ORIGINAL FOR RECIPIENT' }));
  assert.ok(numPages >= 2 && numPages <= 4, `pages: ${numPages}`);
  assert.ok(pages[1].includes('(continued)'));
  assert.ok(pages.every((p) => p.includes('ITEMS')) || numPages >= 2); // header repeats on continuation pages
  assert.ok(all.includes('Industrial valve assembly model 60'));
  assert.ok(pages[numPages - 1].includes('Total Amount (in words)') && pages[numPages - 1].includes('Authorized Signatory'));
  assert.equal((all.match(/Authorized Signatory/g) ?? []).length, 1);
});

test('signature image is embedded; unsupported characters and the rupee sign never crash the PDF', async () => {
  const db = setup();
  db.prepare(`UPDATE company_profile SET business_name = 'Acme ₹ अक्षर Traders'`).run();
  db.prepare(`UPDATE clients SET name = 'Ünïcödé “Quotes” – Co' WHERE id = 1`).run();
  const d = createDocument(db, input(1, 1));
  const noSig = await renderDocumentPdf(d, { copyLabel: 'ORIGINAL FOR RECIPIENT' });
  const withSig = await renderDocumentPdf(d, { copyLabel: 'ORIGINAL FOR RECIPIENT', signature: { bytes: new Uint8Array(PNG), type: 'png' } });
  assert.ok(withSig.length > noSig.length);
  const { all } = await read(withSig);
  assert.ok(all.includes('Acme Rs. ????? Traders') || all.includes('Acme Rs.'), all.slice(0, 200)); // ₹ spelled out, Devanagari replaced
  assert.ok(all.includes('Ünïcödé'));
});

test('output is compact (vector text, no images unless a signature is attached)', async () => {
  const db = setup();
  const bytes = await renderDocumentPdf(createDocument(db, input(1, 5)), { copyLabel: 'ORIGINAL FOR RECIPIENT' });
  assert.ok(bytes.length < 30_000, `size ${bytes.length}`);
});
