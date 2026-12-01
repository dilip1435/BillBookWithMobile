import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api.ts';
import { stateLabel, useMeta } from '../hooks.ts';
import type { Client } from '../types.ts';
import { Button, Card, ErrorMsg, Field, Input, Modal, PageHeader, Select, Spinner, Textarea } from '../components/ui.tsx';
import { stateCodeFromGstin } from '../../../shared/gstin.ts';

const blank = { name: '', billing_address: '', shipping_same_as_billing: true, shipping_address: '', gstin: '', pan: '', mobile: '', state_code: '27', is_active: true };
type Form = typeof blank;

function ClientForm({ client, onClose }: { client: Client | null; onClose: () => void }) {
  const qc = useQueryClient();
  const meta = useMeta();
  const [f, setF] = useState<Form>(
    client ? { ...client, shipping_same_as_billing: !!client.shipping_same_as_billing, is_active: !!client.is_active } : blank,
  );
  const save = useMutation({
    mutationFn: () => (client ? api('PUT', `/clients/${client.id}`, f) : api('POST', '/clients', f)),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['clients'] }); onClose(); },
  });
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((x) => ({ ...x, [k]: v }));

  function submit(e: FormEvent) {
    e.preventDefault();
    save.mutate();
  }

  return (
    <Modal title={client ? 'Edit client' : 'Add client'} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
        <Field label="Company / client name *" className="sm:col-span-2"><Input value={f.name} onChange={(e) => set('name', e.target.value)} required autoFocus /></Field>
        <Field label="Billing address" className="sm:col-span-2"><Textarea value={f.billing_address} onChange={(e) => set('billing_address', e.target.value)} /></Field>
        <label className="flex items-center gap-2 text-sm sm:col-span-2">
          <input type="checkbox" checked={f.shipping_same_as_billing} onChange={(e) => set('shipping_same_as_billing', e.target.checked)} />
          Shipping address same as billing
        </label>
        {!f.shipping_same_as_billing && (
          <Field label="Shipping address" className="sm:col-span-2"><Textarea value={f.shipping_address} onChange={(e) => set('shipping_address', e.target.value)} /></Field>
        )}
        <Field label="GSTIN" hint="State is filled automatically">
          <Input
            value={f.gstin}
            maxLength={15}
            onChange={(e) => {
              const g = e.target.value.toUpperCase();
              const code = stateCodeFromGstin(g);
              setF((x) => ({ ...x, gstin: g, state_code: g.length >= 2 && meta.data?.states.some((s) => s.code === code) ? code : x.state_code }));
            }}
          />
        </Field>
        <Field label="State / Place of supply *">
          <Select value={f.state_code} onChange={(e) => set('state_code', e.target.value)}>
            {meta.data?.states.map((s) => <option key={s.code} value={s.code}>{s.code} – {s.name}</option>)}
          </Select>
        </Field>
        <Field label="PAN"><Input value={f.pan} maxLength={10} onChange={(e) => set('pan', e.target.value.toUpperCase())} /></Field>
        <Field label="Mobile"><Input value={f.mobile} onChange={(e) => set('mobile', e.target.value)} /></Field>
        {client && (
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input type="checkbox" checked={f.is_active} onChange={(e) => set('is_active', e.target.checked)} /> Active
          </label>
        )}
        <div className="sm:col-span-2"><ErrorMsg error={save.error} /></div>
        <div className="flex justify-end gap-2 sm:col-span-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
        </div>
      </form>
    </Modal>
  );
}

export default function Clients() {
  const qc = useQueryClient();
  const meta = useMeta();
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<Client | 'new' | null>(null);
  const list = useQuery({
    queryKey: ['clients', q],
    queryFn: async () => (await api<{ clients: Client[] }>('GET', `/clients?include_inactive=true&q=${encodeURIComponent(q)}`)).clients,
  });
  const del = useMutation({
    mutationFn: (id: number) => api('DELETE', `/clients/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['clients'] }),
  });

  return (
    <>
      <PageHeader title="Clients">
        <Input placeholder="Search name or GSTIN…" value={q} onChange={(e) => setQ(e.target.value)} className="w-64" />
        <Button onClick={() => setEditing('new')}>+ Add client</Button>
      </PageHeader>
      <ErrorMsg error={del.error} />
      <Card className="mt-3 !p-0">
        {list.isLoading ? <Spinner /> : (
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs uppercase text-slate-500">
              <tr><th className="px-4 py-2">Name</th><th className="px-4 py-2">GSTIN</th><th className="px-4 py-2">State</th><th className="px-4 py-2">Mobile</th><th className="px-4 py-2" /></tr>
            </thead>
            <tbody>
              {list.data?.map((c) => (
                <tr key={c.id} className="border-t border-slate-100">
                  <td className="px-4 py-2 font-medium">{c.name}{!c.is_active && <span className="ml-2 rounded bg-slate-200 px-1.5 text-xs text-slate-600">inactive</span>}</td>
                  <td className="px-4 py-2 font-mono text-xs">{c.gstin || '—'}</td>
                  <td className="px-4 py-2">{stateLabel(meta.data, c.state_code)}</td>
                  <td className="px-4 py-2">{c.mobile || '—'}</td>
                  <td className="px-4 py-2 text-right">
                    <Button variant="ghost" onClick={() => setEditing(c)}>Edit</Button>
                    <Button variant="ghost" className="!text-red-600" onClick={() => confirm(`Delete ${c.name}?`) && del.mutate(c.id)}>Delete</Button>
                  </td>
                </tr>
              ))}
              {list.data?.length === 0 && <tr><td colSpan={5} className="px-4 py-8 text-center text-slate-400">No clients yet. Add your first client.</td></tr>}
            </tbody>
          </table>
        )}
      </Card>
      {editing && <ClientForm client={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </>
  );
}
