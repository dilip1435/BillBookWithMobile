import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config.ts';
import { openDb, SCHEMA_VERSION, type Db } from '../db/connection.ts';
import { HttpError, badRequest, conflict } from '../lib/errors.ts';
import { createBackup, type BackupInfo } from './backup.ts';
import {
  DRIVE_FOLDER_NAME as FOLDER_NAME, DRIVE_LATEST_NAME as LATEST, DRIVE_SIGNATURE_PREFIX as SIGNATURE_PREFIX, NOT_SYNCED_TABLES as NOT_SYNCED,
  decide, type CycleReason,
} from '../../../shared/driveProtocol.ts';

const SCOPE = 'https://www.googleapis.com/auth/drive.file'; // only files this app created
const STATE_TTL_MS = 10 * 60_000;
const AUTO_MIN_INTERVAL_MS = 20 * 3_600_000; // dated backup copies: at most about once a day

/** Kept in a separate file (not in the SQLite DB) so credentials never end up inside the backups themselves. */
interface Stored {
  client_id?: string;
  client_secret?: string;
  refresh_token?: string;
  folder_id?: string;
  account?: string;
  auto_sync?: boolean; // dated backup copies after the daily backup
  keep_remote?: number;
  last_sync_at?: string;
  last_sync_file?: string;
  last_error?: string | null;
  // live sync
  live_sync?: boolean;
  base_rev?: string; // Drive revision we last synced with
  base_fp?: string; // fingerprint of the local data at that moment
  last_cycle_at?: string;
  last_cycle_result?: string;
  conflict?: { remote_device?: string; remote_at?: string } | null;
  remote_device?: string;
  remote_at?: string;
}

export interface DriveFile {
  id: string;
  name: string;
  size_bytes: number;
  created_at: string;
}

export type { CycleReason };
export interface CycleResult {
  action: 'disabled' | 'none' | 'pulled' | 'pushed' | 'conflict' | 'remote_newer' | 'busy' | 'error';
  message?: string;
  remote?: { device?: string; at?: string };
}

interface Head {
  id: string;
  rev?: string;
  device?: string;
  at?: string;
  schema: number;
}

type Row = Record<string, any>;
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/;
const quote = (id: string) => `"${id.replaceAll('"', '""')}"`;

