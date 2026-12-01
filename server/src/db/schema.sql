-- Applied by src/db/migrate.ts inside one transaction; PRAGMA user_version tracks the level.
-- All money columns are INTEGER paise. Quantities are INTEGER thousandths (qty_milli).
-- GST rates are INTEGER basis points (1800 = 18%).

CREATE TABLE admins (
  id                   INTEGER PRIMARY KEY,
  username             TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash        TEXT    NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1)),
  token_version        INTEGER NOT NULL DEFAULT 0,  -- bump to revoke every issued JWT
  email                TEXT,                        -- verified recovery address (OTP is emailed here); also usable to log in
  mobile               TEXT,                        -- 10-digit Indian mobile; usable to log in
  created_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_login_at        TEXT
) STRICT;
CREATE UNIQUE INDEX uq_admins_email ON admins (email COLLATE NOCASE) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX uq_admins_mobile ON admins (mobile) WHERE mobile IS NOT NULL;

-- Singleton seller row (id is pinned to 1).
CREATE TABLE company_profile (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  business_name     TEXT NOT NULL,
  address           TEXT NOT NULL DEFAULT '',
  state_code        TEXT NOT NULL CHECK (length(state_code) = 2),
  gstin             TEXT NOT NULL DEFAULT '',
  pan               TEXT NOT NULL DEFAULT '',
  mobile            TEXT NOT NULL DEFAULT '',
  email             TEXT NOT NULL DEFAULT '',
  bank_account_name TEXT NOT NULL DEFAULT '',
  bank_name         TEXT NOT NULL DEFAULT '',
  bank_account_no   TEXT NOT NULL DEFAULT '',
  bank_ifsc         TEXT NOT NULL DEFAULT '',
  default_terms     TEXT NOT NULL DEFAULT '',
  signature_file    TEXT,                        -- file name inside ./uploads
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE clients (
  id                          INTEGER PRIMARY KEY,
  name                        TEXT    NOT NULL,
  billing_address             TEXT    NOT NULL DEFAULT '',
  shipping_same_as_billing    INTEGER NOT NULL DEFAULT 1 CHECK (shipping_same_as_billing IN (0, 1)),
  shipping_address            TEXT    NOT NULL DEFAULT '',
  gstin                       TEXT    NOT NULL DEFAULT '',
  pan                         TEXT    NOT NULL DEFAULT '',
  mobile                      TEXT    NOT NULL DEFAULT '',
  state_code                  TEXT    NOT NULL CHECK (length(state_code) = 2),  -- place of supply
  is_active                   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at                  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at                  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX idx_clients_name ON clients (name COLLATE NOCASE);

CREATE TABLE products (
  id                 INTEGER PRIMARY KEY,
  name               TEXT    NOT NULL,
  description        TEXT    NOT NULL DEFAULT '',
  hsn_sac            TEXT    NOT NULL DEFAULT '',
  unit               TEXT    NOT NULL DEFAULT 'PCS',
  default_rate_paise INTEGER NOT NULL DEFAULT 0 CHECK (default_rate_paise >= 0),
  gst_rate_bp        INTEGER NOT NULL DEFAULT 1800 CHECK (gst_rate_bp BETWEEN 0 AND 10000),
  is_active          INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
CREATE INDEX idx_products_name ON products (name COLLATE NOCASE);

-- One counter row per document type; incremented in the same transaction as the document insert,
-- so a rollback also rolls back the number => gap-free numbering.
CREATE TABLE sequences (
  doc_type    TEXT    PRIMARY KEY CHECK (doc_type IN ('QUOTATION', 'TAX_INVOICE')),
  prefix      TEXT    NOT NULL,
  next_number INTEGER NOT NULL DEFAULT 1 CHECK (next_number >= 1),
  padding     INTEGER NOT NULL DEFAULT 3 CHECK (padding BETWEEN 1 AND 10)
) STRICT;
INSERT INTO sequences (doc_type, prefix) VALUES ('QUOTATION', 'QTN-'), ('TAX_INVOICE', 'INV-');

CREATE TABLE documents (
  id                        INTEGER PRIMARY KEY,
  doc_type                  TEXT    NOT NULL CHECK (doc_type IN ('QUOTATION', 'TAX_INVOICE')),
  doc_number                TEXT    NOT NULL,
  status                    TEXT    NOT NULL CHECK (status IN ('OPEN', 'ACCEPTED', 'REJECTED', 'CONVERTED', 'ISSUED', 'PAID', 'CANCELLED')),
  client_id                 INTEGER NOT NULL REFERENCES clients (id) ON DELETE RESTRICT,
  issue_date                TEXT    NOT NULL,          -- YYYY-MM-DD
  due_date                  TEXT,                      -- invoice: payment due / quotation: valid until
  place_of_supply_state_code TEXT   NOT NULL CHECK (length(place_of_supply_state_code) = 2),
  is_inter_state            INTEGER NOT NULL CHECK (is_inter_state IN (0, 1)),
  -- Immutable snapshots: later edits to masters must not change an issued document.
  seller_snapshot           TEXT    NOT NULL CHECK (json_valid(seller_snapshot)),
  bill_to_snapshot          TEXT    NOT NULL CHECK (json_valid(bill_to_snapshot)),
  ship_to_snapshot          TEXT    NOT NULL CHECK (json_valid(ship_to_snapshot)),
  subtotal_paise            INTEGER NOT NULL,
  cgst_paise                INTEGER NOT NULL DEFAULT 0,
  sgst_paise                INTEGER NOT NULL DEFAULT 0,
  igst_paise                INTEGER NOT NULL DEFAULT 0,
  total_tax_paise           INTEGER NOT NULL,
  round_off_paise           INTEGER NOT NULL DEFAULT 0,
  grand_total_paise         INTEGER NOT NULL,
  amount_in_words           TEXT    NOT NULL,
  notes                     TEXT    NOT NULL DEFAULT '',
  terms                     TEXT    NOT NULL DEFAULT '',
  source_quotation_id       INTEGER REFERENCES documents (id) ON DELETE RESTRICT,
  created_at                TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at                TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (doc_type, doc_number),
  CHECK (doc_type = 'QUOTATION' AND status IN ('OPEN', 'ACCEPTED', 'REJECTED', 'CONVERTED')
      OR doc_type = 'TAX_INVOICE' AND status IN ('ISSUED', 'PAID', 'CANCELLED')),
  CHECK (source_quotation_id IS NULL OR doc_type = 'TAX_INVOICE')
) STRICT;
CREATE INDEX idx_documents_list   ON documents (doc_type, issue_date DESC, id DESC);
CREATE INDEX idx_documents_client ON documents (client_id);
CREATE INDEX idx_documents_status ON documents (doc_type, status);
-- A quotation can be converted at most once.
CREATE UNIQUE INDEX uq_documents_source_quotation ON documents (source_quotation_id) WHERE source_quotation_id IS NOT NULL;
-- Case-insensitive uniqueness of numbers (matches the app rule) and an index the duplicate check can use.
CREATE UNIQUE INDEX uq_documents_number_nocase ON documents (doc_type, doc_number COLLATE NOCASE);
-- Covering index for dashboard/report aggregates: they never have to touch the table rows.
CREATE INDEX idx_documents_report ON documents (doc_type, issue_date, status, subtotal_paise, cgst_paise, sgst_paise, igst_paise, total_tax_paise, grand_total_paise, client_id);

CREATE TABLE document_items (
  id          INTEGER PRIMARY KEY,
  document_id INTEGER NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  line_no     INTEGER NOT NULL,
  product_id  INTEGER REFERENCES products (id) ON DELETE SET NULL,
  description TEXT    NOT NULL,
  hsn_sac     TEXT    NOT NULL DEFAULT '',
  unit        TEXT    NOT NULL DEFAULT 'PCS',
  qty_milli   INTEGER NOT NULL CHECK (qty_milli > 0),
  rate_paise  INTEGER NOT NULL CHECK (rate_paise >= 0),
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  gst_rate_bp INTEGER NOT NULL CHECK (gst_rate_bp BETWEEN 0 AND 10000),
  UNIQUE (document_id, line_no)
) STRICT;

CREATE TABLE document_tax_summary (
  id              INTEGER PRIMARY KEY,
  document_id     INTEGER NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  hsn_sac         TEXT    NOT NULL,
  gst_rate_bp     INTEGER NOT NULL,
  taxable_paise   INTEGER NOT NULL,
  cgst_paise      INTEGER NOT NULL DEFAULT 0,
  sgst_paise      INTEGER NOT NULL DEFAULT 0,
  igst_paise      INTEGER NOT NULL DEFAULT 0,
  total_tax_paise INTEGER NOT NULL,
  UNIQUE (document_id, hsn_sac, gst_rate_bp)
) STRICT;
