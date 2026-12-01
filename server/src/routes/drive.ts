import { Router } from 'express';
import { z } from 'zod';
import type { DriveService } from '../services/drive.ts';
import { parse } from '../middleware/http.ts';
import { badRequest } from '../lib/errors.ts';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const credentialsSchema = z.object({
  client_id: z.string().trim().min(10).max(300).regex(/^[\w.-]+\.apps\.googleusercontent\.com$/, 'Client ID should end with .apps.googleusercontent.com'),
  client_secret: z.string().trim().min(8).max(300),
});
const settingsSchema = z.object({ auto_sync: z.boolean().optional(), keep_remote: z.number().int().min(1).max(365).optional(), live_sync: z.boolean().optional() });
const cycleSchema = z.object({ reason: z.enum(['login', 'manual']).default('manual') });
const resolveSchema = z.object({ choice: z.enum(['local', 'drive']) });

/** Browser lands here after the Google consent screen. It carries no session cookie (SameSite=Strict blocks it on a
 *  cross-site redirect), so it is authorised solely by the one-time `state` created for a logged-in admin. */
export function driveCallbackRoute(drive: DriveService) {
  const r = Router();
  r.get('/drive/callback', async (req, res) => {
    const page = (title: string, msg: string, ok: boolean) =>
      res.status(ok ? 200 : 400).type('html').send(
        `<!doctype html><meta charset="utf-8"><title>BillBook</title><body style="font-family:system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem">` +
          `<h2 style="color:${ok ? '#059669' : '#dc2626'}">${esc(title)}</h2><p>${esc(msg)}</p><p>You can close this tab and return to BillBook.</p>`,
      );
    try {
      await drive.completeConnect(String(req.query.state ?? ''), req.query.code ? String(req.query.code) : undefined, req.query.error ? String(req.query.error) : undefined);
      page('Google Drive connected', 'BillBook can now upload database backups to your Google Drive.', true);
    } catch (e) {
      page('Could not connect Google Drive', e instanceof Error ? e.message : 'Unknown error', false);
    }
  });
  return r;
}

export function driveRoutes(drive: DriveService) {
  const r = Router();

  r.get('/drive/status', (_req, res) => { res.json(drive.status()); });

  r.put('/drive/credentials', (req, res) => {
    const c = parse(credentialsSchema, req.body);
    drive.saveCredentials(c.client_id, c.client_secret);
    res.json(drive.status());
  });

  r.put('/drive/settings', (req, res) => {
    drive.setSettings(parse(settingsSchema, req.body));
    res.json(drive.status());
  });

  r.post('/drive/connect', (req, res) => {
    const host = req.headers.host;
    if (!host) throw badRequest('Missing Host header');
    res.json({ auth_url: drive.beginConnect(host) });
  });

  r.post('/drive/sync', async (_req, res) => {
    const { backup, remote } = await drive.syncNow();
    res.status(201).json({ backup, remote, status: drive.status() });
  });

  // Live sync: compare Drive / this PC / last-synced state, then pull, push, or report a conflict.
  r.post('/drive/sync-cycle', async (req, res) => {
    const { reason } = parse(cycleSchema, req.body ?? {});
    res.json({ result: await drive.cycle(reason), status: drive.status() });
  });

  r.post('/drive/resolve', async (req, res) => {
    const { choice } = parse(resolveSchema, req.body);
    res.json({ result: await drive.resolve(choice), status: drive.status() });
  });

  r.get('/drive/files', async (_req, res) => {
    res.json({ files: await drive.listRemote(20) });
  });

  r.post('/drive/disconnect', async (_req, res) => {
    await drive.disconnect();
    res.json(drive.status());
  });

  return r;
}
