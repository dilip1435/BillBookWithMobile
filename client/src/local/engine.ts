import type { SqlJsStatic } from 'sql.js';
import { z, ZodError, type ZodTypeAny } from 'zod';
import { HttpError, badRequest, notFound } from '../../../server/src/lib/errors.ts';
import { SCHEMA_VERSION, migrate } from '../../../server/src/db/core.ts';
import { clientSchema, companySchema, productSchema, documentSchema, convertSchema, statusSchema, listQuerySchema, changePasswordSchema, forgotSchema, resetSchema, profileSchema, emailStartSchema, emailVerifySchema, emailRemoveSchema, smtpSchema, smtpTestSchema } from '../../../server/src/schemas.ts';
import { convertQuotationToInvoice, createDocument, getDocument, listDocuments, peekNextDocNumber, setDocumentStatus, updateDocument } from '../../../server/src/services/documents.ts';
import { overview } from '../../../server/src/services/reports.ts';
import * as masters from '../../../server/src/services/masters.ts';
import { renderDocumentHtml, type CopyLabel } from '../../../server/src/templates/document.html.ts';
import { isValidFy } from '../../../shared/fy.ts';
import { openSqlJs, type SqlJsDb } from './sqljsAdapter.ts';
import { LocalAuth } from './auth.ts';
import { LocalAccount, type SendMail } from './account.ts';
import { LocalDrive, REAL_GOOGLE, type GoogleEndpoints } from './drive.ts';
import type { KV } from './kv.ts';

export interface EngineOptions {
  SQL: SqlJsStatic;
  kv: KV;
  schemaSql: string;
  fetch?: typeof fetch;
  sendMail?: SendMail; // delivers OTP emails; supplied by the Android shell (SMTP plugin)
  device?: string; // shown on other devices as "latest changes from …"
  packageId?: string; // Android application id; also the OAuth redirect scheme
  google?: GoogleEndpoints;
  saveDelayMs?: number;
  driveDebounceMs?: number;
  now?: () => number;
}

export interface EngineResponse { status: number; json: any }

export const COPY_LABELS: Record<string, CopyLabel> = {
  original: 'ORIGINAL FOR RECIPIENT',
  duplicate: 'DUPLICATE FOR TRANSPORTER',
  triplicate: 'TRIPLICATE FOR SUPPLIER',
};
const KEEP_LOCAL_BACKUPS = 5;
const unrefTimer = <T,>(t: T): T => { (t as any)?.unref?.(); return t; }; // don't keep a Node process alive (tests); no-op in browsers
const SQLITE_MAGIC = 'SQLite format 3\0';

function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(422, 'VALIDATION_ERROR', 'Validation failed', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}

const idOf = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw badRequest('Invalid id');
  return n;
};

function sniffImage(b: Uint8Array): 'png' | 'jpg' | null {
  if (b.length > 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v)) return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  return null;
}
const toB64 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };

function toResponse(e: unknown): EngineResponse {
  if (e instanceof HttpError) return { status: e.status, json: { error: { code: e.code, message: e.message, details: e.details } } };
  if (e instanceof ZodError) return { status: 422, json: { error: { code: 'VALIDATION_ERROR', message: 'Validation failed', details: e.issues } } };
  if (e instanceof RangeError) return { status: 400, json: { error: { code: 'BAD_REQUEST', message: e.message } } };
  const msg = e instanceof Error ? e.message : String(e);
  if (/UNIQUE constraint failed/i.test(msg)) return { status: 409, json: { error: { code: 'CONFLICT', message: 'Duplicate value' } } };
  if (/FOREIGN KEY constraint failed/i.test(msg)) return { status: 409, json: { error: { code: 'IN_USE', message: 'Record is referenced by other data' } } };
  console.error(e);
  return { status: 500, json: { error: { code: 'INTERNAL', message: 'Unexpected error' } } };
}

/**
 * The whole BillBook backend, running inside the phone app: SQLite (WebAssembly) + the same services as the PC server,
 * exposed through the same request shape the UI already uses (`request('GET', '/clients')`).
 */
