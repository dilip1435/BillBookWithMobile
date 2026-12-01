import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, pct, todayISO } from '../api.ts';
import { stateLabel, useCompany, useMeta } from '../hooks.ts';
import type { Client, Doc, DocType, Product } from '../types.ts';
import { Button, Card, ErrorMsg, Field, Input, PageHeader, Select, Spinner, Textarea } from '../components/ui.tsx';
import { computeTotals } from '../../../shared/gst.ts';
import { formatINR, lineAmountPaise, qtyToMilli, rupeesToPaise } from '../../../shared/money.ts';
import { amountInWords } from '../../../shared/numberToWords.ts';

interface Row {
  key: number;
  product_id: number | null;
  description: string;
  hsn_sac: string;
  unit: string;
  qty: string;
  rate: string; // rupees as typed
  gst_rate_bp: number;
}

let keySeq = 1;
const blankRow = (): Row => ({ key: keySeq++, product_id: null, description: '', hsn_sac: '', unit: 'PCS', qty: '1', rate: '', gst_rate_bp: 1800 });

/** Lenient parse for the live preview; strict validation happens on save. */
function parseRow(r: Row) {
  let qtyMilli = 0;
  let ratePaise = 0;
  let ok = true;
  try { qtyMilli = qtyToMilli(Number(r.qty)); if (!(qtyMilli > 0)) ok = false; } catch { ok = false; }
  try { ratePaise = rupeesToPaise(r.rate || '0'); } catch { ok = false; }
  return { qtyMilli: ok ? qtyMilli : 0, ratePaise: ok ? ratePaise : 0, ok };
}

