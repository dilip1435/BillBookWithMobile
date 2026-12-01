import path from 'node:path';
import { Router } from 'express';
import type { Db } from '../db/connection.ts';
import type { Config } from '../config.ts';
import { createBackup, isBackupName, listBackups } from '../services/backup.ts';
import { badRequest, notFound } from '../lib/errors.ts';
import fs from 'node:fs';

export function backupRoutes(db: Db, cfg: Config) {
  const r = Router();

  r.get('/backups', (_req, res) => {
    res.json({ backups: listBackups(cfg) });
  });

  r.post('/backups', (_req, res) => {
    res.status(201).json({ backup: createBackup(db, cfg) });
  });

  r.get('/backups/:file', (req, res) => {
    const file = String(req.params.file);
    if (!isBackupName(file)) throw badRequest('Invalid backup name'); // also blocks path traversal
    const full = path.join(cfg.backupDir, file);
    if (!fs.existsSync(full)) throw notFound('Backup');
    res.download(full, file);
  });

  return r;
}
