import type { z } from 'zod';
import type { Db } from '../db/core.ts';
import { GST_STATES } from '../../../shared/gstin.ts';
import { conflict, notFound } from '../lib/errors.ts';
import type { clientSchema, companySchema, productSchema } from '../schemas.ts';

type Row = Record<string, any>;
export type CompanyInput = z.output<typeof companySchema>;
export type ClientInput = z.output<typeof clientSchema>;
export type ProductInput = z.output<typeof productSchema>;

const bool = (v: unknown) => (v ? 1 : 0);
const like = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;
const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

export const meta = () => ({
  states: Object.entries(GST_STATES).map(([code, name]) => ({ code, name })),
  gst_rates_bp: [0, 25, 300, 500, 1200, 1800, 2800, 4000],
  units: ['PCS', 'NOS', 'LTRS', 'KG', 'GMS', 'MTR', 'BOX', 'SET', 'HRS', 'DAYS', 'SQFT'],
});

// ---- Company profile (singleton row) ----
export const getCompany = (db: Db): Row | null => (db.prepare('SELECT * FROM company_profile WHERE id = 1').get() as Row | undefined) ?? null;

export function saveCompany(db: Db, c: CompanyInput): Row {
  db.prepare(
    `INSERT INTO company_profile (id, business_name, address, state_code, gstin, pan, mobile, email, bank_account_name, bank_name, bank_account_no, bank_ifsc, default_terms)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET business_name = excluded.business_name, address = excluded.address, state_code = excluded.state_code,
       gstin = excluded.gstin, pan = excluded.pan, mobile = excluded.mobile, email = excluded.email,
       bank_account_name = excluded.bank_account_name, bank_name = excluded.bank_name, bank_account_no = excluded.bank_account_no,
       bank_ifsc = excluded.bank_ifsc, default_terms = excluded.default_terms, updated_at = ${NOW}`,
  ).run(c.business_name, c.address, c.state_code, c.gstin, c.pan, c.mobile, c.email, c.bank_account_name, c.bank_name, c.bank_account_no, c.bank_ifsc, c.default_terms);
  return getCompany(db)!;
}

export const getSignatureFile = (db: Db): string | null => (db.prepare('SELECT signature_file FROM company_profile WHERE id = 1').get() as Row | undefined)?.signature_file ?? null;

/** Points the profile at a new signature file name; returns the previous one so the caller can delete it. Requires a saved profile. */
export function setSignatureFile(db: Db, file: string | null): { previous: string | null; exists: boolean } {
  const cur = db.prepare('SELECT signature_file FROM company_profile WHERE id = 1').get() as Row | undefined;
  if (!cur) return { previous: null, exists: false };
  db.prepare(`UPDATE company_profile SET signature_file = ?, updated_at = ${NOW} WHERE id = 1`).run(file);
  return { previous: cur.signature_file ?? null, exists: true };
}

// ---- Clients ----
export function listClients(db: Db, q = '', includeInactive = false): Row[] {
  return db
    .prepare(`SELECT * FROM clients WHERE (? OR is_active = 1) AND (? = '' OR name LIKE ? ESCAPE '\\' OR gstin LIKE ? ESCAPE '\\') ORDER BY name COLLATE NOCASE LIMIT 500`)
    .all(includeInactive ? 1 : 0, q, like(q), like(q)) as Row[];
}

export function getClient(db: Db, id: number): Row {
  const row = db.prepare('SELECT * FROM clients WHERE id = ?').get(id) as Row | undefined;
  if (!row) throw notFound('Client');
  return row;
}

const clientCols = (c: ClientInput) => [
  c.name, c.billing_address, bool(c.shipping_same_as_billing), c.shipping_same_as_billing ? c.billing_address : c.shipping_address,
  c.gstin, c.pan, c.mobile, c.state_code, bool(c.is_active),
];

export function createClient(db: Db, c: ClientInput): Row {
  const info = db
    .prepare(`INSERT INTO clients (name, billing_address, shipping_same_as_billing, shipping_address, gstin, pan, mobile, state_code, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(...clientCols(c));
  return getClient(db, Number(info.lastInsertRowid));
}

export function updateClient(db: Db, id: number, c: ClientInput): Row {
  const info = db
    .prepare(`UPDATE clients SET name = ?, billing_address = ?, shipping_same_as_billing = ?, shipping_address = ?, gstin = ?, pan = ?, mobile = ?, state_code = ?, is_active = ?, updated_at = ${NOW} WHERE id = ?`)
    .run(...clientCols(c), id);
  if (!info.changes) throw notFound('Client');
  return getClient(db, id);
}

export function deleteClient(db: Db, id: number): void {
  if (db.prepare('SELECT 1 FROM documents WHERE client_id = ? LIMIT 1').get(id)) throw conflict('Client has documents; deactivate it instead (PUT is_active=false)');
  if (!db.prepare('DELETE FROM clients WHERE id = ?').run(id).changes) throw notFound('Client');
}

// ---- Products ----
export function listProducts(db: Db, q = '', includeInactive = false): Row[] {
  return db
    .prepare(`SELECT * FROM products WHERE (? OR is_active = 1) AND (? = '' OR name LIKE ? ESCAPE '\\' OR hsn_sac LIKE ? ESCAPE '\\') ORDER BY name COLLATE NOCASE LIMIT 500`)
    .all(includeInactive ? 1 : 0, q, like(q), like(q)) as Row[];
}

const getProduct = (db: Db, id: number): Row => db.prepare('SELECT * FROM products WHERE id = ?').get(id) as Row;

export function createProduct(db: Db, p: ProductInput): Row {
  const info = db
    .prepare(`INSERT INTO products (name, description, hsn_sac, unit, default_rate_paise, gst_rate_bp, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(p.name, p.description, p.hsn_sac, p.unit, p.default_rate_paise, p.gst_rate_bp, bool(p.is_active));
  return getProduct(db, Number(info.lastInsertRowid));
}

export function updateProduct(db: Db, id: number, p: ProductInput): Row {
  const info = db
    .prepare(`UPDATE products SET name = ?, description = ?, hsn_sac = ?, unit = ?, default_rate_paise = ?, gst_rate_bp = ?, is_active = ?, updated_at = ${NOW} WHERE id = ?`)
    .run(p.name, p.description, p.hsn_sac, p.unit, p.default_rate_paise, p.gst_rate_bp, bool(p.is_active), id);
  if (!info.changes) throw notFound('Product');
  return getProduct(db, id);
}

/** Past documents keep their own copy of item text/rates, so deleting a product is safe (FK is SET NULL). */
export function deleteProduct(db: Db, id: number): void {
  if (!db.prepare('DELETE FROM products WHERE id = ?').run(id).changes) throw notFound('Product');
}