export class LocalEngine {
  db: SqlJsDb;
  readonly auth: LocalAuth;
  readonly account: LocalAccount;
  readonly drive: LocalDrive;
  readonly kv: KV;
  private opts: EngineOptions;
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();

  private constructor(opts: EngineOptions, db: SqlJsDb) {
    this.opts = opts;
    this.kv = opts.kv;
    this.db = db;
    this.auth = new LocalAuth(opts.kv, opts.now);
    this.account = new LocalAccount(this.auth, opts.kv, opts.sendMail, opts.now);
    this.drive = new LocalDrive({
      SQL: opts.SQL, schemaSql: opts.schemaSql, kv: opts.kv, fetch: opts.fetch ?? fetch.bind(globalThis), device: opts.device ?? 'Android phone',
      redirectUri: `${opts.packageId ?? 'in.billbook.mobile'}:/oauth2redirect`, google: opts.google ?? REAL_GOOGLE,
      debounceMs: opts.driveDebounceMs ?? 120_000, getDb: () => this.db, markDirty: () => this.markDirty(), backupLocal: () => this.saveLocalBackup(), now: opts.now ?? Date.now,
    });
  }

  static async create(opts: EngineOptions): Promise<LocalEngine> {
    const saved = await opts.kv.get('db');
    const bytes = saved instanceof Uint8Array ? saved : undefined;
    const db = openSqlJs(opts.SQL, bytes, opts.schemaSql);
    const engine = new LocalEngine(opts, db);
    await engine.drive.init();
    if (!bytes) engine.markDirty(); // brand-new database: persist the empty schema
    return engine;
  }

  // ---------------------------------------------------------------- persistence

  markDirty() {
    this.dirty = true;
    this.timer ??= unrefTimer(setTimeout(() => { this.timer = null; void this.persist(); }, this.opts.saveDelayMs ?? 300));
  }

