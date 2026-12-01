import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDate, pct, todayISO } from '../api.ts';
import { stateLabel, useMeta } from '../hooks.ts';
import type { Doc, DocStatus } from '../types.ts';
import { Button, Card, ErrorMsg, Field, Input, Modal, PageHeader, Select, Spinner, StatusBadge } from '../components/ui.tsx';
import { formatINR } from '../../../shared/money.ts';
import { IS_LOCAL, IS_NATIVE, deliverFile, type DeliverMode } from '../platform.ts';

const EDITABLE: DocStatus[] = ['OPEN', 'ACCEPTED', 'REJECTED', 'ISSUED'];

/** A4 preview. The A4 sheet keeps its width and scrolls sideways on a phone; Open/Share PDF is the better view there. */
function Preview({ id, copy }: { id: number; copy: string }) {
  const html = useQuery({
    queryKey: ['preview', id, copy],
    enabled: IS_LOCAL,
    gcTime: 0,
    queryFn: async () => (await api<{ html: string }>('GET', `/documents/${id}/preview?copy=${copy}`)).html,
  });
  if (IS_LOCAL && html.isLoading) return <Spinner />;
  if (IS_LOCAL && html.isError) return <ErrorMsg error={html.error} />;
  return (
    <div className="overflow-x-auto">
      <iframe
        title="Preview"
        {...(IS_LOCAL ? { srcDoc: html.data } : { src: `/api/documents/${id}/preview?copy=${copy}` })}
        className="h-[1120px] w-full min-w-[800px] rounded border bg-white"
      />
    </div>
  );
}

