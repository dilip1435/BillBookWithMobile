import { loadConfig } from './config.ts';
import { openDb } from './db/connection.ts';
import { createApp } from './app.ts';
import { startBackupScheduler } from './services/backup.ts';

const cfg = loadConfig();
const db = openDb(cfg.dbFile);
const admins = (db.prepare('SELECT COUNT(*) AS n FROM admins').get() as { n: number }).n;
if (admins === 0) console.warn('[auth] No admin exists. Run `npm run seed` first.');

const { app, pdf, drive } = createApp(db, cfg);
const stopBackups = startBackupScheduler(db, cfg, console.log, (b) => drive.onBackupCreated(b));
const server = app.listen(cfg.port, '127.0.0.1', () => console.log(`BillBook API on http://127.0.0.1:${cfg.port}`));

// Graceful shutdown: push pending changes to Drive (bounded), stop accepting requests, close Chromium, checkpoint the WAL, close the DB.
function shutdown() {
  stopBackups();
  drive.flush().finally(() => {
    server.close(async () => {
      await pdf.close();
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      db.close();
      process.exit(0);
    });
    server.closeAllConnections();
  });
  setTimeout(() => process.exit(1), 30_000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
