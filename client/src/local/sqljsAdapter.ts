import type { BindParams, Database, SqlJsStatic, SqlValue } from 'sql.js';
import { migrate, type Db, type Statement } from '../../../server/src/db/core.ts';

/** Some JS values the services legitimately pass (booleans, bigint) need mapping to what SQLite binds. */
function norm(params: any[]): SqlValue[] {
  return params.map((v) => {
    if (v === undefined) throw new TypeError('Cannot bind undefined');
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'bigint') return Number(v);
    return v as SqlValue;
  });
}

/**
 * Gives sql.js (SQLite compiled to WebAssembly) the same small synchronous surface as node:sqlite's DatabaseSync,
 * so the exact same services (documents, reports, masters) run on the phone.
 */
export class SqlJsDb implements Db {
  readonly raw: Database;
  private tx = false;

  constructor(raw: Database) {
    this.raw = raw;
    this.raw.exec('PRAGMA foreign_keys = ON');
  }

  get isTransaction(): boolean {
    return this.tx;
  }

  exec(sql: string): void {
    const head = sql.trimStart().slice(0, 8).toUpperCase();
    this.raw.exec(sql);
    if (head.startsWith('BEGIN')) this.tx = true;
    else if (head.startsWith('COMMIT') || head.startsWith('ROLLBACK') || head.startsWith('END')) this.tx = false;
  }

  prepare(sql: string): Statement {
    const raw = this.raw;
    const open = (params: any[]) => {
      const st = raw.prepare(sql);
      if (params.length) st.bind(norm(params) as BindParams);
      return st;
    };
    return {
      get: (...p) => {
        const st = open(p);
        try { return st.step() ? st.getAsObject() : undefined; } finally { st.free(); }
      },
      all: (...p) => {
        const st = open(p);
        try {
          const rows: any[] = [];
          while (st.step()) rows.push(st.getAsObject());
          return rows;
        } finally { st.free(); }
      },
      run: (...p) => {
        const st = open(p);
        try { while (st.step()) { /* run to completion (RETURNING rows are discarded) */ } } finally { st.free(); }
        return { changes: raw.getRowsModified(), lastInsertRowid: Number(raw.exec('SELECT last_insert_rowid()')[0].values[0][0]) };
      },
      iterate: function* (...p) {
        const st = open(p);
        try { while (st.step()) yield st.getAsObject(); } finally { st.free(); }
      },
    };
  }

  /** Whole database as bytes (a consistent snapshot). export() resets PRAGMAs, so foreign keys are switched back on. */
  export(): Uint8Array {
    if (this.tx) throw new Error('Cannot export inside a transaction');
    const bytes = this.raw.export();
    this.raw.exec('PRAGMA foreign_keys = ON');
    return bytes;
  }

  close(): void {
    this.raw.close();
  }
}

/** Opens (or creates) a database from saved bytes and brings it to the current schema version. */
export function openSqlJs(SQL: SqlJsStatic, bytes: Uint8Array | null | undefined, schemaSql: string): SqlJsDb {
  const db = new SqlJsDb(bytes ? new SQL.Database(bytes) : new SQL.Database());
  migrate(db, schemaSql);
  return db;
}
