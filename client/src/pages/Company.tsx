import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api.ts';
import { IS_LOCAL } from '../platform.ts';
import { useCompany, useMeta } from '../hooks.ts';
import { Button, Card, ErrorMsg, Field, Input, PageHeader, Select, Spinner, Textarea } from '../components/ui.tsx';
import { stateCodeFromGstin } from '../../../shared/gstin.ts';

/** The server streams the image; the phone engine returns it as a data URI. */
function SignatureImg({ file, version }: { file: string; version: number }) {
  const local = useQuery({
    queryKey: ['signature-image', file],
    enabled: IS_LOCAL,
    queryFn: async () => (await api<{ data_uri: string }>('GET', '/company/signature')).data_uri,
  });
  const src = IS_LOCAL ? local.data : `/api/company/signature?v=${version}`;
  return src ? <img src={src} alt="Signature" className="max-h-full max-w-full" /> : null;
}

const empty = {
  business_name: '', address: '', state_code: '27', gstin: '', pan: '', mobile: '', email: '',
  bank_account_name: '', bank_name: '', bank_account_no: '', bank_ifsc: '', default_terms: '',
};

export default function CompanyPage() {
  const qc = useQueryClient();
  const meta = useMeta();
  const company = useCompany();
  const [form, setForm] = useState(empty);
  const [saved, setSaved] = useState(false);
  const [sigVersion, setSigVersion] = useState(0);
  const loaded = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (company.isSuccess && !loaded.current) {
      loaded.current = true;
      if (company.data) {
        const { signature_file: _s, ...rest } = company.data;
        setForm({ ...empty, ...rest });
      }
    }
  }, [company.isSuccess, company.data]);

  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => {
    setSaved(false);
    setForm((f) => ({ ...f, [k]: e.target.value }));
  };

  const save = useMutation({
    mutationFn: () => api('PUT', '/company', form),
    onSuccess: () => { setSaved(true); qc.invalidateQueries({ queryKey: ['company'] }); },
  });

  const upload = useMutation({
    mutationFn: (file: File) => {
      const fd = new FormData();
      fd.append('signature', file);
      return api('POST', '/company/signature', fd);
    },
    onSuccess: () => { setSigVersion((v) => v + 1); qc.invalidateQueries({ queryKey: ['company'] }); },
  });
  const removeSig = useMutation({
    mutationFn: () => api('DELETE', '/company/signature'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['company'] }),
  });

  if (company.isLoading || !meta.data) return <Spinner />;
  const hasSig = !!company.data?.signature_file;

  function submit(e: FormEvent) {
    e.preventDefault();
    save.mutate();
  }

  return (
    <form onSubmit={submit} className="max-w-4xl space-y-4">
      <PageHeader title="Company Profile (Seller)">
        <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save profile'}</Button>
      </PageHeader>
      <ErrorMsg error={save.error} />
      {saved && <div className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-700">Profile saved.</div>}

      <Card title="Business details">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Business name *" className="sm:col-span-2"><Input value={form.business_name} onChange={set('business_name')} required /></Field>
          <Field label="Address" className="sm:col-span-2"><Textarea value={form.address} onChange={set('address')} /></Field>
          <Field label="GSTIN" hint="State is filled automatically from the GSTIN">
            <Input
              value={form.gstin}
              maxLength={15}
              onChange={(e) => {
                const g = e.target.value.toUpperCase();
                setSaved(false);
                setForm((f) => ({ ...f, gstin: g, state_code: g.length >= 2 && meta.data.states.some((s) => s.code === stateCodeFromGstin(g)) ? stateCodeFromGstin(g) : f.state_code }));
              }}
            />
          </Field>
          <Field label="State (seller) *" hint="Decides CGST+SGST vs IGST">
            <Select value={form.state_code} onChange={set('state_code')}>
              {meta.data.states.map((s) => <option key={s.code} value={s.code}>{s.code} – {s.name}</option>)}
            </Select>
          </Field>
          <Field label="PAN"><Input value={form.pan} maxLength={10} onChange={(e) => set('pan')({ target: { value: e.target.value.toUpperCase() } })} /></Field>
          <Field label="Mobile"><Input value={form.mobile} onChange={set('mobile')} /></Field>
          <Field label="Email"><Input type="email" value={form.email} onChange={set('email')} /></Field>
        </div>
      </Card>

      <Card title="Bank details">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Account name"><Input value={form.bank_account_name} onChange={set('bank_account_name')} /></Field>
          <Field label="Bank name"><Input value={form.bank_name} onChange={set('bank_name')} /></Field>
          <Field label="Account number"><Input value={form.bank_account_no} onChange={set('bank_account_no')} /></Field>
          <Field label="IFSC"><Input value={form.bank_ifsc} maxLength={11} onChange={(e) => set('bank_ifsc')({ target: { value: e.target.value.toUpperCase() } })} /></Field>
        </div>
      </Card>

      <Card title="Default terms & conditions">
        <Textarea rows={5} value={form.default_terms} onChange={set('default_terms')} placeholder="One term per line" />
      </Card>

      <Card title="Authorized signatory image">
        {!company.data ? (
          <p className="text-sm text-slate-500">Save the profile first, then upload a signature.</p>
        ) : (
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex h-24 w-56 items-center justify-center rounded border border-dashed border-slate-300 bg-slate-50">
              {hasSig ? <SignatureImg file={company.data!.signature_file!} version={sigVersion} /> : <span className="text-xs text-slate-400">No signature</span>}
            </div>
            <div className="space-y-2">
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg"
                className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) upload.mutate(f); e.target.value = ''; }}
              />
              <Button variant="secondary" onClick={() => fileRef.current?.click()} disabled={upload.isPending}>{upload.isPending ? 'Uploading…' : 'Upload PNG / JPEG'}</Button>
              {hasSig && <Button variant="ghost" onClick={() => removeSig.mutate()}>Remove</Button>}
              <p className="text-xs text-slate-400">Max 1 MB. Transparent PNG looks best on the PDF.</p>
            </div>
          </div>
        )}
        <div className="mt-3"><ErrorMsg error={upload.error ?? removeSig.error} /></div>
      </Card>
    </form>
  );
}
