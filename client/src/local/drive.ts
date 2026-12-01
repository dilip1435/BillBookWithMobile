import type { SqlJsStatic } from 'sql.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { SCHEMA_VERSION } from '../../../server/src/db/core.ts';
import { HttpError, badRequest, conflict } from '../../../server/src/lib/errors.ts';
import {
  DRIVE_FOLDER_NAME as FOLDER_NAME, DRIVE_LATEST_NAME as LATEST, DRIVE_SIGNATURE_PREFIX as SIGNATURE_PREFIX, NOT_SYNCED_TABLES as NOT_SYNCED,
  decide, type CycleReason,
} from '../../../shared/driveProtocol.ts';
import { openSqlJs, type SqlJsDb } from './sqljsAdapter.ts';
import { getJson, putJson, type KV } from './kv.ts';

// Phone-side counterpart of server/src/services/drive.ts. Same protocol (shared/driveProtocol.ts), same Drive layout
// (BillBook Backups/billbook-latest.db.gz tagged with a random `rev`), implemented with web APIs only (fetch,
// CompressionStream, Web Crypto) because it runs inside the Android WebView.

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const STATE_TTL_MS = 10 * 60_000;

export interface GoogleEndpoints { authUrl: string; tokenUrl: string; revokeUrl: string; apiBase: string; uploadBase: string }
export const REAL_GOOGLE: GoogleEndpoints = {
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  apiBase: 'https://www.googleapis.com/drive/v3',
  uploadBase: 'https://www.googleapis.com/upload/drive/v3',
};

export interface CycleResult {
  action: 'disabled' | 'none' | 'pulled' | 'pushed' | 'conflict' | 'remote_newer' | 'busy' | 'error';
  message?: string;
  remote?: { device?: string; at?: string };
}

interface Stored {
  client_id?: string;
  client_secret?: string; // not needed for Android OAuth clients; supported for completeness
  refresh_token?: string;
  folder_id?: string;
  account?: string;
  auto_sync?: boolean;
  keep_remote?: number;
  last_sync_at?: string;
  last_sync_file?: string;
  last_error?: string | null;
  live_sync?: boolean;
  base_rev?: string;
  base_fp?: string;
  last_cycle_at?: string;
  last_cycle_result?: string;
  conflict?: { remote_device?: string; remote_at?: string } | null;
  remote_device?: string;
  remote_at?: string;
}

export interface DriveCtx {
  SQL: SqlJsStatic;
  schemaSql: string;
  kv: KV;
  fetch: typeof fetch;
  device: string;
  redirectUri: string; // e.g. "in.billbook.mobile:/oauth2redirect"
  google: GoogleEndpoints;
  debounceMs: number;
  getDb(): SqlJsDb;
  markDirty(): void;
  backupLocal(): Promise<void>;
  now(): number;
}

interface Head { id: string; rev?: string; device?: string; at?: string; schema: number }
type Row = Record<string, any>;

const quote = (id: string) => `"${id.replaceAll('"', '""')}"`;
/** Timers must not keep a Node process (tests) alive; browsers return a number, which has no unref. */
const unref = <T,>(t: T): T => { (t as any)?.unref?.(); return t; };
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const randomB64url = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)));

async function streamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('gzip');
  const w = cs.writable.getWriter();
  void w.write(bytes as BufferSource);
  void w.close();
  return streamBytes(cs.readable);
}
async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('gzip');
  const w = ds.writable.getWriter();
  void w.write(bytes as BufferSource);
  void w.close();
  return streamBytes(ds.readable);
}

export class LocalDrive {
  private ctx: DriveCtx;
  private s: Stored = {};
  private token: { value: string; expires: number } | null = null;
  private busy = false;
  private debounce: ReturnType<typeof setTimeout> | null = null;

  constructor(ctx: DriveCtx) { this.ctx = ctx; }

  async init() { this.s = (await getJson<Stored>(this.ctx.kv, 'drive')) ?? {}; }
  private async write(patch: Partial<Stored>) {
    this.s = { ...this.s, ...patch };
    await putJson(this.ctx.kv, 'drive', this.s);
  }

  private get g() { return this.ctx.google; }

