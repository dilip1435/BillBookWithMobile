import { app, BrowserWindow, clipboard, dialog, Menu, shell } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { appDataDir, loadConfig } from '../../server/src/config.ts';
import { openDb } from '../../server/src/db/connection.ts';
import { createApp } from '../../server/src/app.ts';
import { createAdmin } from '../../server/src/services/auth.ts';
import { startBackupScheduler } from '../../server/src/services/backup.ts';
import type { HtmlToPdf } from '../../server/src/services/pdf.ts';

// Data lives in %APPDATA%\BillBook — the same folder the dev/web server uses, so both always share one database
// (and install/uninstall/update never touch it). BILLBOOK_DATA_ROOT lets tests and portable setups relocate it.
const dataRoot = process.env.BILLBOOK_DATA_ROOT ? path.resolve(process.env.BILLBOOK_DATA_ROOT) : appDataDir();
app.setPath('userData', dataRoot);

let mainWindow: BrowserWindow | null = null;
let server: Server | null = null;
let db: DatabaseSync | null = null;
let stopBackups: () => void = () => {};
let closePdf: () => Promise<void> = async () => {};
let flushDrive: () => Promise<void> = async () => {};
let origin = '';
let shuttingDown = false;

/** PDFs come from Electron's own Chromium: same engine and A4 CSS as the Puppeteer path, nothing extra to install. */
const electronPdf: HtmlToPdf = {
  async render(html) {
    const tmp = path.join(app.getPath('temp'), `billbook-${crypto.randomUUID()}.html`);
    fs.writeFileSync(tmp, html);
    const win = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true } });
    try {
      await win.loadFile(tmp);
      return await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, preferCSSPageSize: true });
    } finally {
      win.destroy();
      fs.rmSync(tmp, { force: true });
    }
  },
};

async function startBackend() {
  const base = loadConfig({
    ...process.env,
    DATA_DIR: path.join(dataRoot, 'data'),
    UPLOAD_DIR: path.join(dataRoot, 'uploads'),
    CLIENT_DIST: app.isPackaged ? path.join(process.resourcesPath, 'client') : path.resolve(__dirname, '..', '..', 'client', 'dist'),
  });
  const cfg = { ...base, port: 0 };
  if (!fs.existsSync(path.join(cfg.clientDist, 'index.html'))) {
    throw new Error(`The web UI was not found at ${cfg.clientDist}. Run "npm run build" first.`);
  }

  db = openDb(cfg.dbFile);
  const app_ = createApp(db, cfg, { pdfRenderer: electronPdf });
  closePdf = app_.pdf.close;
  flushDrive = () => app_.drive.flush();
  stopBackups = startBackupScheduler(db, cfg, console.log, (b) => app_.drive.onBackupCreated(b));

  // First run: create the admin. A generated password is shown once and must be changed at first login.
  let firstRun: { username: string; password: string } | null = null;
  if ((db.prepare('SELECT COUNT(*) AS n FROM admins').get() as { n: number }).n === 0) {
    const provided = process.env.ADMIN_PASSWORD;
    const password = provided ?? crypto.randomBytes(9).toString('base64url');
    createAdmin(db, 'admin', password, !provided);
    if (!provided) firstRun = { username: 'admin', password };
  }

  await new Promise<void>((resolve, reject) => {
    server = app_.app.listen(0, '127.0.0.1', () => resolve()).on('error', reject);
  });
  origin = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  return { firstRun, dbFile: cfg.dbFile, backupDir: cfg.backupDir };
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1000,
    minHeight: 600,
    title: 'BillBook',
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: '#f1f5f9',
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { mainWindow = null; });

  // Same-origin links (PDF viewer, downloads) open in app windows; anything else goes to the default browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(origin)) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, width: 1000, height: 900 } };
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(origin)) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });
  win.loadURL(origin);
  mainWindow = win;
  return win;
}

function buildMenu(dataDir: string, backupDir: string) {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'File',
        submenu: [
          { label: 'Open data folder', click: () => shell.openPath(dataDir) },
          { label: 'Open backups folder', click: () => shell.openPath(backupDir) },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      { label: 'View', submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, { type: 'separator' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, ...(app.isPackaged ? [] : [{ type: 'separator' as const }, { role: 'toggleDevTools' as const }])] },
      { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'close' }] },
    ]),
  );
}

async function shutdown() {
  stopBackups();
  await flushDrive().catch(() => {}); // push any unsynced changes to Google Drive (bounded wait)
  await new Promise<void>((r) => (server ? (server.closeAllConnections(), server.close(() => r())) : r()));
  await closePdf().catch(() => {});
  try {
    db?.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db?.close();
  } catch {}
}

if (!app.requestSingleInstanceLock()) {
  // Two copies would fight over the same SQLite file.
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      const info = await startBackend();
      buildMenu(path.dirname(info.dbFile), info.backupDir);
      const win = createWindow();
      if (info.firstRun) {
        win.once('show', async () => {
          const r = await dialog.showMessageBox(win, {
            type: 'info',
            title: 'Welcome to BillBook',
            message: 'Your admin login has been created',
            detail: `Username: ${info.firstRun!.username}\nOne-time password: ${info.firstRun!.password}\n\nYou will be asked to choose a new password after signing in. Note this password down now — it is shown only once.`,
            buttons: ['Copy password', 'OK'],
            defaultId: 1,
          });
          if (r.response === 0) clipboard.writeText(info.firstRun!.password);
        });
      }
    } catch (err) {
      dialog.showErrorBox('BillBook could not start', err instanceof Error ? err.message : String(err));
      app.exit(1);
    }
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (e) => {
    if (shuttingDown) return;
    shuttingDown = true;
    e.preventDefault();
    shutdown().finally(() => app.exit(0));
  });
}