  private persist(): Promise<void> {
    this.saving = this.saving.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      await this.kv.put('db', this.db.export());
    }).catch((e) => { this.dirty = true; console.error('Saving the database failed', e); });
    return this.saving;
  }

  /** Write everything to disk now (call when the app goes to the background). */
  async flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await this.persist();
  }

  // ---------------------------------------------------------------- local backups / export / import

  async saveLocalBackup() {
    await this.kv.put(`backup:${new Date((this.opts.now ?? Date.now)()).toISOString()}`, this.db.export());
    for (const k of (await this.kv.keys('backup:')).sort().reverse().slice(KEEP_LOCAL_BACKUPS)) await this.kv.delete(k);
  }

  async listLocalBackups() {
    return Promise.all((await this.kv.keys('backup:')).sort().reverse().map(async (k) => ({
      file: k, created_at: k.slice('backup:'.length), size_bytes: ((await this.kv.get(k)) as Uint8Array | undefined)?.length ?? 0,
    })));
  }

  exportDatabase(): Uint8Array {
    return this.db.export();
  }

  /** Replace this device's data with a database file (e.g. one exported earlier, or a PC backup). */
  async importDatabase(bytes: Uint8Array) {
    if (new TextDecoder('latin1').decode(bytes.subarray(0, 16)) !== SQLITE_MAGIC) throw badRequest('That file is not a BillBook database');
    let incoming: SqlJsDb;
    try { incoming = openSqlJs(this.opts.SQL, bytes, this.opts.schemaSql); } catch { throw badRequest('That file is not a valid BillBook database'); }
    const v = (incoming.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (v > SCHEMA_VERSION) { incoming.close(); throw new HttpError(409, 'NEWER_APP', 'That backup was made by a newer version of BillBook. Update the app first.'); }
    await this.saveLocalBackup();
    this.db.close();
    this.db = incoming;
    this.markDirty();
    await this.flush();
  }

  // ---------------------------------------------------------------- documents as HTML (preview / PDF)

  async signatureDataUri(file: string | null | undefined): Promise<string | null> {
    if (!file) return null;
    const bytes = await this.kv.get(`file:${file}`);
    return bytes instanceof Uint8Array ? `data:${file.endsWith('.png') ? 'image/png' : 'image/jpeg'};base64,${toB64(bytes)}` : null;
  }

  async documentHtml(id: number, copy = 'original'): Promise<string> {
    const label = COPY_LABELS[copy];
    if (!label) throw badRequest('copy must be original|duplicate|triplicate');
    const doc = getDocument(this.db, id);
    return renderDocumentHtml(doc, { copyLabel: label, signatureDataUri: await this.signatureDataUri(doc.seller?.signature_file) });
  }

  // ---------------------------------------------------------------- API

  async request(method: string, url: string, body?: unknown): Promise<EngineResponse> {
    try {
      const u = new URL(url, 'http://local');
      const res = await this.dispatch(method.toUpperCase(), u.pathname, u.searchParams, body);
      const status = res.status ?? 200;
      if (method.toUpperCase() !== 'GET' && status < 400 && !u.pathname.startsWith('/auth') && !u.pathname.startsWith('/account') && !u.pathname.startsWith('/drive')) {
        this.markDirty();
        this.drive.scheduleChange();
      }
      return { status, json: res.json };
    } catch (e) {
      return toResponse(e);
    }
  }

  private async dispatch(method: string, path: string, q: URLSearchParams, body: unknown): Promise<{ status?: number; json?: any }> {
    let m: RegExpExecArray | null;
    const is = (meth: string, re: RegExp) => method === meth && (m = re.exec(path)) !== null;
    const b = (body ?? {}) as Record<string, any>;
    const user = () => ({ user: { id: 1, username: this.auth.username, mustChangePassword: false } });

    // ---- sign-in (the only routes that work while locked)
    if (is('GET', /^\/auth\/status$/)) return { json: { needs_setup: await this.auth.needsSetup() } };
    if (is('POST', /^\/auth\/setup$/)) { await this.auth.setup(String(b.password ?? '')); return { json: user() }; }
    if (is('POST', /^\/auth\/login$/)) { await this.auth.login(String(b.username ?? ''), String(b.password ?? '')); return { json: user() }; }
    if (is('POST', /^\/auth\/logout$/)) { void this.drive.flush(); await this.flush(); this.auth.logout(); return { status: 204 }; }
    if (is('GET', /^\/auth\/me$/)) {
      if (!this.auth.loggedIn) throw new HttpError(401, 'UNAUTHENTICATED', 'Login required');
      return { json: user() };
    }
    // forgotten password: no login needed, authorised by the emailed code
    if (is('POST', /^\/auth\/forgot$/)) return { json: await this.account.forgot(parse(forgotSchema, b).identifier) };
    if (is('POST', /^\/auth\/reset$/)) {
      const r = parse(resetSchema.extend({ new_password: z.string().min(6, 'Use at least 6 characters').max(200) }), b);
      return { json: await this.account.reset(r.identifier, r.code, r.new_password) };
    }
    if (!this.auth.loggedIn) throw new HttpError(401, 'UNAUTHENTICATED', 'Login required');

    // ---- account settings
    if (is('GET', /^\/account$/)) return { json: await this.account.profile() };
    if (is('PUT', /^\/account$/)) { const p = parse(profileSchema, b); return { json: await this.account.updateProfile(p) }; }
    if (is('POST', /^\/account\/email\/send-code$/)) { const e = parse(emailStartSchema, b); return { json: await this.account.startEmailChange(e.email, e.current_password) }; }
    if (is('POST', /^\/account\/email\/verify$/)) return { json: await this.account.confirmEmailChange(parse(emailVerifySchema, b).code) };
    if (is('POST', /^\/account\/email\/remove$/)) return { json: await this.account.removeEmail(parse(emailRemoveSchema, b).current_password) };
    if (is('PUT', /^\/account\/smtp$/)) return { json: { smtp: await this.account.saveSmtp(parse(smtpSchema, b)) } };
    if (is('POST', /^\/account\/smtp\/test$/)) return { json: await this.account.sendTest(parse(smtpTestSchema, b).to) };
    if (is('POST', /^\/auth\/change-password$/)) {
      const p = parse(changePasswordSchema.extend({ new_password: z.string().min(6, 'Use at least 6 characters').max(200) }), b);
      await this.auth.change(p.current_password, p.new_password);
      return { json: user() };
    }

    // ---- master data
    if (is('GET', /^\/meta$/)) return { json: masters.meta() };
    if (is('GET', /^\/company$/)) return { json: { company: masters.getCompany(this.db) } };
    if (is('PUT', /^\/company$/)) return { json: { company: masters.saveCompany(this.db, parse(companySchema, b)) } };

    if (is('POST', /^\/company\/signature$/)) {
      const file = body instanceof FormData ? body.get('signature') : null;
      if (!(file instanceof Blob)) throw badRequest('Attach an image in the "signature" field');
      if (file.size > 1024 * 1024) throw badRequest('Signature image must be under 1 MB');
      const bytes = new Uint8Array(await file.arrayBuffer());
      const ext = sniffImage(bytes);
      if (!ext) throw badRequest('Signature must be a PNG or JPEG image');
      if (!masters.getCompany(this.db)) throw badRequest('Save the company profile first');
      const name = `signature-${toB64(crypto.getRandomValues(new Uint8Array(8))).replace(/[^a-z0-9]/gi, '').toLowerCase().padEnd(10, '0')}.${ext}`;
      await this.kv.put(`file:${name}`, bytes);
      const { previous } = masters.setSignatureFile(this.db, name);
      if (previous) await this.kv.delete(`file:${previous}`);
      return { json: { signature_file: name } };
    }
    if (is('GET', /^\/company\/signature$/)) {
      const uri = await this.signatureDataUri(masters.getSignatureFile(this.db));
      if (!uri) throw notFound('Signature');
      return { json: { data_uri: uri } };
    }
    if (is('DELETE', /^\/company\/signature$/)) {
      const { previous } = masters.setSignatureFile(this.db, null);
      if (previous) await this.kv.delete(`file:${previous}`);
      return { status: 204 };
    }

    if (is('GET', /^\/clients$/)) return { json: { clients: masters.listClients(this.db, q.get('q') ?? '', q.get('include_inactive') === 'true') } };
    if (is('GET', /^\/clients\/(\d+)$/)) return { json: { client: masters.getClient(this.db, idOf(m![1])) } };
    if (is('POST', /^\/clients$/)) return { status: 201, json: { client: masters.createClient(this.db, parse(clientSchema, b)) } };
    if (is('PUT', /^\/clients\/(\d+)$/)) return { json: { client: masters.updateClient(this.db, idOf(m![1]), parse(clientSchema, b)) } };
    if (is('DELETE', /^\/clients\/(\d+)$/)) { masters.deleteClient(this.db, idOf(m![1])); return { status: 204 }; }

    if (is('GET', /^\/products$/)) return { json: { products: masters.listProducts(this.db, q.get('q') ?? '', q.get('include_inactive') === 'true') } };
    if (is('POST', /^\/products$/)) return { status: 201, json: { product: masters.createProduct(this.db, parse(productSchema, b)) } };
    if (is('PUT', /^\/products\/(\d+)$/)) return { json: { product: masters.updateProduct(this.db, idOf(m![1]), parse(productSchema, b)) } };
    if (is('DELETE', /^\/products\/(\d+)$/)) { masters.deleteProduct(this.db, idOf(m![1])); return { status: 204 }; }

    // ---- documents
    if (is('GET', /^\/documents\/next-number$/)) {
      const type = q.get('type');
      if (type !== 'QUOTATION' && type !== 'TAX_INVOICE') throw new HttpError(422, 'VALIDATION_ERROR', 'Validation failed', [{ path: 'type', message: 'Required' }]);
      return { json: { doc_number: peekNextDocNumber(this.db, type) } };
    }
    if (is('GET', /^\/documents$/)) {
      const f = parse(listQuerySchema, Object.fromEntries(q));
      return { json: listDocuments(this.db, { type: f.type, status: f.status, q: f.q, from: f.from, to: f.to, clientId: f.client_id, page: f.page, pageSize: f.page_size }) };
    }
    if (is('POST', /^\/documents$/)) return { status: 201, json: { document: createDocument(this.db, parse(documentSchema, b)) } };
    if (is('GET', /^\/documents\/(\d+)$/)) return { json: { document: getDocument(this.db, idOf(m![1])) } };
    if (is('PUT', /^\/documents\/(\d+)$/)) return { json: { document: updateDocument(this.db, idOf(m![1]), parse(documentSchema, b)) } };
    if (is('PATCH', /^\/documents\/(\d+)\/status$/)) return { json: { document: setDocumentStatus(this.db, idOf(m![1]), parse(statusSchema, b).status) } };
    if (is('POST', /^\/documents\/(\d+)\/convert$/)) {
      const invoice = convertQuotationToInvoice(this.db, idOf(m![1]), parse(convertSchema, b));
      return { status: 201, json: { document: invoice, quotation: getDocument(this.db, invoice.source_quotation_id) } };
    }
    if (is('GET', /^\/documents\/(\d+)\/preview$/)) return { json: { html: await this.documentHtml(idOf(m![1]), q.get('copy') ?? 'original') } };

    // ---- reports
    if (is('GET', /^\/reports\/overview$/)) {
      const fy = q.get('fy') ?? undefined;
      if (fy !== undefined && !isValidFy(fy)) throw badRequest('fy must look like 2025-26');
      return { json: overview(this.db, fy) };
    }

    // ---- local backups
    if (is('GET', /^\/backups$/)) return { json: { backups: await this.listLocalBackups() } };
    if (is('POST', /^\/backups$/)) { await this.saveLocalBackup(); return { status: 201, json: { backups: await this.listLocalBackups() } }; }
    if (is('POST', /^\/backups\/restore$/)) {
      const bytes = await this.kv.get(String(b.file ?? ''));
      if (!String(b.file).startsWith('backup:') || !(bytes instanceof Uint8Array)) throw notFound('Backup');
      await this.importDatabase(bytes);
      return { json: { ok: true } };
    }

    // ---- Google Drive (phone flavour)
    if (is('GET', /^\/drive\/status$/)) return { json: this.drive.status() };
    if (is('PUT', /^\/drive\/credentials$/)) {
      const id = String(b.client_id ?? '').trim();
      if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)) throw new HttpError(422, 'VALIDATION_ERROR', 'Validation failed', [{ path: 'client_id', message: 'Client ID should end with .apps.googleusercontent.com' }]);
      await this.drive.saveCredentials(id);
      return { json: this.drive.status() };
    }
    if (is('PUT', /^\/drive\/settings$/)) { await this.drive.setSettings(b); return { json: this.drive.status() }; }
    if (is('POST', /^\/drive\/connect$/)) return { json: { auth_url: await this.drive.beginConnect() } };
    if (is('POST', /^\/drive\/sync$/)) { const r = await this.drive.syncNow(); return { status: 201, json: { ...r, status: this.drive.status() } }; }
    if (is('POST', /^\/drive\/sync-cycle$/)) {
      const reason = b.reason === 'login' ? 'login' : 'manual';
      return { json: { result: await this.drive.cycle(reason), status: this.drive.status() } };
    }
    if (is('POST', /^\/drive\/resolve$/)) {
      if (b.choice !== 'local' && b.choice !== 'drive') throw new HttpError(422, 'VALIDATION_ERROR', 'Validation failed', [{ path: 'choice', message: 'Invalid enum value' }]);
      return { json: { result: await this.drive.resolve(b.choice), status: this.drive.status() } };
    }
    if (is('GET', /^\/drive\/files$/)) return { json: { files: await this.drive.listRemote(20) } };
    if (is('POST', /^\/drive\/disconnect$/)) { await this.drive.disconnect(); return { json: this.drive.status() }; }

    throw notFound('Endpoint');
  }
}
