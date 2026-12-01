import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/connection.ts';
import type { Config } from '../config.ts';

export interface BackupInfo {
  file: string;
  size_bytes: number;
  created_at: string;
}

const NAME_RE = /^billing-\d{8}-\d{6}(-\d+)?\.db$/;
export const isBackupName = (name: string) => NAME_RE.test(name);

/**
 * Consistent online snapshot. VACUUM INTO works while the app is serving requests (readers/writers
 * are not blocked beyond a read transaction) and produces a compacted, WAL-free standalone .db file.
 * It must run outside a transaction and its target must not already exist.
 */
export function createBackup(db: Db, cfg: Pick<Config, 'backupDir' | 'backupKeep'>): BackupInfo {
  fs.mkdirSync(cfg.backupDir, { recursive: true });
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  let name = `billing-${stamp}.db`;
  for (let i = 1; fs.existsSync(path.join(cfg.backupDir, name)); i++) name = `billing-${stamp}-${i}.db`;
  const target = path.join(cfg.backupDir, name);
  const tmp = `${target}.tmp`;
  db.prepare('VACUUM INTO ?').run(tmp);
  fs.renameSync(tmp, target); // a partial snapshot never carries a valid backup name
  prune(cfg);
  const st = fs.statSync(target);
  return { file: name, size_bytes: st.size, created_at: st.mtime.toISOString() };
}

export function listBackups(cfg: Pick<Config, 'backupDir'>): BackupInfo[] {
  if (!fs.existsSync(cfg.backupDir)) return [];
  return fs
    .readdirSync(cfg.backupDir)
    .filter(isBackupName)
    .map((file) => {
      const st = fs.statSync(path.join(cfg.backupDir, file));
      return { file, size_bytes: st.size, created_at: st.mtime.toISOString() };
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.file.localeCompare(a.file)); // newest first (by modified time; names tie within a second)
}

function prune(cfg: Pick<Config, 'backupDir' | 'backupKeep'>) {
  for (const old of listBackups(cfg).slice(cfg.backupKeep)) fs.rmSync(path.join(cfg.backupDir, old.file), { force: true });
}

/** Snapshot at startup, then every backupEveryHours. `after` runs once per snapshot (e.g. Google Drive upload). Returns a stop function. */
export function startBackupScheduler(db: Db, cfg: Config, log: (m: string) => void = console.log, after?: (b: BackupInfo) => Promise<void> | void): () => void {
  if (cfg.backupEveryHours <= 0) return () => {};
  const run = () => {
    try {
      const b = createBackup(db, cfg);
      log(`[backup] created ${b.file}`);
      Promise.resolve(after?.(b)).catch((e) => console.error('[backup] post-backup step failed:', e instanceof Error ? e.message : e));
    } catch (e) {
      console.error('[backup] failed', e);
    }
  };
  run();
  const timer = setInterval(run, cfg.backupEveryHours * 3_600_000);
  timer.unref();
  return () => clearInterval(timer);
}
