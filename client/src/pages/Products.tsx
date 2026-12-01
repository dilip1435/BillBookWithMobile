import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, pct } from '../api.ts';
import { useMeta } from '../hooks.ts';
import type { Product } from '../types.ts';
import { Button, Card, ErrorMsg, Field, Input, Modal, PageHeader, Select, Spinner, Textarea } from '../components/ui.tsx';
import { formatINR, rupeesToPaise } from '../../../shared/money.ts';

function ProductForm({ product, onClose }: { product: Product | null; onClose: () => void }) {
  const qc = useQueryClient();
  const meta = useMeta();
  const [f, setF] = useState({
    name: product?.name ?? '',
    description: product?.description ?? '',
    hsn_sac: product?.hsn_sac ?? '',
    unit: product?.unit ?? 'PCS',
    rate: product ? (product.default_rate_paise / 100).toFixed(2) : '',
    gst_rate_bp: product?.gst_rate_bp ?? 1800,
    is_active: product ? !!product.is_active : true,
  });
  const [localError, setLocalError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => {
      const body = { name: f.name, description: f.description, hsn_sac: f.hsn_sac, unit: f.unit, default_rate_paise: rupeesToPaise(f.rate || '0'), gst_rate_bp: f.gst_rate_bp, is_active: f.is_active };
      return product ? api('PUT', `/products/${product.id}`, body) : api('POST', '/products', body);
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['products'] }); onClose(); },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    setLocalError(null);
    try { rupeesToPaise(f.rate || '0'); } catch { return setLocalError('Rate must be a number with at most 2 decimals'); }
    save.mutate();
  }

  return (
    <Modal title={product ? 'Edit item' : 'Add item'} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
        <Field label="Item name *" className="sm:col-span-2"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required autoFocus /></Field>
        <Field label="Description" className="sm:col-span-2"><Textarea rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        <Field label="HSN / SAC" hint="4 to 8 digits"><Input value={f.hsn_sac} inputMode="numeric" maxLength={8} onChange={(e) => setF({ ...f, hsn_sac: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Unit">
          <Input list="units" value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value.toUpperCase() })} required />
          <datalist id="units">{meta.data?.units.map((u) => <option key={u} value={u} />)}</datalist>
        </Field>
        <Field label="Default rate (₹)"><Input value={f.rate} inputMode="decimal" placeholder="0.00" onChange={(e) => setF({ ...f, rate: e.target.value })} /></Field>
        <Field label="GST slab">
          <Select value={f.gst_rate_bp} onChange={(e) => setF({ ...f, gst_rate_bp: Number(e.target.value) })}>
            {meta.data?.gst_rates_bp.map((r) => <option key={r} value={r}>{pct(r)}</option>)}
          </Select>
        </Field>
        {product && <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={f.is_active} onChange={(e) => setF({ ...f, is_active: e.target.checked })} /> Active</label>}
        <div className="sm:col-span-2"><ErrorMsg error={localError ? new Error(localError) : save.error} /></div>
        <div className="flex justify-end gap-2 sm:col-span-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
        </div>
      </form>
    </Modal>
  );
}

export default function Products() {
  const qc = useQueryClient();
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<Product | 'new' | null>(null);
  const list = useQuery({
    queryKey: ['products', q],
    queryFn: async () => (await api<{ products: Product[] }>('GET', `/products?include_inactive=true&q=${encodeURIComponent(q)}`)).products,
  });
  const del = useMutation({
    mutationFn: (id: number) => api('DELETE', `/products/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['products'] }),
  });

  return (
    <>
      <PageHeader title="Products & Services">
        <Input placeholder="Search name or HSN…" value={q} onChange={(e) => setQ(e.target.value)} className="w-64" />
        <Button onClick={() => setEditing('new')}>+ Add item</Button>
      </PageHeader>
      <ErrorMsg error={del.error} />
      <Card className="mt-3 !p-0">
        {list.isLoading ? <Spinner /> : (
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs uppercase text-slate-500">
              <tr><th className="px-4 py-2">Item</th><th className="px-4 py-2">HSN/SAC</th><th className="px-4 py-2">Unit</th><th className="px-4 py-2 text-right">Rate (₹)</th><th className="px-4 py-2 text-right">GST</th><th className="px-4 py-2" /></tr>
            </thead>
            <tbody>
              {list.data?.map((p) => (
                <tr key={p.id} className="border-t border-slate-100">
                  <td className="px-4 py-2 font-medium">{p.name}{!p.is_active && <span className="ml-2 rounded bg-slate-200 px-1.5 text-xs text-slate-600">inactive</span>}</td>
                  <td className="px-4 py-2 font-mono text-xs">{p.hsn_sac || '—'}</td>
                  <td className="px-4 py-2">{p.unit}</td>
                  <td className="px-4 py-2 text-right">{formatINR(p.default_rate_paise)}</td>
                  <td className="px-4 py-2 text-right">{pct(p.gst_rate_bp)}</td>
                  <td className="px-4 py-2 text-right">
                    <Button variant="ghost" onClick={() => setEditing(p)}>Edit</Button>
                    <Button variant="ghost" className="!text-red-600" onClick={() => confirm(`Delete ${p.name}? Existing documents are not affected.`) && del.mutate(p.id)}>Delete</Button>
                  </td>
                </tr>
              ))}
              {list.data?.length === 0 && <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-400">No items yet.</td></tr>}
            </tbody>
          </table>
        )}
      </Card>
      {editing && <ProductForm product={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </>
  );
}