export default function DocumentEditor({ type: newType }: { type?: DocType }) {
  const { id } = useParams();
  const editId = id ? Number(id) : null;
  const nav = useNavigate();
  const qc = useQueryClient();
  const meta = useMeta();
  const company = useCompany();
  const clients = useQuery({ queryKey: ['clients', 'all'], queryFn: async () => (await api<{ clients: Client[] }>('GET', '/clients?include_inactive=true')).clients });
  const products = useQuery({ queryKey: ['products', 'active'], queryFn: async () => (await api<{ products: Product[] }>('GET', '/products')).products });
  const existing = useQuery({
    queryKey: ['document', editId],
    enabled: editId !== null,
    queryFn: async () => (await api<{ document: Doc }>('GET', `/documents/${editId}`)).document,
  });

  const [docType, setDocType] = useState<DocType>(newType ?? 'TAX_INVOICE');
  const [docNumber, setDocNumber] = useState<string | null>(null); // null = untouched, follow the suggestion / current number
  const next = useQuery({
    queryKey: ['next-number', docType],
    enabled: editId === null,
    gcTime: 0,
    queryFn: async () => (await api<{ doc_number: string }>('GET', `/documents/next-number?type=${docType}`)).doc_number,
  });
  const baselineNumber = editId !== null ? existing.data?.doc_number ?? '' : next.data ?? '';
  const shownNumber = docNumber ?? baselineNumber;
  const [clientId, setClientId] = useState<number | ''>('');
  const [issueDate, setIssueDate] = useState(todayISO());
  const [dueDate, setDueDate] = useState('');
  const [pos, setPos] = useState('');
  const [rows, setRows] = useState<Row[]>([blankRow()]);
  const [notes, setNotes] = useState('');
  const [terms, setTerms] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const seeded = useRef(false);

  // Seed the form once: from the document being edited, or from company defaults for a new one.
  useEffect(() => {
    if (seeded.current) return;
    if (editId !== null) {
      const d = existing.data;
      if (!d) return;
      seeded.current = true;
      setDocType(d.doc_type);
      setClientId(d.client_id);
      setIssueDate(d.issue_date);
      setDueDate(d.due_date ?? '');
      setPos(d.place_of_supply_state_code);
      setNotes(d.notes);
      setTerms(d.terms);
      setRows(d.items.map((it) => ({
        key: keySeq++, product_id: it.product_id, description: it.description, hsn_sac: it.hsn_sac, unit: it.unit,
        qty: String(it.qty_milli / 1000), rate: (it.rate_paise / 100).toFixed(2), gst_rate_bp: it.gst_rate_bp,
      })));
    } else if (company.isSuccess) {
      seeded.current = true;
      setTerms(company.data?.default_terms ?? '');
    }
  }, [editId, existing.data, company.isSuccess, company.data]);

  const sellerState = company.data?.state_code ?? '';
  const client = clients.data?.find((c) => c.id === clientId);

  const calc = useMemo(() => {
    if (!sellerState || !pos) return null;
    try {
      return computeTotals(
        rows.map((r) => ({ ...parseRow(r), gstRateBp: r.gst_rate_bp, hsnSac: r.hsn_sac })).map(({ qtyMilli, ratePaise, gstRateBp, hsnSac }) => ({ qtyMilli, ratePaise, gstRateBp, hsnSac })),
        sellerState,
        pos,
      );
    } catch { return null; }
  }, [rows, sellerState, pos]);

  const setRow = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const pickProduct = (key: number, pid: string) => {
    const p = products.data?.find((x) => x.id === Number(pid));
    if (!p) return setRow(key, { product_id: null });
    setRow(key, {
      product_id: p.id, description: p.description ? `${p.name} – ${p.description}` : p.name, hsn_sac: p.hsn_sac, unit: p.unit,
      rate: (p.default_rate_paise / 100).toFixed(2), gst_rate_bp: p.gst_rate_bp,
    });
  };
  const pickClient = (v: string) => {
    const c = clients.data?.find((x) => x.id === Number(v));
    setClientId(c ? c.id : '');
    if (c) setPos(c.state_code);
  };

  const save = useMutation({
    mutationFn: async () => {
      const items = rows.map((r, i) => {
        const p = parseRow(r);
        if (!r.description.trim()) throw new Error(`Line ${i + 1}: description is required`);
        if (!p.ok) throw new Error(`Line ${i + 1}: check quantity (max 3 decimals, > 0) and rate (max 2 decimals)`);
        return { product_id: r.product_id, description: r.description.trim(), hsn_sac: r.hsn_sac, unit: r.unit || 'PCS', qty: Number(r.qty), rate_paise: p.ratePaise, gst_rate_bp: r.gst_rate_bp };
      });
      if (!clientId) throw new Error('Select a client');
      const typed = shownNumber.trim();
      // Only send the number when the user changed it; otherwise the server assigns/keeps it.
      const body = { doc_type: docType, doc_number: typed && typed !== baselineNumber ? typed : undefined, client_id: clientId, issue_date: issueDate, due_date: dueDate || null, place_of_supply_state_code: pos, notes, terms, items };
      return editId !== null
        ? api<{ document: Doc }>('PUT', `/documents/${editId}`, body)
        : api<{ document: Doc }>('POST', '/documents', body);
    },
    onSuccess: ({ document }) => {
      qc.invalidateQueries({ queryKey: ['documents'] });
      qc.invalidateQueries({ queryKey: ['document', document.id] });
      nav(`/documents/${document.id}`);
    },
  });

  if (company.isLoading || clients.isLoading || products.isLoading || (editId !== null && existing.isLoading)) return <Spinner />;
  if (!company.data) {
    return <Card><p className="text-sm">Please set up the <Link className="text-indigo-600 underline" to="/company">Company Profile</Link> first.</p></Card>;
  }
  if (clients.data?.length === 0) {
    return <Card><p className="text-sm">Add a client first on the <Link className="text-indigo-600 underline" to="/clients">Clients</Link> page.</p></Card>;
  }

  const isInvoice = docType === 'TAX_INVOICE';
  const rates = (cur: number) => (meta.data?.gst_rates_bp.includes(cur) ? meta.data.gst_rates_bp : [...(meta.data?.gst_rates_bp ?? []), cur].sort((a, b) => a - b));

  return (
    <form onSubmit={(e) => { e.preventDefault(); setFormError(null); save.mutate(); }} className="max-w-6xl space-y-4">
      <PageHeader title={`${editId ? 'Edit' : 'New'} ${isInvoice ? 'Tax Invoice' : 'Quotation'}${existing.data ? ` ${existing.data.doc_number}` : ''}`}>
        <Button variant="secondary" onClick={() => nav(-1)}>Cancel</Button>
        <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
      </PageHeader>
      <ErrorMsg error={save.error ?? (formError ? new Error(formError) : null)} />

      <Card title="Details">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={isInvoice ? 'Invoice number' : 'Quotation number'} hint={editId === null ? 'Auto-assigned — you can type your own' : 'Editable — must be unique'}>
            <Input
              value={shownNumber}
              onChange={(e) => setDocNumber(e.target.value)}
              maxLength={16}
              pattern="[A-Za-z0-9][A-Za-z0-9\/\-]{0,15}"
              title='Up to 16 characters: letters, digits, "/" and "-"'
              placeholder={next.isLoading ? 'Loading…' : ''}
              required
            />
          </Field>
          <Field label="Client *" className="lg:col-span-2">
            <Select value={clientId} onChange={(e) => pickClient(e.target.value)} required>
              <option value="">Select client…</option>
              {clients.data?.filter((c) => c.is_active || c.id === clientId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </Field>
          <Field label="Place of supply *" hint={calc ? (calc.isInterState ? 'Inter-state → IGST' : 'Intra-state → CGST + SGST') : undefined}>
            <Select value={pos} onChange={(e) => setPos(e.target.value)} required>
              <option value="">Select state…</option>
              {meta.data?.states.map((s) => <option key={s.code} value={s.code}>{s.code} – {s.name}</option>)}
            </Select>
          </Field>
          <Field label="Seller state"><Input value={`${sellerState} – ${stateLabel(meta.data, sellerState)}`} disabled /></Field>
          <Field label={isInvoice ? 'Invoice date *' : 'Quotation date *'}><Input type="date" value={issueDate} onChange={(e) => setIssueDate(e.target.value)} required /></Field>
          <Field label={isInvoice ? 'Due date' : 'Valid until'}><Input type="date" value={dueDate} min={issueDate} onChange={(e) => setDueDate(e.target.value)} /></Field>
          {client && (
            <div className="text-xs text-slate-500 sm:col-span-2">
              <div className="whitespace-pre-line">{client.billing_address}</div>
              <div>{client.gstin && `GSTIN ${client.gstin}`}</div>
            </div>
          )}
        </div>
      </Card>

      <Card title="Line items">
        <div>
          <div className={`hidden gap-2 pb-2 text-xs font-medium uppercase text-slate-500 ${LINE_GRID} lg:grid`}>
            <span>#</span><span>Catalog</span><span>Item / description</span><span>HSN/SAC</span><span>Qty</span><span>Unit</span><span>Rate (₹)</span><span>GST</span><span className="text-right">Amount</span><span />
          </div>
          <div className="space-y-3 lg:space-y-1">
            {rows.map((r, i) => {
              const p = parseRow(r);
              return (
                <div key={r.key} className={`grid grid-cols-2 gap-2 rounded-md border border-slate-200 p-3 lg:items-start lg:rounded-none lg:border-0 lg:p-0 ${LINE_GRID}`}>
                  <div className="col-span-2 flex items-center justify-between text-sm text-slate-400 lg:col-span-1 lg:block lg:pt-2">
                    <span>#{i + 1}</span>
                    {rows.length > 1 && <button type="button" className="px-2 text-lg text-red-500 lg:hidden" aria-label="Remove line" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}>×</button>}
                  </div>
                  <Cell label="Catalog" className="col-span-2 lg:col-span-1">
                    <Select value={r.product_id ?? ''} onChange={(e) => pickProduct(r.key, e.target.value)}>
                      <option value="">Custom…</option>
                      {products.data?.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                    </Select>
                  </Cell>
                  <Cell label="Item / description" className="col-span-2 lg:col-span-1"><Textarea rows={1} value={r.description} onChange={(e) => setRow(r.key, { description: e.target.value })} required /></Cell>
                  <Cell label="HSN/SAC"><Input value={r.hsn_sac} inputMode="numeric" maxLength={8} onChange={(e) => setRow(r.key, { hsn_sac: e.target.value.replace(/\D/g, '') })} /></Cell>
                  <Cell label="Qty"><Input value={r.qty} inputMode="decimal" className={p.qtyMilli === 0 ? 'border-red-400' : ''} onChange={(e) => setRow(r.key, { qty: e.target.value })} /></Cell>
                  <Cell label="Unit"><Input list="units" value={r.unit} onChange={(e) => setRow(r.key, { unit: e.target.value.toUpperCase() })} /></Cell>
                  <Cell label="Rate (₹)"><Input value={r.rate} inputMode="decimal" placeholder="0.00" onChange={(e) => setRow(r.key, { rate: e.target.value })} /></Cell>
                  <Cell label="GST">
                    <Select value={r.gst_rate_bp} onChange={(e) => setRow(r.key, { gst_rate_bp: Number(e.target.value) })}>
                      {rates(r.gst_rate_bp).map((b) => <option key={b} value={b}>{pct(b)}</option>)}
                    </Select>
                  </Cell>
                  <div className="flex items-center justify-between self-center text-sm lg:block lg:pt-2 lg:text-right">
                    <span className="text-xs font-medium text-slate-600 lg:hidden">Amount</span>
                    <span className="tabular-nums">{formatINR(lineAmountPaise(p.qtyMilli, p.ratePaise))}</span>
                  </div>
                  <div className="hidden lg:block lg:pt-1">{rows.length > 1 && <button type="button" className="text-lg text-red-500" aria-label="Remove line" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}>×</button>}</div>
                </div>
              );
            })}
          </div>
          <datalist id="units">{meta.data?.units.map((u) => <option key={u} value={u} />)}</datalist>
        </div>
        <Button variant="secondary" className="mt-3" onClick={() => setRows((rs) => [...rs, blankRow()])}>+ Add line</Button>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-4">
          <Card title="Notes"><Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional note shown on the document" /></Card>
          <Card title="Terms & conditions"><Textarea rows={4} value={terms} onChange={(e) => setTerms(e.target.value)} /></Card>
        </div>

        <Card title="Totals (live)">
          {calc ? (
            <div className="space-y-1 text-sm">
              <TotalRow label="Subtotal" v={calc.subtotalPaise} />
              {calc.isInterState
                ? <TotalRow label="IGST" v={calc.igstPaise} />
                : <><TotalRow label="CGST" v={calc.cgstPaise} /><TotalRow label="SGST" v={calc.sgstPaise} /></>}
              {calc.roundOffPaise !== 0 && <TotalRow label="Round off" v={calc.roundOffPaise} />}
              <div className="flex justify-between border-t pt-2 text-base font-bold"><span>Total</span><span className="tabular-nums">₹ {formatINR(calc.grandTotalPaise)}</span></div>
              <p className="pt-1 text-xs text-slate-500">{amountInWords(calc.grandTotalPaise)}</p>
              {calc.taxSummary.length > 0 && (
                <table className="mt-3 w-full text-xs">
                  <thead className="text-left text-slate-500"><tr><th>HSN/SAC</th><th className="text-right">Taxable</th><th className="text-right">Tax</th></tr></thead>
                  <tbody>{calc.taxSummary.map((t) => (
                    <tr key={`${t.hsnSac}|${t.gstRateBp}`}><td>{t.hsnSac || '—'} @ {pct(t.gstRateBp)}</td><td className="text-right tabular-nums">{formatINR(t.taxablePaise)}</td><td className="text-right tabular-nums">{formatINR(t.totalTaxPaise)}</td></tr>
                  ))}</tbody>
                </table>
              )}
            </div>
          ) : <p className="text-sm text-slate-400">Choose a client / place of supply to see totals.</p>}
        </Card>
      </div>
    </form>
  );
}

const LINE_GRID = 'lg:grid-cols-[2rem_9rem_minmax(10rem,1fr)_5.5rem_5rem_5rem_6.5rem_5.5rem_6.5rem_1.5rem]';

/** One cell of a line item: labelled on phones, header-labelled on wide screens. */
const Cell = ({ label, className = '', children }: { label: string; className?: string; children: ReactNode }) => (
  <label className={`block ${className}`}>
    <span className="mb-1 block text-xs font-medium text-slate-600 lg:hidden">{label}</span>
    {children}
  </label>
);

const TotalRow = ({ label, v }: { label: string; v: number }) => (
  <div className="flex justify-between"><span className="text-slate-600">{label}</span><span className="tabular-nums">{v < 0 ? '-' : ''}{formatINR(Math.abs(v))}</span></div>
);