  status() {
    const s = this.s;
    return {
      configured: !!s.client_id,
      client_id: s.client_id ?? '',
      has_secret: !!s.client_secret,
      needs_secret: false, // Android OAuth clients are public clients: no secret
      platform: 'android' as const,
      redirect_uri: this.ctx.redirectUri,
      connected: !!s.refresh_token,
      account: s.account ?? null,
      auto_sync: !!s.auto_sync,
      keep_remote: s.keep_remote ?? 30,
      last_sync_at: s.last_sync_at ?? null,
      last_sync_file: s.last_sync_file ?? null,
      last_error: s.last_error ?? null,
      syncing: this.busy,
      folder_name: FOLDER_NAME,
      live_sync: !!s.live_sync,
      last_cycle_at: s.last_cycle_at ?? null,
      last_cycle_result: s.last_cycle_result ?? null,
      conflict: s.conflict ?? null,
      remote_device: s.remote_device ?? null,
      remote_at: s.remote_at ?? null,
      this_device: this.ctx.device,
    };
  }

  // ---------------------------------------------------------------- Google plumbing

  private async googleError(res: Response, what: string): Promise<HttpError> {
    const body = (await res.json().catch(() => null)) as any;
    return new HttpError(502, 'DRIVE_ERROR', `${what}: ${body?.error?.message ?? body?.error_description ?? body?.error ?? res.statusText}`);
  }

