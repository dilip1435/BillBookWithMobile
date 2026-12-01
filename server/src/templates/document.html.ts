import { formatINR } from '../../../shared/money.ts';
import { stateName } from '../../../shared/gstin.ts';

type Row = Record<string, any>;
export type CopyLabel = 'ORIGINAL FOR RECIPIENT' | 'DUPLICATE FOR TRANSPORTER' | 'TRIPLICATE FOR SUPPLIER';

const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const pct = (bp: number) => `${(bp / 100).toFixed(2).replace(/\.?0+$/, '')}%`;
const qty = (milli: number) => (milli / 1000).toString();
const money = (paise: number) => formatINR(paise);
const fmtDate = (iso: string | null) => (iso ? iso.split('-').reverse().join('/') : '-');
const line = (label: string, value: string) => (value ? `<div><b>${label}:</b> ${esc(value)}</div>` : '');

function party(title: string, p: Row, placeOfSupply?: string) {
  return `<div class="party">
    <div class="sec-title">${title}</div>
    <div class="name">${esc(p.name)}</div>
    <div class="addr">${esc(p.address)}</div>
    ${line('GSTIN', p.gstin)}${line('PAN', p.pan)}${line('Mobile', p.mobile)}
    ${placeOfSupply ? line('Place of Supply', placeOfSupply) : ''}
  </div>`;
}

/** Self-contained HTML (inline CSS, no network) so Chromium renders it deterministically. */
export function renderDocumentHtml(doc: Row, opts: { copyLabel: CopyLabel; signatureDataUri?: string | null }): string {
  const isInvoice = doc.doc_type === 'TAX_INVOICE';
  const title = isInvoice ? 'TAX INVOICE' : 'QUOTATION';
  const inter = !!doc.is_inter_state;
  const s = doc.seller as Row;
  const pos = `${stateName(doc.place_of_supply_state_code)} (${doc.place_of_supply_state_code})`;

  const itemRows = (doc.items as Row[])
    .map(
      (it) => `<tr>
        <td class="c">${it.line_no}</td>
        <td>${esc(it.description)}</td>
        <td class="c">${esc(it.hsn_sac)}</td>
        <td class="r">${qty(it.qty_milli)} ${esc(it.unit)}</td>
        <td class="r">${money(it.rate_paise)}</td>
        <td class="r">${money(it.amount_paise)}</td>
      </tr>`,
    )
    .join('');

  const taxRows = (inter
    ? [['IGST', doc.igst_paise]]
    : [['CGST', doc.cgst_paise], ['SGST', doc.sgst_paise]]
  )
    .map(([l, v]) => `<tr class="sum"><td colspan="5" class="r">${l}</td><td class="r">${money(v as number)}</td></tr>`)
    .join('');
  const roundOff = doc.round_off_paise
    ? `<tr class="sum"><td colspan="5" class="r">Round Off</td><td class="r">${doc.round_off_paise < 0 ? '-' : ''}${money(Math.abs(doc.round_off_paise))}</td></tr>`
    : '';

  const hsnHead = inter
    ? `<tr><th rowspan="2">HSN/SAC</th><th rowspan="2">Taxable Value</th><th colspan="2">IGST</th><th rowspan="2">Total Tax Amount</th></tr>
       <tr><th>Rate</th><th>Amount</th></tr>`
    : `<tr><th rowspan="2">HSN/SAC</th><th rowspan="2">Taxable Value</th><th colspan="2">CGST</th><th colspan="2">SGST</th><th rowspan="2">Total Tax Amount</th></tr>
       <tr><th>Rate</th><th>Amount</th><th>Rate</th><th>Amount</th></tr>`;
  const hsnBody = (doc.tax_summary as Row[])
    .map((t) =>
      inter
        ? `<tr><td class="c">${esc(t.hsn_sac)}</td><td class="r">${money(t.taxable_paise)}</td><td class="c">${pct(t.gst_rate_bp)}</td><td class="r">${money(t.igst_paise)}</td><td class="r">${money(t.total_tax_paise)}</td></tr>`
        : `<tr><td class="c">${esc(t.hsn_sac)}</td><td class="r">${money(t.taxable_paise)}</td><td class="c">${pct(t.gst_rate_bp / 2)}</td><td class="r">${money(t.cgst_paise)}</td><td class="c">${pct(t.gst_rate_bp / 2)}</td><td class="r">${money(t.sgst_paise)}</td><td class="r">${money(t.total_tax_paise)}</td></tr>`,
    )
    .join('');
  const hsnTotal = inter
    ? `<tr class="tot"><td class="c">Total</td><td class="r">${money(doc.subtotal_paise)}</td><td></td><td class="r">${money(doc.igst_paise)}</td><td class="r">${money(doc.total_tax_paise)}</td></tr>`
    : `<tr class="tot"><td class="c">Total</td><td class="r">${money(doc.subtotal_paise)}</td><td></td><td class="r">${money(doc.cgst_paise)}</td><td></td><td class="r">${money(doc.sgst_paise)}</td><td class="r">${money(doc.total_tax_paise)}</td></tr>`;

  const bank = [
    ['Account Name', s.bank_account_name], ['Bank', s.bank_name], ['Account No', s.bank_account_no], ['IFSC', s.bank_ifsc],
  ]
    .map(([l, v]) => line(l, v))
    .join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(doc.doc_number)}</title>
