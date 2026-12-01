import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import type { Config } from './config.ts';
import type { Db } from './db/connection.ts';
import { createAuth, resolveJwtSecret } from './services/auth.ts';
import { createAccountService } from './services/account.ts';
import { createSmtpMailer, createSmtpStore } from './services/smtpStore.ts';
import type { Mailer } from './services/otp.ts';
import { accountRoutes } from './routes/account.ts';
import { createPdfService, type HtmlToPdf } from './services/pdf.ts';
import { authRoutes } from './routes/auth.ts';
import { masterRoutes } from './routes/masters.ts';
import { documentRoutes } from './routes/documents.ts';
import { backupRoutes } from './routes/backups.ts';
import { reportRoutes } from './routes/reports.ts';
import { createDriveService } from './services/drive.ts';
import { driveCallbackRoute, driveRoutes } from './routes/drive.ts';
import { errorHandler, requireAuth, sameOriginOnly } from './middleware/http.ts';

export function createApp(db: Db, cfg: Config, opts: { pdfRenderer?: HtmlToPdf; mailer?: Mailer } = {}) {
  const app = express();
  const auth = createAuth(db, cfg);
  const pdf = createPdfService(cfg, opts.pdfRenderer);
  const drive = createDriveService(cfg, db);
  const smtp = createSmtpStore(cfg, resolveJwtSecret(cfg));
  const account = createAccountService(db, auth, smtp, opts.mailer ?? createSmtpMailer(smtp));

  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use(helmet({ contentSecurityPolicy: false })); // CSP is set by the SPA host; this API serves JSON/PDF
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use('/api', sameOriginOnly);
  // Any successful write schedules a (debounced) push of the latest data to Google Drive, when live sync is on.
  app.use('/api', (req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.path.startsWith('/drive') && !req.path.startsWith('/auth')) {
      res.on('finish', () => { if (res.statusCode < 400) drive.scheduleChange(); });
    }
    next();
  });

  app.get('/api/health', (_req, res) => { res.json({ ok: true }); });
  app.use('/api/auth', authRoutes(auth, cfg, account, () => { drive.flush().catch(() => {}); }));
  app.use('/api', driveCallbackRoute(drive)); // public by design: authorised by the one-time OAuth state

  const guarded = express.Router();
  guarded.use(requireAuth(auth));
  guarded.use(accountRoutes(account));
  guarded.use(masterRoutes(db, cfg));
  guarded.use(documentRoutes(db, pdf));
  guarded.use(backupRoutes(db, cfg));
  guarded.use(reportRoutes(db));
  guarded.use(driveRoutes(drive));
  app.use('/api', guarded);
  app.use('/api', (_req, res) => { res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such endpoint' } }); });

  // Production: serve the built React app and fall back to index.html for client-side routes.
  if (fs.existsSync(cfg.clientDist)) {
    app.use(express.static(cfg.clientDist));
    app.get(/^(?!\/api\/).*/, (_req, res) => { res.sendFile(path.join(cfg.clientDist, 'index.html')); });
  }

  app.use(errorHandler);
  return { app, pdf, auth, drive };
}
