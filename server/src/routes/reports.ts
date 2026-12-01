import { Router } from 'express';
import type { Db } from '../db/connection.ts';
import { isValidFy } from '../../../shared/fy.ts';
import { overview } from '../services/reports.ts';
import { badRequest } from '../lib/errors.ts';

export function reportRoutes(db: Db) {
  const r = Router();

  // GET /reports/overview?fy=2025-26  (fy optional -> current financial year)
  r.get('/reports/overview', (req, res) => {
    const fy = req.query.fy === undefined ? undefined : String(req.query.fy);
    if (fy !== undefined && !isValidFy(fy)) throw badRequest('fy must look like 2025-26');
    res.json(overview(db, fy));
  });

  return r;
}
