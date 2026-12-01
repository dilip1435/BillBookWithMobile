import type { Db } from '../db/core.ts';
import { withTransaction } from '../db/core.ts';
import { computeTotals } from '../../../shared/gst.ts';
import { qtyToMilli } from '../../../shared/money.ts';
import { amountInWords } from '../../../shared/numberToWords.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';

export type DocType = 'QUOTATION' | 'TAX_INVOICE';
export type DocStatus = 'OPEN' | 'ACCEPTED' | 'REJECTED' | 'CONVERTED' | 'ISSUED' | 'PAID' | 'CANCELLED';

export interface ItemInput {
  product_id?: number | null;
  description: string;
  hsn_sac: string;
  unit: string;
  qty: number; // decimal, max 3 dp
  rate_paise: number;
  gst_rate_bp: number;
}

export interface DocumentInput {
  doc_type: DocType;
  doc_number?: string; // optional manual number; auto-assigned when omitted
  client_id: number;
  issue_date: string; // YYYY-MM-DD
  due_date?: string | null;
  place_of_supply_state_code?: string; // defaults to the client's state
  notes?: string;
  terms?: string; // defaults to company default terms
  items: ItemInput[];
}

type Row = Record<string, any>;

const INITIAL_STATUS: Record<DocType, DocStatus> = { QUOTATION: 'OPEN', TAX_INVOICE: 'ISSUED' };
const EDITABLE: Record<DocType, DocStatus[]> = {
  QUOTATION: ['OPEN', 'ACCEPTED', 'REJECTED'],
  TAX_INVOICE: ['ISSUED'],
};
const SETTABLE: Record<DocType, DocStatus[]> = {
  QUOTATION: ['OPEN', 'ACCEPTED', 'REJECTED'],
  TAX_INVOICE: ['ISSUED', 'PAID', 'CANCELLED'],
};

/** Gap-free number: the counter UPDATE is part of the caller's transaction, so a rollback un-consumes it.
 *  Numbers already taken (e.g. typed in manually) are skipped. */
export function allocateDocNumber(db: Db, docType: DocType): string {
  for (;;) {
    const row = db
      .prepare(
        `UPDATE sequences SET next_number = next_number + 1 WHERE doc_type = ?
         RETURNING prefix, next_number - 1 AS issued, padding`,
      )
      .get(docType) as Row | undefined;
    if (!row) throw new Error(`No sequence configured for ${docType}`);
    const number = `${row.prefix}${String(row.issued).padStart(row.padding, '0')}`;
    if (!numberInUse(db, docType, number)) return number;
  }
}

/** The number the next auto-allocation would produce (does not consume it). */
export function peekNextDocNumber(db: Db, docType: DocType): string {
  const row = db.prepare('SELECT prefix, next_number, padding FROM sequences WHERE doc_type = ?').get(docType) as Row | undefined;
  if (!row) throw new Error(`No sequence configured for ${docType}`);
  for (let n = row.next_number as number; ; n++) {
    const number = `${row.prefix}${String(n).padStart(row.padding, '0')}`;
    if (!numberInUse(db, docType, number)) return number;
  }
}

function numberInUse(db: Db, docType: DocType, number: string, exceptId?: number): boolean {
  return !!db
    .prepare('SELECT 1 FROM documents WHERE doc_type = ? AND doc_number = ? COLLATE NOCASE AND id <> ?')
    .get(docType, number, exceptId ?? -1);
}

/** A typed number must be unique; auto-allocation is used when it is empty or equals the next number. */
function resolveNumber(db: Db, docType: DocType, requested: string | undefined, exceptId?: number): string | null {
  if (!requested) return null;
  if (numberInUse(db, docType, requested, exceptId)) throw conflict(`${requested} is already used by another document`);
  return requested;
}

function snapshots(db: Db, input: DocumentInput) {
  const company = db.prepare('SELECT * FROM company_profile WHERE id = 1').get() as Row | undefined;
  if (!company) throw badRequest('Set up the company profile before creating documents');
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(input.client_id) as Row | undefined;
  if (!client) throw badRequest(`Client ${input.client_id} does not exist`);

  const { id: _id, updated_at: _u, ...seller } = company;
  const party = (address: string) => ({
    name: client.name, address, gstin: client.gstin, pan: client.pan, mobile: client.mobile, state_code: client.state_code,
  });
  const billing = party(client.billing_address);
  const shipping = client.shipping_same_as_billing ? billing : party(client.shipping_address);
  return {
    company,
    client,
    seller,
    billing,
    shipping,
    placeOfSupply: input.place_of_supply_state_code ?? (client.state_code as string),
  };
}