<style>
  @page { size: A4; margin: 8mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body { font: 9.5pt/1.35 Arial, Helvetica, sans-serif; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .sheet { border: 1px solid #000; min-height: 280mm; display: flex; flex-direction: column; }
  .sheet > * { flex: none; }
  .sheet > .grow { flex: 1 1 auto; display: flex; flex-direction: column; }
  .top { display: flex; justify-content: space-between; align-items: center; padding: 6px 8px; border-bottom: 1px solid #000; }
  .badge { font-size: 14pt; font-weight: 700; letter-spacing: 1px; border: 1.5px solid #000; padding: 2px 12px; }
  .copy { font-size: 8.5pt; font-weight: 700; }
  .row { display: flex; border-bottom: 1px solid #000; }
  .row > div { padding: 6px 8px; }
  .row > div + div { border-left: 1px solid #000; }
  .seller { flex: 1.4; } .meta { flex: 1; padding: 0 !important; }
  .seller .biz { font-size: 13pt; font-weight: 700; }
  .addr { white-space: pre-line; }
  .meta table { width: 100%; height: 100%; border-collapse: collapse; }
  .meta td { padding: 4px 8px; border-bottom: 1px solid #000; } .meta tr:last-child td { border-bottom: 0; }
  .meta td:first-child { font-weight: 700; width: 42%; border-right: 1px solid #000; }
  .party { flex: 1; } .sec-title { font-weight: 700; font-size: 8.5pt; color: #444; margin-bottom: 2px; }
  .party .name { font-weight: 700; }
  table.items { width: 100%; border-collapse: collapse; flex: 1 1 auto; height: 100%; }
  table.items th { border-bottom: 1px solid #000; background: #f0f0f0; padding: 4px 6px; font-size: 8.5pt; }
  table.items thead { display: table-header-group; }
  table.items td { padding: 3px 6px; vertical-align: top; }
  table.items th + th, table.items td + td { border-left: 1px solid #000; }
  table.items tr.fill td { height: 100%; padding: 0; }
  table.items tr.sum td { border-top: 1px solid #000; background: #fafafa; }
  table.items tr.sum td[colspan] { border-left: 0; }
  table.items tr.grand td { border-top: 1.5px solid #000; font-weight: 700; background: #f0f0f0; font-size: 10.5pt; }
  table.items tr { break-inside: avoid; }
  .c { text-align: center; } .r { text-align: right; }
  .w-sno { width: 9mm; } .w-hsn { width: 20mm; } .w-qty { width: 24mm; } .w-rate { width: 26mm; } .w-amt { width: 30mm; }
  table.hsn { width: 100%; border-collapse: collapse; border-top: 1px solid #000; font-size: 8.5pt; break-inside: avoid; }
  table.hsn th, table.hsn td { border: 1px solid #000; padding: 2px 5px; }
  table.hsn th { background: #f0f0f0; } table.hsn tr.tot td { font-weight: 700; }
  table.hsn { border-left: 0; border-right: 0; border-bottom: 0; }
  table.hsn tr > :first-child { border-left: 0; } table.hsn tr > :last-child { border-right: 0; }
  .words { border-top: 1px solid #000; padding: 6px 8px; font-weight: 700; background: #f7f7f7; break-inside: avoid; }
  .foot { display: flex; border-top: 1px solid #000; break-inside: avoid; min-height: 38mm; }
  .foot > div { flex: 1; padding: 6px 8px; } .foot > div + div { border-left: 1px solid #000; }
  .foot .terms { flex: 1.3; white-space: pre-line; font-size: 8.5pt; }
  .foot .sign { display: flex; flex-direction: column; align-items: flex-end; text-align: right; }
  .sign .img { flex: 1; display: flex; align-items: center; justify-content: center; width: 100%; }
  .sign img { max-height: 22mm; max-width: 100%; }
  .notes { border-top: 1px solid #000; padding: 5px 8px; white-space: pre-line; font-size: 8.5pt; }
</style></head>
<body><div class="sheet">
  <div class="top"><span class="badge">${title}</span><span class="copy">${esc(opts.copyLabel)}</span></div>

  <div class="row">
    <div class="seller">
      <div class="biz">${esc(s.business_name)}</div>
      <div class="addr">${esc(s.address)}</div>
      ${line('GSTIN', s.gstin)}${line('PAN', s.pan)}${line('Mobile', s.mobile)}${line('Email', s.email)}
    </div>
    <div class="meta"><table>
      <tr><td>${isInvoice ? 'Invoice No' : 'Quotation No'}</td><td>${esc(doc.doc_number)}</td></tr>
      <tr><td>${isInvoice ? 'Invoice Date' : 'Date'}</td><td>${fmtDate(doc.issue_date)}</td></tr>
      <tr><td>${isInvoice ? 'Due Date' : 'Valid Until'}</td><td>${fmtDate(doc.due_date)}</td></tr>
    </table></div>
  </div>

  <div class="row">${party('BILL TO', doc.bill_to, pos)}${party('SHIP TO', doc.ship_to)}</div>

  <div class="grow">
    <table class="items">
      <thead><tr><th class="w-sno">S.NO.</th><th>ITEMS</th><th class="w-hsn">HSN</th><th class="w-qty">QTY.</th><th class="w-rate">RATE</th><th class="w-amt">AMOUNT</th></tr></thead>
      <tbody>
        ${itemRows}
        <tr class="fill"><td></td><td></td><td></td><td></td><td></td><td></td></tr>
        <tr class="sum"><td colspan="5" class="r">Subtotal</td><td class="r">${money(doc.subtotal_paise)}</td></tr>
        ${taxRows}${roundOff}
        <tr class="grand"><td colspan="5" class="r">TOTAL</td><td class="r">₹ ${money(doc.grand_total_paise)}</td></tr>
      </tbody>
    </table>
  </div>

  <table class="hsn"><thead>${hsnHead}</thead><tbody>${hsnBody}${hsnTotal}</tbody></table>
  <div class="words">Total Amount (in words): ${esc(doc.amount_in_words)}</div>
  ${doc.notes ? `<div class="notes"><b>Notes:</b> ${esc(doc.notes)}</div>` : ''}
  <div class="foot">
    <div><div class="sec-title">BANK DETAILS</div>${bank}</div>
    <div class="terms"><div class="sec-title">TERMS AND CONDITIONS</div>${esc(doc.terms)}</div>
    <div class="sign">
      <div>For <b>${esc(s.business_name)}</b></div>
      <div class="img">${opts.signatureDataUri ? `<img src="${opts.signatureDataUri}" alt="">` : ''}</div>
      <div><b>Authorized Signatory</b></div>
    </div>
  </div>
</div></body></html>`;
}
