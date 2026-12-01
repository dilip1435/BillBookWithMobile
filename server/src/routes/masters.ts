import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import type { Db } from '../db/core.ts';
import type { Config } from '../config.ts';
import { badRequest, notFound } from '../lib/errors.ts';
import { parse } from '../middleware/http.ts';
import { clientSchema, companySchema, productSchema } from '../schemas.ts';
import * as masters from '../services/masters.ts';

const idParam = (v: unknown) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw badRequest('Invalid id');
  return n;
};

/** Detects real image types from magic bytes; the client-supplied mimetype is not trusted. */
function sniffImage(buf: Buffer): 'png' | 'jpg' | null {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  return null;
}

export function masterRoutes(db: Db, cfg: Config) {
  const r = Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024, files: 1 } });
  const sigPath = (file: string) => path.join(cfg.uploadDir, path.basename(file));

  r.get('/meta', (_req, res) => { res.json(masters.meta()); });

  // ---- Company profile (singleton) ----
  r.get('/company', (_req, res) => { res.json({ company: masters.getCompany(db) }); });
  r.put('/company', (req, res) => { res.json({ company: masters.saveCompany(db, parse(companySchema, req.body)) }); });

  r.post('/company/signature', upload.single('signature'), (req, res) => {
    if (!req.file) throw badRequest('Attach an image in the "signature" field');
    const ext = sniffImage(req.file.buffer);
    if (!ext) throw badRequest('Signature must be a PNG or JPEG image');
    if (!masters.getCompany(db)) throw badRequest('Save the company profile first');

    fs.mkdirSync(cfg.uploadDir, { recursive: true });
    const file = `signature-${crypto.randomBytes(8).toString('hex')}.${ext}`;
    fs.writeFileSync(sigPath(file), req.file.buffer);
    const { previous } = masters.setSignatureFile(db, file);
    if (previous) fs.rmSync(sigPath(previous), { force: true });
    res.json({ signature_file: file });
  });

  r.get('/company/signature', (_req, res) => {
    const file = masters.getSignatureFile(db);
    if (!file) throw notFound('Signature');
    res.sendFile(sigPath(file), { headers: { 'Cache-Control': 'private, no-cache' } });
  });

  r.delete('/company/signature', (_req, res) => {
    const { previous } = masters.setSignatureFile(db, null);
    if (previous) fs.rmSync(sigPath(previous), { force: true });
    res.status(204).end();
  });

  // ---- Clients ----
  r.get('/clients', (req, res) => {
    res.json({ clients: masters.listClients(db, String(req.query.q ?? ''), req.query.include_inactive === 'true') });
  });
  r.get('/clients/:id', (req, res) => { res.json({ client: masters.getClient(db, idParam(req.params.id)) }); });
  r.post('/clients', (req, res) => { res.status(201).json({ client: masters.createClient(db, parse(clientSchema, req.body)) }); });
  r.put('/clients/:id', (req, res) => { res.json({ client: masters.updateClient(db, idParam(req.params.id), parse(clientSchema, req.body)) }); });
  r.delete('/clients/:id', (req, res) => { masters.deleteClient(db, idParam(req.params.id)); res.status(204).end(); });

  // ---- Products ----
  r.get('/products', (req, res) => {
    res.json({ products: masters.listProducts(db, String(req.query.q ?? ''), req.query.include_inactive === 'true') });
  });
  r.post('/products', (req, res) => { res.status(201).json({ product: masters.createProduct(db, parse(productSchema, req.body)) }); });
  r.put('/products/:id', (req, res) => { res.json({ product: masters.updateProduct(db, idParam(req.params.id), parse(productSchema, req.body)) }); });
  r.delete('/products/:id', (req, res) => { masters.deleteProduct(db, idParam(req.params.id)); res.status(204).end(); });

  return r;
}