function writeBody(db: Db, docId: number, input: DocumentInput, totals: ReturnType<typeof computeTotals>) {
  const insItem = db.prepare(
    `INSERT INTO document_items (document_id, line_no, product_id, description, hsn_sac, unit, qty_milli, rate_paise, amount_paise, gst_rate_bp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  input.items.forEach((it, i) => {
    const l = totals.lines[i];
    insItem.run(docId, i + 1, it.product_id ?? null, it.description, it.hsn_sac, it.unit, l.qtyMilli, l.ratePaise, l.amountPaise, l.gstRateBp);
  });
  const insTax = db.prepare(
    `INSERT INTO document_tax_summary (document_id, hsn_sac, gst_rate_bp, taxable_paise, cgst_paise, sgst_paise, igst_paise, total_tax_paise)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const t of totals.taxSummary) {
    insTax.run(docId, t.hsnSac, t.gstRateBp, t.taxablePaise, t.cgstPaise, t.sgstPaise, t.igstPaise, t.totalTaxPaise);
  }
}

function prepare(db: Db, input: DocumentInput) {
  if (input.items.length === 0) throw badRequest('A document needs at least one line item');
  const s = snapshots(db, input);
  const totals = computeTotals(
    input.items.map((it) => ({ qtyMilli: qtyToMilli(it.qty), ratePaise: it.rate_paise, gstRateBp: it.gst_rate_bp, hsnSac: it.hsn_sac })),
    s.company.state_code,
    s.placeOfSupply,
  );
  return { s, totals };
}

/** Header + items + HSN summary + sequence increment: one atomic transaction. */
function insertDocument(db: Db, input: DocumentInput, sourceQuotationId: number | null): number {
  const { s, totals } = prepare(db, input);
  // Typed number: used as-is (counter untouched) unless it equals the next auto number, in which case it is consumed normally.
  const manual = resolveNumber(db, input.doc_type, input.doc_number);
  const docNumber = manual && manual.toLowerCase() !== peekNextDocNumber(db, input.doc_type).toLowerCase() ? manual : allocateDocNumber(db, input.doc_type);
  const res = db
    .prepare(
      `INSERT INTO documents (doc_type, doc_number, status, client_id, issue_date, due_date, place_of_supply_state_code, is_inter_state,
         seller_snapshot, bill_to_snapshot, ship_to_snapshot, subtotal_paise, cgst_paise, sgst_paise, igst_paise, total_tax_paise,
         round_off_paise, grand_total_paise, amount_in_words, notes, terms, source_quotation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.doc_type, docNumber, INITIAL_STATUS[input.doc_type], input.client_id, input.issue_date, input.due_date ?? null,
      s.placeOfSupply, totals.isInterState ? 1 : 0,
      JSON.stringify(s.seller), JSON.stringify(s.billing), JSON.stringify(s.shipping),
      totals.subtotalPaise, totals.cgstPaise, totals.sgstPaise, totals.igstPaise, totals.totalTaxPaise,
      totals.roundOffPaise, totals.grandTotalPaise, amountInWords(totals.grandTotalPaise),
      input.notes ?? '', input.terms ?? s.company.default_terms, sourceQuotationId,
    );
  const docId = Number(res.lastInsertRowid);
  writeBody(db, docId, input, totals);
  return docId;
}

export function createDocument(db: Db, input: DocumentInput) {
  const id = withTransaction(db, () => insertDocument(db, input, null));
  return getDocument(db, id);
}

export function updateDocument(db: Db, id: number, input: DocumentInput) {
  withTransaction(db, () => {
    const cur = db.prepare('SELECT doc_type, status FROM documents WHERE id = ?').get(id) as Row | undefined;
    if (!cur) throw notFound('Document');
    if (cur.doc_type !== input.doc_type) throw badRequest('doc_type cannot be changed');
    if (!EDITABLE[cur.doc_type as DocType].includes(cur.status)) throw conflict(`A ${cur.status} document cannot be edited`);

    const { s, totals } = prepare(db, input);
    const newNumber = resolveNumber(db, cur.doc_type, input.doc_number, id); // unchanged number is allowed (excluded from the check)
    db.prepare(
      `UPDATE documents SET doc_number = COALESCE(?, doc_number), client_id = ?, issue_date = ?, due_date = ?, place_of_supply_state_code = ?, is_inter_state = ?,
         seller_snapshot = ?, bill_to_snapshot = ?, ship_to_snapshot = ?, subtotal_paise = ?, cgst_paise = ?, sgst_paise = ?,
         igst_paise = ?, total_tax_paise = ?, round_off_paise = ?, grand_total_paise = ?, amount_in_words = ?, notes = ?, terms = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`,
    ).run(
      newNumber, input.client_id, input.issue_date, input.due_date ?? null, s.placeOfSupply, totals.isInterState ? 1 : 0,
      JSON.stringify(s.seller), JSON.stringify(s.billing), JSON.stringify(s.shipping),
      totals.subtotalPaise, totals.cgstPaise, totals.sgstPaise, totals.igstPaise, totals.totalTaxPaise,
      totals.roundOffPaise, totals.grandTotalPaise, amountInWords(totals.grandTotalPaise),
      input.notes ?? '', input.terms ?? s.company.default_terms, id,
    );
    db.prepare('DELETE FROM document_items WHERE document_id = ?').run(id);
    db.prepare('DELETE FROM document_tax_summary WHERE document_id = ?').run(id);
    writeBody(db, id, input, totals);
  });
  return getDocument(db, id);
}

/** Atomically: create the Tax Invoice (+ items, HSN summary, INV counter) AND mark the quotation CONVERTED. */
export function convertQuotationToInvoice(db: Db, quotationId: number, opts: { issue_date: string; due_date?: string | null; doc_number?: string }) {
  const invoiceId = withTransaction(db, () => {
    const q = getDocument(db, quotationId);
    if (q.doc_type !== 'QUOTATION') throw badRequest('Only quotations can be converted');
    if (q.status === 'CONVERTED') throw conflict(`${q.doc_number} has already been converted`);
    if (q.status === 'REJECTED') throw conflict(`${q.doc_number} was rejected and cannot be converted`);

    const id = insertDocument(
      db,
      {
        doc_type: 'TAX_INVOICE',
        doc_number: opts.doc_number,
        client_id: q.client_id,
        issue_date: opts.issue_date,
        due_date: opts.due_date ?? null,
        place_of_supply_state_code: q.place_of_supply_state_code,
        notes: q.notes,
        terms: q.terms,
        items: q.items.map((it: Row) => ({
          product_id: it.product_id, description: it.description, hsn_sac: it.hsn_sac, unit: it.unit,
          qty: it.qty_milli / 1000, rate_paise: it.rate_paise, gst_rate_bp: it.gst_rate_bp,
        })),
      },
      quotationId,
    );
    const upd = db
      .prepare(`UPDATE documents SET status = 'CONVERTED', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status IN ('OPEN', 'ACCEPTED')`)
      .run(quotationId);
    if (upd.changes !== 1) throw conflict('Quotation status changed during conversion'); // forces ROLLBACK
    return id;
  });
  return getDocument(db, invoiceId);
}

export function setDocumentStatus(db: Db, id: number, status: DocStatus) {
  withTransaction(db, () => {
    const cur = db.prepare('SELECT doc_type, status FROM documents WHERE id = ?').get(id) as Row | undefined;
    if (!cur) throw notFound('Document');
    if (cur.status === 'CONVERTED' || cur.status === 'CANCELLED') throw conflict(`A ${cur.status} document is final`);
    if (!SETTABLE[cur.doc_type as DocType].includes(status)) throw badRequest(`${status} is not valid for ${cur.doc_type}`);
    db.prepare(`UPDATE documents SET status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(status, id);
  });
  return getDocument(db, id);
}

