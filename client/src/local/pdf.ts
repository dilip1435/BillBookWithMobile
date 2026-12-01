import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { formatINR } from '../../../shared/money.ts';
import { stateName } from '../../../shared/gstin.ts';

type Row = Record<string, any>;
export interface PdfOptions {
  copyLabel: string;
  signature?: { bytes: Uint8Array; type: 'png' | 'jpg' } | null;
}

// A4 portrait in points; everything is laid out top-down and converted to PDF's bottom-up coordinates on draw.
const PW = 595.28;
const PH = 841.89;
const M = 22; // page margin
const W = PW - 2 * M;
const BLACK = rgb(0, 0, 0);
const GREY = rgb(0.94, 0.94, 0.94);
const LIGHT = rgb(0.97, 0.97, 0.97);
const DIM = rgb(0.35, 0.35, 0.35);

const fmtDate = (iso: string | null) => (iso ? iso.split('-').reverse().join('/') : '-');
const pct = (bp: number) => `${+(bp / 100).toFixed(2)}%`;
const money = (paise: number) => formatINR(paise);
const qtyText = (milli: number) => String(milli / 1000);

const REPLACE: Record<string, string> = { '₹': 'Rs.', '‘': "'", '’': "'", '“': '"', '”': '"', '…': '...', '\u00a0': ' ', '\t': ' ' };

/**
 * Builds the A4 GST invoice / quotation as a real PDF (vector text, small file) without a browser engine, so it works
 * offline inside the Android app. Standard PDF fonts only: characters outside Western Latin print as "?".
 */
