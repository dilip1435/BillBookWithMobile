import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'); // server/src -> repo root

/** Per-user app folder shared by the dev/web server and the Electron app (same as Electron's userData),
 *  so both always open the same database: %APPDATA%\BillBook on Windows. */
export function appDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'BillBook');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'BillBook');
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'BillBook');
}

/** Everything is overridable via env so tests can point at temp dirs.
 *  Default data location: appDataDir(). Setting BILLBOOK_ROOT instead keeps data/ and uploads/ under that folder. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const projectRoot = path.resolve(env.BILLBOOK_ROOT ?? root);
  const base = env.BILLBOOK_ROOT ? projectRoot : appDataDir(env);
  const dataDir = path.resolve(env.DATA_DIR ?? path.join(base, 'data'));
  return {
    port: Number(env.PORT ?? 4000),
    isProd: env.NODE_ENV === 'production',
    dataDir,
    dbFile: path.join(dataDir, 'billing.db'),
    backupDir: path.join(dataDir, 'backups'),
    uploadDir: path.resolve(env.UPLOAD_DIR ?? path.join(base, 'uploads')),
    clientDist: path.resolve(env.CLIENT_DIST ?? path.join(projectRoot, 'client', 'dist')),
    jwtSecret: env.JWT_SECRET, // if unset, a random secret is persisted in data/.jwt_secret
    cookieSecure: env.COOKIE_SECURE === 'true', // set when served over HTTPS
    jwtTtlHours: Number(env.JWT_TTL_HOURS ?? 12),
    backupEveryHours: Number(env.BACKUP_EVERY_HOURS ?? 24), // 0 disables the scheduler
    backupKeep: Number(env.BACKUP_KEEP ?? 14),
    driveSyncDebounceMs: Number(env.DRIVE_SYNC_DEBOUNCE_MS ?? 120_000), // wait this long after the last change before pushing to Drive
    chromePath: env.PUPPETEER_EXECUTABLE_PATH, // optional: use an installed Chrome/Edge
    // Google endpoints (overridable so tests can point at a fake server)
    google: {
      authUrl: env.GOOGLE_AUTH_URL ?? 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: env.GOOGLE_TOKEN_URL ?? 'https://oauth2.googleapis.com/token',
      revokeUrl: env.GOOGLE_REVOKE_URL ?? 'https://oauth2.googleapis.com/revoke',
      apiBase: env.GOOGLE_API_BASE ?? 'https://www.googleapis.com/drive/v3',
      uploadBase: env.GOOGLE_UPLOAD_BASE ?? 'https://www.googleapis.com/upload/drive/v3',
    },
  };
}
export type Config = ReturnType<typeof loadConfig>;