export function getDocument(db: Db, id: number) {
  const doc = db
    .prepare(
      `SELECT d.*, src.doc_number AS source_quotation_number,
              (SELECT inv.id FROM documents inv WHERE inv.source_quotation_id = d.id) AS converted_invoice_id
       FROM documents d LEFT JOIN documents src ON src.id = d.source_quotation_id WHERE d.id = ?`,
    )
    .get(id) as Row | undefined;
  if (!doc) throw notFound('Document');
  const { seller_snapshot, bill_to_snapshot, ship_to_snapshot, ...rest } = doc;
  return {
    ...rest,
    seller: JSON.parse(seller_snapshot),
    bill_to: JSON.parse(bill_to_snapshot),
    ship_to: JSON.parse(ship_to_snapshot),
    items: db.prepare('SELECT * FROM document_items WHERE document_id = ? ORDER BY line_no').all(id) as Row[],
    tax_summary: db.prepare('SELECT * FROM document_tax_summary WHERE document_id = ? ORDER BY hsn_sac, gst_rate_bp').all(id) as Row[],
  } as Row & { items: Row[]; tax_summary: Row[] };
}

export interface ListFilter {
  type?: DocType;
  status?: DocStatus;
  q?: string;
  from?: string;
  to?: string;
  clientId?: number;
  page: number;
  pageSize: number;
}

export function listDocuments(db: Db, f: ListFilter) {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.type) { where.push('d.doc_type = ?'); args.push(f.type); }
  if (f.status) { where.push('d.status = ?'); args.push(f.status); }
  if (f.clientId) { where.push('d.client_id = ?'); args.push(f.clientId); }
  if (f.from) { where.push('d.issue_date >= ?'); args.push(f.from); }
  if (f.to) { where.push('d.issue_date <= ?'); args.push(f.to); }
  if (f.q) {
    where.push(`(d.doc_number LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')`);
    const like = `%${f.q.replace(/[\\%_]/g, '\\$&')}%`;
    args.push(like, like);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const from = `FROM documents d JOIN clients c ON c.id = d.client_id ${clause}`;
  // The client join is only needed to search by client name; skip it for counting otherwise (much faster on large tables).
  const countFrom = f.q ? from : `FROM documents d ${clause}`;
  const total = (db.prepare(`SELECT COUNT(*) AS n ${countFrom}`).get(...args) as Row).n as number;
  const rows = db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_number, d.status, d.issue_date, d.due_date, d.grand_total_paise, d.client_id, c.name AS client_name
       ${from} ORDER BY d.issue_date DESC, d.id DESC LIMIT ? OFFSET ?`,
    )
    .all(...args, f.pageSize, (f.page - 1) * f.pageSize) as Row[];
  return { rows, total, page: f.page, pageSize: f.pageSize };
}
