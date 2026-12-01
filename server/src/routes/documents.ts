import { Router } from 'express';
import type { Db } from '../db/connection.ts';
import type { PdfService } from '../services/pdf.ts';
import {
  convertQuotationToInvoice, createDocument, getDocument, listDocuments, peekNextDocNumber, setDocumentStatus, updateDocument,
} from '../services/documents.ts';
import { badRequest } from '../lib/errors.ts';
import { parse } from '../middleware/http.ts';
import { convertSchema, documentSchema, listQuerySchema, statusSchema } from '../schemas.ts';
import type { CopyLabel } from '../templates/document.html.ts';

const COPIES: Record<string, CopyLabel> = {
  original: 'ORIGINAL FOR RECIPIENT',
  duplicate: 'DUPLICATE FOR TRANSPORTER',
  triplicate: 'TRIPLICATE FOR SUPPLIER',
};
const idParam = (v: unknown) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw badRequest('Invalid id');
  return n;
};
const copyParam = (v: unknown): CopyLabel => COPIES[String(v ?? 'original')] ?? (() => { throw badRequest('copy must be original|duplicate|triplicate'); })();

export function documentRoutes(db: Db, pdf: PdfService) {
  const r = Router();

  r.get('/documents', (req, res) => {
    const q = parse(listQuerySchema, req.query);
    res.json(listDocuments(db, {
      type: q.type, status: q.status, q: q.q, from: q.from, to: q.to, clientId: q.client_id, page: q.page, pageSize: q.page_size,
    }));
  });

  r.get('/documents/next-number', (req, res) => {
    const type = parse(listQuerySchema.pick({ type: true }).required(), req.query).type;
    res.json({ doc_number: peekNextDocNumber(db, type) });
  });

  r.post('/documents', (req, res) => {
    res.status(201).json({ document: createDocument(db, parse(documentSchema, req.body)) });
  });

  r.get('/documents/:id', (req, res) => {
    res.json({ document: getDocument(db, idParam(req.params.id)) });
  });

  r.put('/documents/:id', (req, res) => {
    res.json({ document: updateDocument(db, idParam(req.params.id), parse(documentSchema, req.body)) });
  });

  r.patch('/documents/:id/status', (req, res) => {
    res.json({ document: setDocumentStatus(db, idParam(req.params.id), parse(statusSchema, req.body).status) });
  });

  r.post('/documents/:id/convert', (req, res) => {
    const body = parse(convertSchema, req.body);
    const invoice = convertQuotationToInvoice(db, idParam(req.params.id), body);
    res.status(201).json({ document: invoice, quotation: getDocument(db, invoice.source_quotation_id) });
  });

  r.get('/documents/:id/preview', (req, res) => {
    const doc = getDocument(db, idParam(req.params.id));
    res.type('html').send(pdf.html(doc, copyParam(req.query.copy)));
  });

  r.get('/documents/:id/pdf', async (req, res) => {
    const doc = getDocument(db, idParam(req.params.id));
    const bytes = await pdf.render(doc, copyParam(req.query.copy));
    const name = `${doc.doc_number}.pdf`.replace(/[^\w.-]/g, '_');
    res
      .set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${name}"`,
        'Cache-Control': 'private, no-store',
      })
      .send(Buffer.from(bytes));
  });

  return r;
}