export async function renderDocumentPdf(doc: Row, opts: PdfOptions): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(String(doc.doc_number));
  pdf.setCreator('BillBook');
  const reg = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const supported = new Set<number>([...reg.getCharacterSet(), ...bold.getCharacterSet()]);
  const clean = (s: unknown) => [...String(s ?? '')].map((ch) => (ch === '\n' ? ch : REPLACE[ch] ?? (supported.has(ch.codePointAt(0)!) ? ch : '?'))).join('');
  const sig = opts.signature ? (opts.signature.type === 'png' ? await pdf.embedPng(opts.signature.bytes) : await pdf.embedJpg(opts.signature.bytes)) : null;

  const isInvoice = doc.doc_type === 'TAX_INVOICE';
  const inter = !!doc.is_inter_state;
  const s = doc.seller as Row;
  let page!: PDFPage;
  let y = 0; // distance from the top of the page

  const Y = (top: number) => PH - top;
  const wid = (t: string, size: number, b = false) => (b ? bold : reg).widthOfTextAtSize(t, size);

  /** Wrap text into lines that fit maxW (hard-breaks on \n and over-long words). */
  function wrap(text: unknown, size: number, maxW: number, b = false): string[] {
    const out: string[] = [];
    for (const para of clean(text).split('\n')) {
      let line = '';
      for (const word of para.split(' ')) {
        let w = word;
        while (wid(w, size, b) > maxW && w.length > 1) { // a single word wider than the column
          let cut = w.length - 1;
          while (cut > 1 && wid(w.slice(0, cut), size, b) > maxW) cut--;
          if (line) { out.push(line); line = ''; }
          out.push(w.slice(0, cut));
          w = w.slice(cut);
        }
        const next = line ? `${line} ${w}` : w;
        if (wid(next, size, b) <= maxW) line = next;
        else { out.push(line); line = w; }
      }
      out.push(line);
    }
    return out;
  }

  function text(t: unknown, x: number, top: number, o: { size?: number; bold?: boolean; align?: 'l' | 'r' | 'c'; w?: number; color?: ReturnType<typeof rgb> } = {}) {
    const size = o.size ?? 9;
    const str = clean(t);
    const tw = wid(str, size, o.bold);
    const dx = o.align === 'r' ? (o.w ?? 0) - tw : o.align === 'c' ? ((o.w ?? 0) - tw) / 2 : 0;
    page.drawText(str, { x: x + dx, y: Y(top + size), size, font: o.bold ? bold : reg, color: o.color ?? BLACK });
  }
  const line = (x1: number, t1: number, x2: number, t2: number, thickness = 0.7) =>
    page.drawLine({ start: { x: x1, y: Y(t1) }, end: { x: x2, y: Y(t2) }, thickness, color: BLACK });
  const rect = (x: number, top: number, w: number, h: number, fill?: ReturnType<typeof rgb>, border = true) =>
    page.drawRectangle({ x, y: Y(top + h), width: w, height: h, color: fill, borderColor: border ? BLACK : undefined, borderWidth: border ? 0.8 : 0 });

  /** Block of wrapped lines; returns the height used. */
  function lines(rows: { t: string; bold?: boolean; size?: number; color?: ReturnType<typeof rgb> }[], x: number, top: number, maxW: number, lead = 1.3): number {
    let cy = top;
    for (const r of rows) {
      const size = r.size ?? 9;
      for (const l of wrap(r.t, size, maxW, r.bold)) {
        text(l, x, cy, { size, bold: r.bold, color: r.color });
        cy += size * lead;
      }
    }
    return cy - top;
  }
  const kv = (label: string, value: unknown) => (String(value ?? '').trim() ? [{ t: `${label}: ${value}` }] : []);

  function newPage() {
    page = pdf.addPage([PW, PH]);
    y = M;
  }

  // ------------------------------------------------------------------ first page header
  newPage();
  const top0 = y;
  // title bar
  const title = isInvoice ? 'TAX INVOICE' : 'QUOTATION';
  rect(M + 8, y + 6, wid(title, 15, true) + 24, 22);
  text(title, M + 20, y + 11, { size: 15, bold: true });
  text(opts.copyLabel, M, y + 14, { size: 8.5, bold: true, align: 'r', w: W - 8 });
  y += 34;
  line(M, y, M + W, y);

  // seller + meta
  const sellerW = W * 0.6;
  const sellerRows = [
    { t: s.business_name, bold: true, size: 12 },
    { t: s.address },
    ...kv('GSTIN', s.gstin), ...kv('PAN', s.pan), ...kv('Mobile', s.mobile), ...kv('Email', s.email),
  ];
  const measure = (rows: Parameters<typeof lines>[0], maxW: number) => rows.reduce((h, r) => h + wrap(r.t, r.size ?? 9, maxW, r.bold).length * (r.size ?? 9) * 1.3, 0);
  const metaRows: [string, string][] = [
    [isInvoice ? 'Invoice No' : 'Quotation No', doc.doc_number],
    [isInvoice ? 'Invoice Date' : 'Date', fmtDate(doc.issue_date)],
    [isInvoice ? 'Due Date' : 'Valid Until', fmtDate(doc.due_date)],
  ];
  const headH = Math.max(measure(sellerRows, sellerW - 16) + 12, metaRows.length * 20);
  lines(sellerRows, M + 8, y + 6, sellerW - 16);
  line(M + sellerW, y, M + sellerW, y + headH);
  const metaW = W - sellerW;
  const rh = headH / metaRows.length;
  metaRows.forEach(([k, v], i) => {
    const ry = y + i * rh;
    if (i) line(M + sellerW, ry, M + W, ry);
    text(k, M + sellerW + 8, ry + rh / 2 - 4.5, { bold: true });
    text(v, M + sellerW + metaW * 0.42 + 6, ry + rh / 2 - 4.5);
    line(M + sellerW + metaW * 0.42, ry, M + sellerW + metaW * 0.42, ry + rh);
  });
  y += headH;
  line(M, y, M + W, y);

  // bill to / ship to
  const half = W / 2;
  const party = (title: string, p: Row, pos?: string) => [
    { t: title, size: 8, bold: true, color: DIM }, { t: p.name, bold: true }, { t: p.address },
    ...kv('GSTIN', p.gstin), ...kv('PAN', p.pan), ...kv('Mobile', p.mobile), ...(pos ? kv('Place of Supply', pos) : []),
  ];
  const billRows = party('BILL TO', doc.bill_to, `${stateName(doc.place_of_supply_state_code)} (${doc.place_of_supply_state_code})`);
  const shipRows = party('SHIP TO', doc.ship_to);
  const partyH = Math.max(measure(billRows, half - 16), measure(shipRows, half - 16)) + 12;
  lines(billRows, M + 8, y + 6, half - 16);
  lines(shipRows, M + half + 8, y + 6, half - 16);
  line(M + half, y, M + half, y + partyH);
  y += partyH;
  line(M, y, M + W, y);

  // ------------------------------------------------------------------ items table
  const cols = { sno: 28, hsn: 52, qty: 62, rate: 68, amt: 76 };
  const descW = W - cols.sno - cols.hsn - cols.qty - cols.rate - cols.amt;
  const xs = [M, M + cols.sno, M + cols.sno + descW, M + cols.sno + descW + cols.hsn, M + cols.sno + descW + cols.hsn + cols.qty, M + cols.sno + descW + cols.hsn + cols.qty + cols.rate, M + W];
  const headers = ['S.NO.', 'ITEMS', 'HSN', 'QTY.', 'RATE', 'AMOUNT'];

  const totalRows: [string, string, boolean?][] = [
    ['Subtotal', money(doc.subtotal_paise)],
    ...(inter ? ([['IGST', money(doc.igst_paise)]] as [string, string][]) : ([['CGST', money(doc.cgst_paise)], ['SGST', money(doc.sgst_paise)]] as [string, string][])),
    ...(doc.round_off_paise ? ([['Round Off', `${doc.round_off_paise < 0 ? '-' : ''}${money(Math.abs(doc.round_off_paise))}`]] as [string, string][]) : []),
    ['TOTAL', `Rs. ${money(doc.grand_total_paise)}`, true],
  ];
  const TOT_H = 17;
  const hsnRows = doc.tax_summary as Row[];
  const HSN_ROW = 15;
  const hsnH = 30 + hsnRows.length * HSN_ROW + HSN_ROW;
  const WORDS_H = 24;
  const notes = String(doc.notes ?? '').trim();
  const notesH = notes ? wrap(`Notes: ${notes}`, 8.5, W - 16).length * 11 + 10 : 0;
  const termLines = wrap(doc.terms, 8, W * 0.34 - 16);
  const bank = [{ t: 'BANK DETAILS', size: 8, bold: true, color: DIM }, ...kv('Account Name', s.bank_account_name), ...kv('Bank', s.bank_name), ...kv('Account No', s.bank_account_no), ...kv('IFSC', s.bank_ifsc)];
  const FOOT_H = Math.max(105, measure(bank, W * 0.3 - 16) + 14, termLines.length * 10.4 + 24);
  const bottomH = totalRows.length * TOT_H + hsnH + WORDS_H + notesH + FOOT_H;
  const LIMIT = PH - M; // bottom edge of the frame

  function itemsHeader() {
    rect(M, y, W, 18, GREY, false);
    headers.forEach((h, i) => text(h, xs[i], y + 5, { size: 8.5, bold: true, align: 'c', w: xs[i + 1] - xs[i] }));
    line(M, y + 18, M + W, y + 18);
    y += 18;
  }
  const frame = (fromTop: number) => { // outer border, drawn per page
    rect(M, fromTop, W, LIMIT - fromTop, undefined, true);
  };
  const columnLines = (fromTop: number, toTop: number) => xs.slice(1, -1).forEach((x) => line(x, fromTop, x, toTop, 0.6));

  itemsHeader();
  let tableTop = y;
  const items = doc.items as Row[];
  for (const it of items) {
    const dl = wrap(it.description, 9, descW - 10);
    const h = Math.max(dl.length * 11.5, 11.5) + 6;
    if (y + h > LIMIT - 4) { // continue on a new page
      columnLines(tableTop, LIMIT);
      frame(top0);
      newPage();
      text(`${doc.doc_number} (continued)`, M + 8, y + 4, { bold: true, size: 10 });
      y += 22;
      line(M, y, M + W, y);
      itemsHeader();
      tableTop = y;
    }
    text(it.line_no, xs[0], y + 3, { align: 'c', w: cols.sno });
    dl.forEach((l, i) => text(l, xs[1] + 5, y + 3 + i * 11.5));
    text(it.hsn_sac, xs[2], y + 3, { align: 'c', w: cols.hsn });
    text(`${qtyText(it.qty_milli)} ${it.unit}`, xs[3], y + 3, { align: 'r', w: cols.qty - 5 });
    text(money(it.rate_paise), xs[4], y + 3, { align: 'r', w: cols.rate - 5 });
    text(money(it.amount_paise), xs[5], y + 3, { align: 'r', w: cols.amt - 5 });
    y += h;
  }

  // bottom blocks: need bottomH; if they don't fit under the items, they go on a fresh page
  let bottomTop = LIMIT - bottomH;
  if (y > bottomTop) {
    columnLines(tableTop, LIMIT);
    frame(top0);
    newPage();
    text(`${doc.doc_number} (continued)`, M + 8, y + 4, { bold: true, size: 10 });
    y += 22;
    line(M, y, M + W, y);
    tableTop = y;
    bottomTop = Math.max(y, LIMIT - bottomH);
  }
  columnLines(tableTop, bottomTop); // the items table stretches down to the totals, like the HTML version
  let by = bottomTop;
  line(M, by, M + W, by);
  for (const [label, val, grand] of totalRows) {
    if (grand) rect(M, by, W, TOT_H, GREY, false);
    line(M, by, M + W, by, grand ? 1.1 : 0.6);
    if (grand) {
      // The grand total includes "Rs." and is wider than the amount column, so it spans the full row.
      text(label, M + 8, by + 4.5, { bold: true, size: 10.5 });
      text(val, M, by + 4.5, { bold: true, align: 'r', w: W - 5, size: 10.5 });
    } else {
      text(label, M, by + 4.5, { align: 'r', w: xs[5] - M - 8, size: 9 });
      text(val, xs[5], by + 4.5, { align: 'r', w: cols.amt - 5, size: 9 });
      line(xs[5], by, xs[5], by + TOT_H, 0.6);
    }
    by += TOT_H;
  }

  // HSN/SAC breakdown
  const hsnTop = by;
  line(M, by, M + W, by, 1);
  const hc = inter ? [0.22, 0.26, 0.14, 0.18, 0.2] : [0.14, 0.2, 0.1, 0.14, 0.1, 0.14, 0.18];
  const hx = [M]; hc.forEach((f) => hx.push(hx[hx.length - 1] + W * f));
  rect(M, by, W, 30, GREY, false);
  const head2 = inter ? ['HSN/SAC', 'Taxable Value', 'IGST', 'Total Tax Amount'] : ['HSN/SAC', 'Taxable Value', 'CGST', 'SGST', 'Total Tax Amount'];
  const spans = inter ? [[0, 1], [1, 2], [2, 4], [4, 5]] : [[0, 1], [1, 2], [2, 4], [4, 6], [6, 7]];
  head2.forEach((h, i) => text(h, hx[spans[i][0]], by + (i < 2 || i === head2.length - 1 ? 10 : 3), { size: 8, bold: true, align: 'c', w: hx[spans[i][1]] - hx[spans[i][0]] }));
  const sub = inter ? ['Rate', 'Amount'] : ['Rate', 'Amount', 'Rate', 'Amount'];
  sub.forEach((h, i) => text(h, hx[2 + i], by + 17, { size: 8, bold: true, align: 'c', w: hx[3 + i] - hx[2 + i] }));
  by += 30;
  line(M, by, M + W, by, 0.6);
  const cell = (t: string, i: number, ry: number, bld = false) => text(t, hx[i], ry + 3.5, { size: 8.5, bold: bld, align: i === 0 || t.endsWith('%') ? 'c' : 'r', w: hx[i + 1] - hx[i] - (i === 0 || t.endsWith('%') ? 0 : 5) });
  for (const t of hsnRows) {
    inter
      ? [t.hsn_sac, money(t.taxable_paise), pct(t.gst_rate_bp), money(t.igst_paise), money(t.total_tax_paise)].forEach((v, i) => cell(String(v), i, by))
      : [t.hsn_sac, money(t.taxable_paise), pct(t.gst_rate_bp / 2), money(t.cgst_paise), pct(t.gst_rate_bp / 2), money(t.sgst_paise), money(t.total_tax_paise)].forEach((v, i) => cell(String(v), i, by));
    by += HSN_ROW;
    line(M, by, M + W, by, 0.4);
  }
  (inter
    ? ['Total', money(doc.subtotal_paise), '', money(doc.igst_paise), money(doc.total_tax_paise)]
    : ['Total', money(doc.subtotal_paise), '', money(doc.cgst_paise), '', money(doc.sgst_paise), money(doc.total_tax_paise)]
  ).forEach((v, i) => v && cell(v, i, by, true));
  by += HSN_ROW;
  hx.slice(1, -1).forEach((x) => line(x, hsnTop, x, by, 0.5));

  // amount in words
  line(M, by, M + W, by, 1);
  rect(M, by, W, WORDS_H, LIGHT, false);
  text(`Total Amount (in words): ${doc.amount_in_words}`, M + 8, by + 7, { bold: true, size: 9 });
  by += WORDS_H;
  if (notes) {
    line(M, by, M + W, by);
    lines([{ t: `Notes: ${notes}`, size: 8.5 }], M + 8, by + 5, W - 16, 1.25);
    by += notesH;
  }

  // footer: bank | terms | signatory
  line(M, by, M + W, by, 1);
  const c1 = W * 0.3;
  const c2 = W * 0.36;
  line(M + c1, by, M + c1, LIMIT);
  line(M + c1 + c2, by, M + c1 + c2, LIMIT);
  lines(bank, M + 8, by + 7, c1 - 16);
  text('TERMS AND CONDITIONS', M + c1 + 8, by + 7, { size: 8, bold: true, color: DIM });
  termLines.forEach((l, i) => text(l, M + c1 + 8, by + 20 + i * 10.4, { size: 8 }));
  const sx = M + c1 + c2;
  const sw = W - c1 - c2;
  text(`For ${s.business_name}`, sx, by + 7, { size: 9, align: 'r', w: sw - 8 });
  if (sig) {
    const k = Math.min((sw - 24) / sig.width, 52 / sig.height, 1.2);
    page.drawImage(sig, { x: sx + (sw - sig.width * k) / 2, y: Y(by + 24 + sig.height * k), width: sig.width * k, height: sig.height * k });
  }
  text('Authorized Signatory', sx, LIMIT - 18, { bold: true, align: 'r', w: sw - 8 });
  frame(top0);

  return pdf.save();
}