  private async tokenRequest(params: Record<string, string>) {
    const res = await this.ctx.fetch(this.g.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as any;
      if (body?.error === 'invalid_grant') {
        this.token = null;
        await this.write({ refresh_token: undefined, last_error: 'Google access was revoked or expired. Please reconnect.' });
        throw new HttpError(401, 'DRIVE_RECONNECT', 'Google access was revoked or expired. Please reconnect Google Drive.');
      }
      throw new HttpError(502, 'DRIVE_ERROR', `Google sign-in failed: ${body?.error_description ?? body?.error ?? res.statusText}`);
    }
    return (await res.json()) as { access_token: string; expires_in: number; refresh_token?: string };
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expires > this.ctx.now() + 60_000) return this.token.value;
    const s = this.s;
    if (!s.refresh_token || !s.client_id) throw new HttpError(409, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected');
    const t = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: s.refresh_token, client_id: s.client_id, ...(s.client_secret && { client_secret: s.client_secret }) });
    this.token = { value: t.access_token, expires: this.ctx.now() + t.expires_in * 1000 };
    return this.token.value;
  }

  private async gfetch(url: string, init: RequestInit = {}, what = 'Google Drive request'): Promise<Response> {
    const res = await this.ctx.fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${await this.accessToken()}` } });
    if (!res.ok) throw await this.googleError(res, what);
    return res;
  }

  private async ensureFolder(): Promise<string> {
    if (this.s.folder_id) {
      const r = await this.ctx.fetch(`${this.g.apiBase}/files/${this.s.folder_id}?fields=id,trashed`, { headers: { Authorization: `Bearer ${await this.accessToken()}` } });
      if (r.ok && !((await r.json()) as any).trashed) return this.s.folder_id;
    }
    const q = encodeURIComponent(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const found = (await (await this.gfetch(`${this.g.apiBase}/files?q=${q}&fields=files(id)&pageSize=1`, {}, 'Finding backup folder')).json()) as any;
    let id: string | undefined = found.files?.[0]?.id;
    if (!id) {
      const created = await this.gfetch(`${this.g.apiBase}/files?fields=id`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
      }, 'Creating backup folder');
      id = ((await created.json()) as any).id as string;
    }
    await this.write({ folder_id: id });
    return id;
  }

  async listRemote(limit = 100) {
    const folder = await this.ensureFolder();
    const q = encodeURIComponent(`'${folder}' in parents and trashed=false and name contains 'billing-'`);
    const res = await this.gfetch(`${this.g.apiBase}/files?q=${q}&orderBy=createdTime desc&pageSize=${limit}&fields=files(id,name,size,createdTime)`, {}, 'Listing Drive backups');
    return (((await res.json()) as any).files ?? []).map((f: any) => ({ id: f.id, name: f.name, size_bytes: Number(f.size ?? 0), created_at: f.createdTime }));
  }

  /** Resumable upload: POST creates a file, PATCH replaces the content (and merges metadata) of an existing one. */
  private async resumable(method: 'POST' | 'PATCH', filesPath: string, meta: object, bytes: Uint8Array, contentType: string): Promise<any> {
    const init = await this.gfetch(`${this.g.uploadBase}${filesPath}?uploadType=resumable&fields=id,name,size,createdTime,modifiedTime,appProperties`, {
      method,
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': contentType, 'X-Upload-Content-Length': String(bytes.length) },
      body: JSON.stringify(meta),
    }, 'Starting upload');
    const session = init.headers.get('location');
    if (!session) throw new HttpError(502, 'DRIVE_ERROR', 'Google did not return an upload session');
    const put = await this.ctx.fetch(session, { method: 'PUT', headers: { 'Content-Type': contentType }, body: new Blob([bytes as BlobPart]) });
    if (!put.ok) throw await this.googleError(put, 'Uploading');
    return put.json();
  }

  private async download(fileId: string): Promise<Uint8Array> {
    const res = await this.gfetch(`${this.g.apiBase}/files/${fileId}?alt=media`, {}, 'Downloading from Drive');
    return new Uint8Array(await res.arrayBuffer());
  }

  // ---------------------------------------------------------------- connecting (OAuth with PKCE, no client secret)

  async saveCredentials(clientId: string, clientSecret?: string) {
    const changed = this.s.client_id !== clientId || (clientSecret !== undefined && this.s.client_secret !== clientSecret);
    if (!changed) return;
    this.token = null;
    await this.write({ client_id: clientId, client_secret: clientSecret, refresh_token: undefined, folder_id: undefined, account: undefined, last_error: null, base_rev: undefined, base_fp: undefined, conflict: null, live_sync: false });
  }

  async setSettings(p: { auto_sync?: boolean; keep_remote?: number; live_sync?: boolean }) {
    await this.write({
      ...(p.auto_sync !== undefined && { auto_sync: p.auto_sync }),
      ...(p.keep_remote !== undefined && { keep_remote: p.keep_remote }),
      ...(p.live_sync !== undefined && { live_sync: p.live_sync }),
    });
  }

  /** Step 1: URL for the Google consent screen (opened in a Chrome Custom Tab). The verifier is kept on disk, because
   *  Android may recreate the app while the browser tab is open. */
  async beginConnect(): Promise<string> {
    if (!this.s.client_id) throw badRequest('Save your Google OAuth client ID first');
    const state = randomB64url(24);
    const verifier = randomB64url(48);
    await putJson(this.ctx.kv, 'drive-pending', { state, verifier, expires: this.ctx.now() + STATE_TTL_MS });
    const u = new URL(this.g.authUrl);
    u.search = new URLSearchParams({
      client_id: this.s.client_id, redirect_uri: this.ctx.redirectUri, response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent',
      state, code_challenge: b64url(sha256(new TextEncoder().encode(verifier))), code_challenge_method: 'S256',
    }).toString();
    return u.toString();
  }

  /** Step 2: Android hands the redirect URL (custom scheme) back to the app. */
  async completeFromRedirect(redirectUrl: string): Promise<void> {
    const pending = await getJson<{ state: string; verifier: string; expires: number }>(this.ctx.kv, 'drive-pending');
    await this.ctx.kv.delete('drive-pending');
    const q = new URL(redirectUrl).searchParams;
    if (!pending || pending.expires < this.ctx.now() || pending.state !== q.get('state')) throw badRequest('This sign-in link has expired. Start again from BillBook.');
    const code = q.get('code');
    if (q.get('error') || !code) throw badRequest(q.get('error') === 'access_denied' ? 'Access was denied in Google.' : `Google returned: ${q.get('error') ?? 'no code'}`);
    const t = await this.tokenRequest({
      grant_type: 'authorization_code', code, client_id: this.s.client_id!, redirect_uri: this.ctx.redirectUri, code_verifier: pending.verifier,
      ...(this.s.client_secret && { client_secret: this.s.client_secret }),
    });
    if (!t.refresh_token) throw new HttpError(502, 'DRIVE_ERROR', 'Google did not grant offline access. Remove BillBook from your Google account permissions and try again.');
    this.token = { value: t.access_token, expires: this.ctx.now() + t.expires_in * 1000 };
    await this.write({ refresh_token: t.refresh_token, last_error: null, folder_id: undefined, base_rev: undefined, base_fp: undefined, conflict: null });
    try {
      const about = (await (await this.gfetch(`${this.g.apiBase}/about?fields=user(emailAddress)`, {}, 'Reading account')).json()) as any;
      if (about?.user?.emailAddress) await this.write({ account: about.user.emailAddress });
    } catch { /* cosmetic */ }
    await this.ensureFolder().catch(() => {});
  }

  /** Called when Android opens the app through the OAuth redirect; failures are shown on the Drive card. */
  async handleRedirect(redirectUrl: string): Promise<void> {
    try { await this.completeFromRedirect(redirectUrl); } catch (e) { await this.write({ last_error: e instanceof Error ? e.message : String(e) }); }
  }

  async disconnect() {
    const rt = this.s.refresh_token;
    if (rt) await this.ctx.fetch(this.g.revokeUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: rt }) }).catch(() => {});
    this.token = null;
    if (this.debounce) { clearTimeout(this.debounce); this.debounce = null; }
    await this.write({ refresh_token: undefined, account: undefined, folder_id: undefined, last_error: null, live_sync: false, base_rev: undefined, base_fp: undefined, conflict: null });
  }

  // ---------------------------------------------------------------- change detection & snapshots

  private syncedTables(db: SqlJsDb = this.ctx.getDb()): string[] {
    return (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Row[])
      .map((r) => r.name as string).filter((t) => !NOT_SYNCED.includes(t));
  }

  /** Hash of every synced row: tells us whether local data changed since the last sync. (Local-only; never compared across devices.) */
  private fingerprint(): string {
    const db = this.ctx.getDb();
    const h = sha256.create();
    const enc = new TextEncoder();
    for (const t of this.syncedTables(db)) {
      h.update(enc.encode(`#${t}\n`));
      for (const row of db.prepare(`SELECT * FROM ${quote(t)} ORDER BY rowid`).iterate()) h.update(enc.encode(JSON.stringify(row) + '\n'));
    }
    return bytesToHex(h.digest());
  }

  private localIsEmpty(): boolean {
    const db = this.ctx.getDb();
    return ['company_profile', 'clients', 'products', 'documents'].every((t) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as Row).n === 0);
  }

  /** Snapshot for upload: the full database minus the logins table. */
  private snapshotBytes(): Uint8Array {
    const copy = openSqlJs(this.ctx.SQL, this.ctx.getDb().export(), this.ctx.schemaSql);
    try {
      for (const t of NOT_SYNCED) copy.exec(`DELETE FROM ${quote(t)}`);
      return copy.export();
    } finally { copy.close(); }
  }

  /** Replace every synced table with the contents of `remote` in one transaction (FK-checked, rolled back on failure). */
  private replaceFrom(remote: SqlJsDb) {
    const db = this.ctx.getDb();
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      const tables = this.syncedTables(db);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const t of tables) {
          const cols = (db.prepare(`PRAGMA table_info(${quote(t)})`).all() as Row[]).map((c) => c.name as string);
          const remoteCols = new Set((remote.prepare(`PRAGMA table_info(${quote(t)})`).all() as Row[]).map((c) => c.name as string));
          const shared = cols.filter((c) => remoteCols.has(c));
          db.exec(`DELETE FROM ${quote(t)}`);
          if (!shared.length) continue;
          const names = shared.map(quote).join(', ');
          const ins = db.raw.prepare(`INSERT INTO ${quote(t)} (${names}) VALUES (${shared.map(() => '?').join(', ')})`);
          try {
            for (const row of remote.prepare(`SELECT ${names} FROM ${quote(t)}`).iterate()) ins.run(shared.map((c) => row[c]));
          } finally { ins.free(); }
        }
        if (db.prepare('PRAGMA foreign_key_check').all().length) throw new HttpError(502, 'DRIVE_ERROR', 'The Drive copy failed an integrity check; nothing was changed.');
        db.exec('COMMIT');
      } catch (e) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw e;
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }

  // ---------------------------------------------------------------- Drive file operations

  private async remoteHead(): Promise<Head | null> {
    const folder = await this.ensureFolder();
    const q = encodeURIComponent(`name='${LATEST}' and '${folder}' in parents and trashed=false`);
    const res = await this.gfetch(`${this.g.apiBase}/files?q=${q}&fields=files(id,size,modifiedTime,appProperties)&pageSize=1`, {}, 'Checking Drive');
    const f = ((await res.json()) as any).files?.[0];
    if (!f) return null;
    return { id: f.id, rev: f.appProperties?.rev, device: f.appProperties?.device, at: f.appProperties?.uploaded_at ?? f.modifiedTime, schema: Number(f.appProperties?.schema ?? 0) };
  }

  private async findSignature(name: string): Promise<string | null> {
    const folder = await this.ensureFolder();
    const q = encodeURIComponent(`name='${SIGNATURE_PREFIX}${name}' and '${folder}' in parents and trashed=false`);
    const res = await this.gfetch(`${this.g.apiBase}/files?q=${q}&fields=files(id)&pageSize=1`, {}, 'Checking signature image');
    return ((await res.json()) as any).files?.[0]?.id ?? null;
  }

  private signatureName(): string | null {
    return ((this.ctx.getDb().prepare('SELECT signature_file FROM company_profile WHERE id = 1').get() as Row | undefined)?.signature_file as string | undefined) ?? null;
  }

  private async pushSignature() {
    const name = this.signatureName();
    if (!name) return;
    const bytes = await this.ctx.kv.get(`file:${name}`);
    if (!(bytes instanceof Uint8Array) || (await this.findSignature(name))) return; // random names: same name = same image
    await this.resumable('POST', '/files', { name: `${SIGNATURE_PREFIX}${name}`, parents: [await this.ensureFolder()] }, bytes, name.endsWith('.png') ? 'image/png' : 'image/jpeg');
  }

  private async pullSignature() {
    const name = this.signatureName();
    if (!name || (await this.ctx.kv.get(`file:${name}`))) return;
    const id = await this.findSignature(name);
    if (id) await this.ctx.kv.put(`file:${name}`, await this.download(id));
  }

  private async pushLatest(head: Head | null) {
    const fp = this.fingerprint(); // taken BEFORE the snapshot: a racing write can only cause one extra push, never a lost change
    const gz = await gzip(this.snapshotBytes());
    const rev = crypto.randomUUID();
    const appProperties = { rev, device: this.ctx.device, schema: String(SCHEMA_VERSION), uploaded_at: new Date(this.ctx.now()).toISOString() };
    if (head) await this.resumable('PATCH', `/files/${head.id}`, { appProperties }, gz, 'application/gzip');
    else await this.resumable('POST', '/files', { name: LATEST, parents: [await this.ensureFolder()], appProperties, description: 'BillBook latest database (gzip-compressed SQLite file)' }, gz, 'application/gzip');
    await this.pushSignature().catch(() => {});
    await this.write({ base_rev: rev, base_fp: fp, remote_device: appProperties.device, remote_at: appProperties.uploaded_at, conflict: null });
  }

  private async pullLatest(head: Head) {
    if (head.schema > SCHEMA_VERSION) throw new HttpError(409, 'DRIVE_NEWER_APP', 'The copy on Drive was made by a newer version of BillBook. Update this app, then sync again.');
    const bytes = await gunzip(await this.download(head.id));
    const remote = openSqlJs(this.ctx.SQL, bytes, this.ctx.schemaSql); // migrates an older-schema copy before merging
    try {
      await this.ctx.backupLocal(); // safety net: this device's data is saved before it is replaced
      this.replaceFrom(remote);
    } finally { remote.close(); }
    this.ctx.markDirty();
    await this.pullSignature().catch(() => {});
    await this.write({ base_rev: head.rev, base_fp: this.fingerprint(), remote_device: head.device, remote_at: head.at, conflict: null });
  }

  private async guarded<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw conflict('A Drive sync is already running');
    this.busy = true;
    try { return await fn(); } finally { this.busy = false; }
  }

  // ---------------------------------------------------------------- dated backup copies

  async syncNow() {
    if (!this.s.refresh_token) throw new HttpError(409, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected');
    return this.guarded(async () => {
      try {
        const d = new Date(this.ctx.now());
        const p = (n: number) => String(n).padStart(2, '0');
        const name = `billing-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.db`;
        const gz = await gzip(this.ctx.getDb().export());
        const f = await this.resumable('POST', '/files', { name: `${name}.gz`, parents: [await this.ensureFolder()], description: 'BillBook database backup (gzip-compressed SQLite file)' }, gz, 'application/gzip');
        const keep = Math.max(1, this.s.keep_remote ?? 30);
        for (const old of (await this.listRemote(1000)).slice(keep)) {
          await this.ctx.fetch(`${this.g.apiBase}/files/${old.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${await this.accessToken()}` } }).catch(() => {});
        }
        await this.write({ last_sync_at: new Date(this.ctx.now()).toISOString(), last_sync_file: name, last_error: null });
        return { remote: { id: f.id, name: f.name, size_bytes: Number(f.size ?? gz.length), created_at: f.createdTime } };
      } catch (e) {
        await this.write({ last_error: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    });
  }

  // ---------------------------------------------------------------- live sync

  private async runCycle(reason: CycleReason): Promise<CycleResult> {
    const fp = this.fingerprint();
    const head = await this.remoteHead();
    const empty = this.localIsEmpty();
    const action = decide({
      reason, hasRemote: !!head, localEmpty: empty,
      localChanged: this.s.base_fp ? fp !== this.s.base_fp : !empty,
      remoteChanged: !!head && head.rev !== this.s.base_rev,
    });
    const remote = head ? { device: head.device, at: head.at } : undefined;
    switch (action) {
      case 'none': return { action: 'none' };
      case 'push': await this.pushLatest(head); return { action: 'pushed' };
      case 'pull': await this.pullLatest(head!); return { action: 'pulled', remote };
      case 'remote_newer': return { action: 'remote_newer', remote };
      default:
        await this.write({ conflict: { remote_device: head!.device, remote_at: head!.at } });
        return { action: 'conflict', remote };
    }
  }

  /** Live sync run. Login/manual runs may pull; change/quit runs only ever push. Never throws. */
  async cycle(reason: CycleReason): Promise<CycleResult> {
    if (!this.s.refresh_token || !this.s.live_sync) return { action: 'disabled' };
    if (this.busy) return { action: 'busy' };
    this.busy = true;
    try {
      const r = await this.runCycle(reason);
      await this.write({ last_cycle_at: new Date(this.ctx.now()).toISOString(), last_cycle_result: r.action, last_error: null });
      return r;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await this.write({ last_cycle_at: new Date(this.ctx.now()).toISOString(), last_cycle_result: 'error', last_error: message });
      return { action: 'error', message };
    } finally { this.busy = false; }
  }

  async resolve(choice: 'local' | 'drive'): Promise<CycleResult> {
    if (!this.s.refresh_token) throw new HttpError(409, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected');
    return this.guarded(async () => {
      try {
        const head = await this.remoteHead();
        if (choice === 'drive') {
          if (!head) throw badRequest('There is no copy on Drive to use');
          await this.pullLatest(head);
          await this.write({ last_cycle_at: new Date(this.ctx.now()).toISOString(), last_cycle_result: 'pulled', last_error: null });
          return { action: 'pulled' as const, remote: { device: head.device, at: head.at } };
        }
        await this.pushLatest(head);
        await this.write({ last_cycle_at: new Date(this.ctx.now()).toISOString(), last_cycle_result: 'pushed', last_error: null });
        return { action: 'pushed' as const };
      } catch (e) {
        await this.write({ last_error: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    });
  }

  /** Debounced "push soon" after the user saves something. */
  scheduleChange() {
    if (!this.s.refresh_token || !this.s.live_sync) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = unref(setTimeout(() => { this.debounce = null; void this.cycle('change'); }, this.ctx.debounceMs));
  }

  /** App going to the background / logout: flush pending changes (bounded wait). */
  async flush(maxMs = 20_000) {
    if (this.debounce) { clearTimeout(this.debounce); this.debounce = null; }
    await Promise.race([this.cycle('quit'), new Promise((r) => unref(setTimeout(r, maxMs)))]);
  }
}