export default function DocumentView() {
  const id = Number(useParams().id);
  const nav = useNavigate();
  const qc = useQueryClient();
  const meta = useMeta();
  const [copy, setCopy] = useState('original');
  const [showPreview, setShowPreview] = useState(true);
  const [converting, setConverting] = useState(false);
  const [convDate, setConvDate] = useState(todayISO());
  const [convDue, setConvDue] = useState('');
  const [convNumber, setConvNumber] = useState<string | null>(null);
  const nextInv = useQuery({
    queryKey: ['next-number', 'TAX_INVOICE'],
    enabled: converting,
    gcTime: 0,
    queryFn: async () => (await api<{ doc_number: string }>('GET', '/documents/next-number?type=TAX_INVOICE')).doc_number,
  });
  const convShown = convNumber ?? nextInv.data ?? '';

  const q = useQuery({ queryKey: ['document', id], queryFn: async () => (await api<{ document: Doc }>('GET', `/documents/${id}`)).document });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['document'] });
    qc.invalidateQueries({ queryKey: ['documents'] });
  };
  const setStatus = useMutation({
    mutationFn: (status: DocStatus) => api('PATCH', `/documents/${id}/status`, { status }),
    onSuccess: refresh,
  });
  const convert = useMutation({
    mutationFn: () => {
      const typed = convShown.trim();
      return api<{ document: Doc }>('POST', `/documents/${id}/convert`, {
        issue_date: convDate, due_date: convDue || null, doc_number: typed && typed !== nextInv.data ? typed : undefined,
      });
    },
    onSuccess: ({ document }) => { refresh(); setConverting(false); setConvNumber(null); nav(`/documents/${document.id}`); },
  });

  const makePdf = useMutation({
    mutationFn: async (mode: DeliverMode) => {
      const { documentPdf } = await import('../local/runtime.ts');
      const bytes = await documentPdf(id, copy);
      await deliverFile(`${(q.data?.doc_number ?? `document-${id}`).replace(/[^\w.-]+/g, '_')}.pdf`, bytes, 'application/pdf', mode);
    },
  });

  if (q.isLoading) return <Spinner />;
  if (q.isError || !q.data) return <ErrorMsg error={q.error} />;
  const d = q.data;
  const isInvoice = d.doc_type === 'TAX_INVOICE';
  const inter = !!d.is_inter_state;
  const confirmStatus = (s: DocStatus, msg?: string) => (!msg || confirm(msg)) && setStatus.mutate(s);

  return (
    <div className="max-w-6xl space-y-4">
      <PageHeader title={`${isInvoice ? 'Tax Invoice' : 'Quotation'} ${d.doc_number}`}>
        <Link to={isInvoice ? '/invoices' : '/quotations'}><Button variant="secondary">← Back</Button></Link>
        {EDITABLE.includes(d.status) && <Link to={`/documents/${d.id}/edit`}><Button variant="secondary">Edit</Button></Link>}
        {!isInvoice && ['OPEN', 'ACCEPTED'].includes(d.status) && <Button onClick={() => setConverting(true)}>Convert to Invoice</Button>}
      </PageHeader>
      <ErrorMsg error={setStatus.error ?? makePdf.error} />

      <Card>
        <div className="flex flex-wrap items-center gap-x-8 gap-y-2 text-sm">
          <div><div className="text-xs text-slate-500">Status</div><StatusBadge status={d.status} /></div>
          <div><div className="text-xs text-slate-500">Date</div>{fmtDate(d.issue_date)}</div>
          <div><div className="text-xs text-slate-500">{isInvoice ? 'Due' : 'Valid until'}</div>{fmtDate(d.due_date)}</div>
          <div><div className="text-xs text-slate-500">Place of supply</div>{stateLabel(meta.data, d.place_of_supply_state_code)} ({inter ? 'IGST' : 'CGST+SGST'})</div>
          <div><div className="text-xs text-slate-500">Total</div><b>₹ {formatINR(d.grand_total_paise)}</b></div>
          {d.source_quotation_id && <div><div className="text-xs text-slate-500">From quotation</div><Link className="text-indigo-600 underline" to={`/documents/${d.source_quotation_id}`}>{d.source_quotation_number}</Link></div>}
          {d.converted_invoice_id && <div><div className="text-xs text-slate-500">Converted to</div><Link className="text-indigo-600 underline" to={`/documents/${d.converted_invoice_id}`}>View invoice</Link></div>}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t pt-3">
          <Select value={copy} onChange={(e) => setCopy(e.target.value)} className="w-56">
            <option value="original">Original for recipient</option>
            <option value="duplicate">Duplicate for transporter</option>
            <option value="triplicate">Triplicate for supplier</option>
          </Select>
          {IS_LOCAL ? (
            <Button onClick={() => makePdf.mutate(IS_NATIVE ? 'share' : 'open')} disabled={makePdf.isPending}>{makePdf.isPending ? 'Preparing…' : IS_NATIVE ? 'Share / save PDF' : 'Open PDF'}</Button>
          ) : (
            <>
              <a href={`/api/documents/${d.id}/pdf?copy=${copy}`} target="_blank" rel="noreferrer"><Button>Open PDF</Button></a>
              <a href={`/api/documents/${d.id}/pdf?copy=${copy}&download=1`}><Button variant="secondary">Download PDF</Button></a>
            </>
          )}
          {IS_LOCAL && !IS_NATIVE && <Button variant="secondary" onClick={() => makePdf.mutate('download')} disabled={makePdf.isPending}>Download PDF</Button>}
          <div className="ml-auto flex gap-2">
            {d.status === 'OPEN' && <><Button variant="secondary" onClick={() => confirmStatus('ACCEPTED')}>Mark accepted</Button><Button variant="secondary" onClick={() => confirmStatus('REJECTED', 'Mark this quotation as rejected?')}>Mark rejected</Button></>}
            {(d.status === 'ACCEPTED' || d.status === 'REJECTED') && <Button variant="secondary" onClick={() => confirmStatus('OPEN')}>Reopen</Button>}
            {d.status === 'ISSUED' && <Button onClick={() => confirmStatus('PAID')}>Mark paid</Button>}
            {d.status === 'PAID' && <Button variant="secondary" onClick={() => confirmStatus('ISSUED')}>Mark unpaid</Button>}
            {isInvoice && (d.status === 'ISSUED' || d.status === 'PAID') && (
              <Button variant="danger" onClick={() => confirmStatus('CANCELLED', `Cancel ${d.doc_number}? This cannot be undone. The number stays used.`)}>Cancel invoice</Button>
            )}
          </div>
        </div>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Bill to"><Party p={d.bill_to} /></Card>
        <Card title="Ship to"><Party p={d.ship_to} /></Card>
      </div>

      <Card title="Items" className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase text-slate-500">
            <tr><th className="pb-2">#</th><th className="pb-2">Item</th><th className="pb-2">HSN</th><th className="pb-2 text-right">Qty</th><th className="pb-2 text-right">Rate</th><th className="pb-2 text-right">GST</th><th className="pb-2 text-right">Amount</th></tr>
          </thead>
          <tbody>
            {d.items.map((it) => (
              <tr key={it.id} className="border-t border-slate-100">
                <td className="py-1.5">{it.line_no}</td><td className="whitespace-pre-line">{it.description}</td><td>{it.hsn_sac}</td>
                <td className="text-right">{it.qty_milli / 1000} {it.unit}</td><td className="text-right tabular-nums">{formatINR(it.rate_paise)}</td>
                <td className="text-right">{pct(it.gst_rate_bp)}</td><td className="text-right tabular-nums">{formatINR(it.amount_paise)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot className="text-sm">
            <Tot label="Subtotal" v={d.subtotal_paise} />
            {inter ? <Tot label="IGST" v={d.igst_paise} /> : <><Tot label="CGST" v={d.cgst_paise} /><Tot label="SGST" v={d.sgst_paise} /></>}
            {d.round_off_paise !== 0 && <Tot label="Round off" v={d.round_off_paise} />}
            <Tot label="Total" v={d.grand_total_paise} bold />
          </tfoot>
        </table>
        <p className="mt-2 text-sm font-medium">{d.amount_in_words}</p>
      </Card>

      <Card title="Document preview" actions={<Button variant="ghost" onClick={() => setShowPreview(!showPreview)}>{showPreview ? 'Hide' : 'Show'}</Button>}>
        {showPreview && <Preview id={d.id} copy={copy} />}
      </Card>

      {converting && (
        <Modal title={`Convert ${d.doc_number} to Tax Invoice`} onClose={() => setConverting(false)}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Invoice number" className="sm:col-span-2" hint="Auto-assigned — you can type your own">
              <Input value={convShown} onChange={(e) => setConvNumber(e.target.value)} maxLength={16} pattern="[A-Za-z0-9][A-Za-z0-9\/\-]{0,15}" title='Up to 16 characters: letters, digits, "/" and "-"' />
            </Field>
            <Field label="Invoice date *"><Input type="date" value={convDate} onChange={(e) => setConvDate(e.target.value)} /></Field>
            <Field label="Due date"><Input type="date" value={convDue} min={convDate} onChange={(e) => setConvDue(e.target.value)} /></Field>
            <p className="text-xs text-slate-500 sm:col-span-2">A new invoice number is assigned and this quotation is marked CONVERTED. This cannot be repeated.</p>
            <div className="sm:col-span-2"><ErrorMsg error={convert.error} /></div>
            <div className="flex justify-end gap-2 sm:col-span-2">
              <Button variant="secondary" onClick={() => setConverting(false)}>Cancel</Button>
              <Button onClick={() => convert.mutate()} disabled={convert.isPending || !convDate}>{convert.isPending ? 'Converting…' : 'Create invoice'}</Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

function Party({ p }: { p: Doc['bill_to'] }) {
  return (
    <div className="text-sm">
      <div className="font-semibold">{p.name}</div>
      <div className="whitespace-pre-line text-slate-600">{p.address}</div>
      {p.gstin && <div>GSTIN: {p.gstin}</div>}
      {p.pan && <div>PAN: {p.pan}</div>}
      {p.mobile && <div>Mobile: {p.mobile}</div>}
    </div>
  );
}

const Tot = ({ label, v, bold }: { label: string; v: number; bold?: boolean }) => (
  <tr className={`border-t border-slate-100 ${bold ? 'font-bold' : ''}`}>
    <td colSpan={6} className="py-1.5 text-right">{label}</td>
    <td className="text-right tabular-nums">{v < 0 ? '-' : ''}{formatINR(Math.abs(v))}</td>
  </tr>
);