export function createDriveService(cfg: Config, db: Db) {
  const file = path.join(cfg.dataDir, 'drive.json');
  const g = cfg.google;
  const pending = new Map<string, { verifier: string; redirectUri: string; expires: number }>();
  let token: { value: string; expires: number } | null = null;
  let busy = false;
  let debounce: NodeJS.Timeout | null = null;

  const read = (): Stored => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) as Stored; } catch { return {}; }
  };
  const write = (patch: Partial<Stored>) => {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...read(), ...patch }, null, 2), { mode: 0o600 });
  };
  const tmpFile = (ext: string) => path.join(os.tmpdir(), `billbook-${crypto.randomUUID()}${ext}`);

  // ---------------------------------------------------------------- Google plumbing

  async function googleError(res: Response, what: string): Promise<HttpError> {
    const body = (await res.json().catch(() => null)) as any;
    const msg = body?.error?.message ?? body?.error_description ?? body?.error ?? res.statusText;
    return new HttpError(502, 'DRIVE_ERROR', `${what}: ${msg}`);
  }

  async function tokenRequest(params: Record<string, string>) {
    const res = await fetch(g.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as any;
      if (body?.error === 'invalid_grant') {
        write({ refresh_token: undefined, last_error: 'Google access was revoked or expired. Please reconnect.' });
        token = null;
        throw new HttpError(401, 'DRIVE_RECONNECT', 'Google access was revoked or expired. Please reconnect Google Drive.');
      }
      throw new HttpError(502, 'DRIVE_ERROR', `Google sign-in failed: ${body?.error_description ?? body?.error ?? res.statusText}`);
    }
    return (await res.json()) as { access_token: string; expires_in: number; refresh_token?: string };
  }

  async function accessToken(): Promise<string> {
    if (token && token.expires > Date.now() + 60_000) return token.value;
    const s = read();
    if (!s.refresh_token || !s.client_id || !s.client_secret) throw new HttpError(409, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected');
    const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: s.refresh_token, client_id: s.client_id, client_secret: s.client_secret });
    token = { value: t.access_token, expires: Date.now() + t.expires_in * 1000 };
    return token.value;
  }

  async function gfetch(url: string, init: RequestInit = {}, what = 'Google Drive request'): Promise<Response> {
    const res = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${await accessToken()}` } });
    if (!res.ok) throw await googleError(res, what);
    return res;
  }

  async function ensureFolder(): Promise<string> {
    const s = read();
    if (s.folder_id) {
      const r = await fetch(`${g.apiBase}/files/${s.folder_id}?fields=id,trashed`, { headers: { Authorization: `Bearer ${await accessToken()}` } });
      if (r.ok && !((await r.json()) as any).trashed) return s.folder_id;
    }
    const q = encodeURIComponent(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const found = (await (await gfetch(`${g.apiBase}/files?q=${q}&fields=files(id)&pageSize=1`, {}, 'Finding backup folder')).json()) as any;
    let id: string | undefined = found.files?.[0]?.id;
    if (!id) {
      const created = await gfetch(`${g.apiBase}/files?fields=id`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
      }, 'Creating backup folder');
      id = ((await created.json()) as any).id as string;
    }
    write({ folder_id: id });
    return id;
  }

  /** Dated backup copies only (the "latest" and signature files are not listed here). */
  async function listRemote(limit = 100): Promise<DriveFile[]> {
    const folder = await ensureFolder();
    const q = encodeURIComponent(`'${folder}' in parents and trashed=false and name contains 'billing-'`);
    const res = await gfetch(`${g.apiBase}/files?q=${q}&orderBy=createdTime desc&pageSize=${limit}&fields=files(id,name,size,createdTime)`, {}, 'Listing Drive backups');
    return (((await res.json()) as any).files ?? []).map((f: any) => ({ id: f.id, name: f.name, size_bytes: Number(f.size ?? 0), created_at: f.createdTime }));
  }

  /** Resumable upload (create with POST /files, replace content with PATCH /files/{id}). */
  async function resumable(method: 'POST' | 'PATCH', filesPath: string, meta: object, filePath: string, contentType: string): Promise<any> {
    const size = fs.statSync(filePath).size;
    const init = await gfetch(`${g.uploadBase}${filesPath}?uploadType=resumable&fields=id,name,size,createdTime,modifiedTime,appProperties`, {
      method,
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': contentType, 'X-Upload-Content-Length': String(size) },
      body: JSON.stringify(meta),
    }, 'Starting upload');
    const session = init.headers.get('location');
    if (!session) throw new HttpError(502, 'DRIVE_ERROR', 'Google did not return an upload session');
    const put = await fetch(session, {
      method: 'PUT', headers: { 'Content-Type': contentType, 'Content-Length': String(size) },
      body: Readable.toWeb(fs.createReadStream(filePath)) as any, duplex: 'half',
    } as RequestInit);
    if (!put.ok) throw await googleError(put, 'Uploading');
    return put.json();
  }

  async function gzipTo(src: string, dest: string) {
    await pipeline(fs.createReadStream(src), zlib.createGzip({ level: 6 }), fs.createWriteStream(dest));
  }

  async function download(fileId: string, destGz: string) {
    const res = await gfetch(`${g.apiBase}/files/${fileId}?alt=media`, {}, 'Downloading from Drive');
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(destGz));
  }

  // ---------------------------------------------------------------- dated backup copies (history)

  async function uploadDatedCopy(backupPath: string, name: string): Promise<DriveFile> {
    const folder = await ensureFolder();
    const gz = tmpFile('.db.gz');
    try {
      await gzipTo(backupPath, gz);
      const f = await resumable('POST', '/files', { name: `${name}.gz`, parents: [folder], description: 'BillBook database backup (gzip-compressed SQLite file)' }, gz, 'application/gzip');
      const keep = Math.max(1, read().keep_remote ?? 30);
      for (const old of (await listRemote(1000)).slice(keep)) {
        await fetch(`${g.apiBase}/files/${old.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${await accessToken()}` } }).catch(() => {});
      }
      return { id: f.id, name: f.name, size_bytes: Number(f.size ?? 0), created_at: f.createdTime };
    } finally {
      fs.rmSync(gz, { force: true });
    }
  }

  async function guarded<T>(fn: () => Promise<T>): Promise<T> {
    if (busy) throw conflict('A Drive sync is already running');
    busy = true;
    try {
      return await fn();
    } finally {
      busy = false;
    }
  }

  async function copyToDrive(backupPath: string, name: string): Promise<DriveFile> {
    return guarded(async () => {
      try {
        const f = await uploadDatedCopy(backupPath, name);
        write({ last_sync_at: new Date().toISOString(), last_sync_file: f.name, last_error: null });
        return f;
      } catch (e) {
        write({ last_error: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    });
  }

  // ---------------------------------------------------------------- live sync ("Drive holds the latest database")

  const syncedTables = (conn: Db | DatabaseSync = db, schema = 'main') =>
    (conn.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Row[])
      .map((r) => r.name as string)
      .filter((t) => !NOT_SYNCED.includes(t));

  /** Content hash of everything that syncs. Tells us whether the local data changed since the last sync. */
  function fingerprint(): string {
    const h = crypto.createHash('sha256');
    for (const t of syncedTables()) {
      h.update(`#${t}\n`);
      for (const row of db.prepare(`SELECT * FROM ${quote(t)} ORDER BY rowid`).iterate()) h.update(JSON.stringify(row) + '\n');
    }
    return h.digest('hex');
  }

  const localIsEmpty = () =>
    ['company_profile', 'clients', 'products', 'documents'].every((t) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as Row).n === 0);

  async function remoteHead(): Promise<Head | null> {
    const folder = await ensureFolder();
    const q = encodeURIComponent(`name='${LATEST}' and '${folder}' in parents and trashed=false`);
    const res = await gfetch(`${g.apiBase}/files?q=${q}&fields=files(id,size,modifiedTime,appProperties)&pageSize=1`, {}, 'Checking Drive');
    const f = ((await res.json()) as any).files?.[0];
    if (!f) return null;
    return { id: f.id, rev: f.appProperties?.rev, device: f.appProperties?.device, at: f.appProperties?.uploaded_at ?? f.modifiedTime, schema: Number(f.appProperties?.schema ?? 0) };
  }

  async function findSignature(name: string): Promise<string | null> {
    const folder = await ensureFolder();
    const q = encodeURIComponent(`name='${SIGNATURE_PREFIX}${name}' and '${folder}' in parents and trashed=false`);
    const res = await gfetch(`${g.apiBase}/files?q=${q}&fields=files(id)&pageSize=1`, {}, 'Checking signature image');
    return ((await res.json()) as any).files?.[0]?.id ?? null;
  }

  async function pushSignature() {
    const sig = (db.prepare('SELECT signature_file FROM company_profile WHERE id = 1').get() as Row | undefined)?.signature_file as string | undefined;
    if (!sig) return;
    const local = path.join(cfg.uploadDir, path.basename(sig));
    if (!fs.existsSync(local) || (await findSignature(path.basename(sig)))) return; // file names are random, so same name = same image
    const mime = sig.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
    await resumable('POST', '/files', { name: `${SIGNATURE_PREFIX}${path.basename(sig)}`, parents: [await ensureFolder()] }, local, mime);
  }

  async function pullSignature() {
    const sig = (db.prepare('SELECT signature_file FROM company_profile WHERE id = 1').get() as Row | undefined)?.signature_file as string | undefined;
    if (!sig) return;
    const local = path.join(cfg.uploadDir, path.basename(sig));
    if (fs.existsSync(local)) return;
    const id = await findSignature(path.basename(sig));
    if (!id) return;
    fs.mkdirSync(cfg.uploadDir, { recursive: true });
    const res = await gfetch(`${g.apiBase}/files/${id}?alt=media`, {}, 'Downloading signature image');
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(local));
  }

  /** Upload the current data as the new "latest". The fingerprint is taken BEFORE the snapshot, so a write that
   *  sneaks in between can only cause one extra push later — never a lost change. */
  async function pushLatest(head: Head | null) {
    const fp = fingerprint();
    const snap = tmpFile('.db');
    const gz = tmpFile('.db.gz');
    try {
      db.prepare('VACUUM INTO ?').run(snap);
      const copy = new DatabaseSync(snap);
      copy.exec(`${NOT_SYNCED.map((t) => `DELETE FROM "${t}";`).join(' ')} VACUUM;`); // logins never leave this machine
      copy.close();
      await gzipTo(snap, gz);
      const rev = crypto.randomUUID();
      const appProperties = { rev, device: os.hostname(), schema: String(SCHEMA_VERSION), uploaded_at: new Date().toISOString() };
      if (head) await resumable('PATCH', `/files/${head.id}`, { appProperties }, gz, 'application/gzip');
      else await resumable('POST', '/files', { name: LATEST, parents: [await ensureFolder()], appProperties, description: 'BillBook latest database (gzip-compressed SQLite file)' }, gz, 'application/gzip');
      await pushSignature().catch(() => {}); // cosmetic asset; never fail the data sync over it
      write({ base_rev: rev, base_fp: fp, remote_device: appProperties.device, remote_at: appProperties.uploaded_at, conflict: null });
    } finally {
      fs.rmSync(snap, { force: true });
      fs.rmSync(`${snap}-wal`, { force: true });
      fs.rmSync(`${snap}-shm`, { force: true });
      fs.rmSync(gz, { force: true });
    }
  }

  /** Replace every synced table with the contents of a snapshot — one atomic transaction on the live connection. */
  function replaceFromSnapshot(snapshotPath: string) {
    db.prepare('ATTACH DATABASE ? AS remote').run(snapshotPath);
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      const tables = syncedTables(db, 'main');
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const t of tables) {
          const cols = (db.prepare(`PRAGMA main.table_info(${quote(t)})`).all() as Row[]).map((c) => c.name as string);
          const remoteCols = new Set((db.prepare(`PRAGMA remote.table_info(${quote(t)})`).all() as Row[]).map((c) => c.name as string));
          const shared = cols.filter((c) => remoteCols.has(c)).map(quote).join(', ');
          db.exec(`DELETE FROM main.${quote(t)}`);
          if (shared) db.exec(`INSERT INTO main.${quote(t)} (${shared}) SELECT ${shared} FROM remote.${quote(t)}`);
        }
        const bad = db.prepare('PRAGMA foreign_key_check').all();
        if (bad.length) throw new HttpError(502, 'DRIVE_ERROR', 'The Drive copy failed an integrity check; nothing was changed.');
        db.exec('COMMIT');
      } catch (e) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw e;
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
      db.exec('DETACH DATABASE remote');
    }
  }

  async function pullLatest(head: Head) {
    if (head.schema > SCHEMA_VERSION) throw new HttpError(409, 'DRIVE_NEWER_APP', 'The copy on Drive was made by a newer version of BillBook. Update this app, then sync again.');
    const gz = tmpFile('.db.gz');
    const snap = tmpFile('.db');
    try {
      await download(head.id, gz);
      await pipeline(fs.createReadStream(gz), zlib.createGunzip(), fs.createWriteStream(snap));
      openDb(snap).close(); // brings an older-schema copy up to date before it is merged
      createBackup(db, cfg); // safety net: this PC's data is kept as a local backup before it is replaced
      replaceFromSnapshot(snap);
      await pullSignature().catch(() => {});
      write({ base_rev: head.rev, base_fp: fingerprint(), remote_device: head.device, remote_at: head.at, conflict: null });
    } finally {
      for (const f of [gz, snap, `${snap}-wal`, `${snap}-shm`]) fs.rmSync(f, { force: true });
    }
  }

  /** The three-way decision (shared with the phone app): Drive vs this PC vs the state at the last sync. */
  async function runCycle(reason: CycleReason): Promise<CycleResult> {
    const s = read();
    const fp = fingerprint();
    const head = await remoteHead();
    const empty = localIsEmpty();
    const action = decide({
      reason, hasRemote: !!head, localEmpty: empty,
      localChanged: s.base_fp ? fp !== s.base_fp : !empty,
      remoteChanged: !!head && head.rev !== s.base_rev,
    });
    const remote = head ? { device: head.device, at: head.at } : undefined;
    switch (action) {
      case 'none': return { action: 'none' };
      case 'push': await pushLatest(head); return { action: 'pushed' };
      case 'pull': await pullLatest(head!); return { action: 'pulled', remote };
      case 'remote_newer': return { action: 'remote_newer', remote };
      default:
        write({ conflict: { remote_device: head!.device, remote_at: head!.at } });
        return { action: 'conflict', remote };
    }
  }

  async function cycle(reason: CycleReason): Promise<CycleResult> {
    const s = read();
    if (!s.refresh_token || !s.live_sync) return { action: 'disabled' };
    if (busy) return { action: 'busy' };
    busy = true;
    try {
      const r = await runCycle(reason);
      write({ last_cycle_at: new Date().toISOString(), last_cycle_result: r.action, last_error: null });
      return r;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      write({ last_cycle_at: new Date().toISOString(), last_cycle_result: 'error', last_error: message });
      return { action: 'error', message };
    } finally {
      busy = false;
    }
  }

  // ---------------------------------------------------------------- public API

  return {
    status() {
      const s = read();
      return {
        configured: !!(s.client_id && s.client_secret),
        client_id: s.client_id ?? '',
        has_secret: !!s.client_secret,
        connected: !!s.refresh_token,
        account: s.account ?? null,
        auto_sync: !!s.auto_sync,
        keep_remote: s.keep_remote ?? 30,
        last_sync_at: s.last_sync_at ?? null,
        last_sync_file: s.last_sync_file ?? null,
        last_error: s.last_error ?? null,
        syncing: busy,
        folder_name: FOLDER_NAME,
        live_sync: !!s.live_sync,
        last_cycle_at: s.last_cycle_at ?? null,
        last_cycle_result: s.last_cycle_result ?? null,
        conflict: s.conflict ?? null,
        remote_device: s.remote_device ?? null,
        remote_at: s.remote_at ?? null,
        this_device: os.hostname(),
      };
    },

    saveCredentials(clientId: string, clientSecret: string) {
      const s = read();
      const changed = s.client_id !== clientId || s.client_secret !== clientSecret;
      if (changed) {
        write({ client_id: clientId, client_secret: clientSecret, refresh_token: undefined, folder_id: undefined, account: undefined, last_error: null, base_rev: undefined, base_fp: undefined, conflict: null, live_sync: false });
        token = null;
      }
    },

    setSettings(p: { auto_sync?: boolean; keep_remote?: number; live_sync?: boolean }) {
      write({
        ...(p.auto_sync !== undefined && { auto_sync: p.auto_sync }),
        ...(p.keep_remote !== undefined && { keep_remote: p.keep_remote }),
        ...(p.live_sync !== undefined && { live_sync: p.live_sync }),
      });
    },

    /** Step 1: build the Google consent URL. The redirect target is this server's own loopback address. */
    beginConnect(host: string): string {
      if (!LOOPBACK_HOST.test(host)) throw badRequest('Open BillBook via http://127.0.0.1 or http://localhost to connect Google Drive');
      const s = read();
      if (!s.client_id || !s.client_secret) throw badRequest('Save your Google OAuth client ID and secret first');
      for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
      const state = crypto.randomBytes(24).toString('base64url');
      const verifier = crypto.randomBytes(48).toString('base64url');
      const redirectUri = `http://${host}/api/drive/callback`;
      pending.set(state, { verifier, redirectUri, expires: Date.now() + STATE_TTL_MS });
      const u = new URL(g.authUrl);
      u.search = new URLSearchParams({
        client_id: s.client_id, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent',
        state, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      }).toString();
      return u.toString();
    },

    /** Step 2: Google redirects the browser here. The one-time `state` (issued to a logged-in admin) authorises it. */
    async completeConnect(state: string, code: string | undefined, error: string | undefined) {
      const p = pending.get(state);
      pending.delete(state);
      if (!p || p.expires < Date.now()) throw badRequest('This sign-in link has expired. Start again from BillBook.');
      if (error || !code) throw badRequest(error === 'access_denied' ? 'Access was denied in Google.' : `Google returned: ${error ?? 'no code'}`);
      const s = read();
      const t = await tokenRequest({
        grant_type: 'authorization_code', code, client_id: s.client_id!, client_secret: s.client_secret!, redirect_uri: p.redirectUri, code_verifier: p.verifier,
      });
      if (!t.refresh_token) throw new HttpError(502, 'DRIVE_ERROR', 'Google did not grant offline access. Remove BillBook from your Google account permissions and try again.');
      token = { value: t.access_token, expires: Date.now() + t.expires_in * 1000 };
      write({ refresh_token: t.refresh_token, last_error: null, folder_id: undefined, base_rev: undefined, base_fp: undefined, conflict: null });
      try {
        const about = (await (await gfetch(`${g.apiBase}/about?fields=user(emailAddress)`, {}, 'Reading account')).json()) as any;
        if (about?.user?.emailAddress) write({ account: about.user.emailAddress });
      } catch { /* the account label is cosmetic */ }
      await ensureFolder().catch(() => {});
    },

    /** Dated backup copy: fresh consistent snapshot, then upload. */
    async syncNow() {
      if (!read().refresh_token) throw new HttpError(409, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected');
      const backup = createBackup(db, cfg);
      return { backup, remote: await copyToDrive(path.join(cfg.backupDir, backup.file), backup.file) };
    },

    /** Hook for the backup scheduler: also upload the dated snapshot it just made (about once a day). */
    async onBackupCreated(b: BackupInfo) {
      const s = read();
      if (!s.refresh_token || !s.auto_sync) return;
      if (s.last_sync_at && Date.now() - Date.parse(s.last_sync_at) < AUTO_MIN_INTERVAL_MS) return;
      await copyToDrive(path.join(cfg.backupDir, b.file), b.file);
    },

    listRemote,

    /** Live sync: login/manual runs may pull; change/quit runs only ever push. Never throws — errors are reported in the result. */
    cycle,

    /** After a conflict the user picks a side. The side that loses is kept (locally as a backup, on Drive as a file revision). */
    async resolve(choice: 'local' | 'drive'): Promise<CycleResult> {
      const s = read();
      if (!s.refresh_token) throw new HttpError(409, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected');
      return guarded(async () => {
        try {
          const head = await remoteHead();
          if (choice === 'drive') {
            if (!head) throw badRequest('There is no copy on Drive to use');
            await pullLatest(head);
            write({ last_cycle_at: new Date().toISOString(), last_cycle_result: 'pulled', last_error: null });
            return { action: 'pulled' as const, remote: { device: head.device, at: head.at } };
          }
          await pushLatest(head);
          write({ last_cycle_at: new Date().toISOString(), last_cycle_result: 'pushed', last_error: null });
          return { action: 'pushed' as const };
        } catch (e) {
          write({ last_error: e instanceof Error ? e.message : String(e) });
          throw e;
        }
      });
    },

    /** Debounced "push soon" after the user saves something. */
    scheduleChange() {
      const s = read();
      if (!s.refresh_token || !s.live_sync) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => { debounce = null; cycle('change').catch(() => {}); }, cfg.driveSyncDebounceMs);
      debounce.unref();
    },

    /** Called on logout/quit: flush pending changes to Drive (bounded wait so closing the app never hangs). */
    async flush(maxMs = 20_000) {
      if (debounce) { clearTimeout(debounce); debounce = null; }
      await Promise.race([cycle('quit'), new Promise((r) => setTimeout(r, maxMs).unref())]);
    },

    async disconnect() {
      const s = read();
      if (s.refresh_token) {
        await fetch(g.revokeUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: s.refresh_token }) }).catch(() => {});
      }
      token = null;
      if (debounce) { clearTimeout(debounce); debounce = null; }
      write({ refresh_token: undefined, account: undefined, folder_id: undefined, last_error: null, live_sync: false, base_rev: undefined, base_fp: undefined, conflict: null });
    },
  };
}
export type DriveService = ReturnType<typeof createDriveService>;
