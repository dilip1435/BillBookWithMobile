// Runtime-neutral database core. Nothing here imports Node-only modules, so the same code runs in the Node server
// (node:sqlite) and inside the Android/web app (SQLite compiled to WebAssembly).

export interface Statement {
  get(...params: any[]): any;
  all(...params: any[]): any[];
  run(...params: any[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  iterate(...params: any[]): Iterable<any>;
}

/** The minimal synchronous SQLite surface the services use. `node:sqlite`'s DatabaseSync satisfies it. */
export interface Db {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  readonly isTransaction: boolean;
}

export const SCHEMA_VERSION = 3;

// v1 -> v2: indexes added for large datasets (new databases get them from schema.sql).
export const MIGRATION_V2 = `
  CREATE UNIQUE INDEX IF NOT EXISTS uq_documents_number_nocase ON documents (doc_type, doc_number COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_documents_report ON documents (doc_type, issue_date, status, subtotal_paise, cgst_paise, sgst_paise, igst_paise, total_tax_paise, grand_total_paise, client_id);
`;

// v2 -> v3: the admin can log in with an email or mobile number and recover the password by email.
export const MIGRATION_V3 = `
  ALTER TABLE admins ADD COLUMN email TEXT;
  ALTER TABLE admins ADD COLUMN mobile TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS uq_admins_email ON admins (email COLLATE NOCASE) WHERE email IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS uq_admins_mobile ON admins (mobile) WHERE mobile IS NOT NULL;
`;

/** Brings a database up to SCHEMA_VERSION (creating it from schema.sql when new). */
export function migrate(db: Db, schemaSql: string): void {
  const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (user_version >= SCHEMA_VERSION) return;
  withTransaction(db, () => {
    if (user_version < 1) db.exec(schemaSql); // fresh database: schema.sql already contains everything up to the latest version
    else {
      if (user_version < 2) db.exec(MIGRATION_V2);
      if (user_version < 3) db.exec(MIGRATION_V3);
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });
}

/**
 * Runs fn inside BEGIN IMMEDIATE ... COMMIT; any throw triggers ROLLBACK and is re-thrown.
 * IMMEDIATE takes the write lock up front, so two concurrent writers queue on busy_timeout
 * instead of failing later with SQLITE_BUSY on a read->write lock upgrade.
 * The database is synchronous, so fn must not await.
 */
export function withTransaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}
