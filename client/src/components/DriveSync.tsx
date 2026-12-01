import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api.ts';
import { IS_LOCAL, openExternal } from '../platform.ts';
import type { CycleResult, DriveFile, DriveStatus } from '../types.ts';
import { Button, Card, ErrorMsg, Field, Input, PasswordInput } from './ui.tsx';
import { ConflictPanel } from './LoginSync.tsx';

const fmtSize = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const fmtWhen = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'never');
const DEVICE = IS_LOCAL ? 'this phone' : 'this PC';

/** Google Drive backup card (Dashboard): one-way upload of compressed database snapshots. */
export default function DriveSync() {
  const qc = useQueryClient();
  const [waiting, setWaiting] = useState(false); // consent screen is open in the browser; poll until connected
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [editingCreds, setEditingCreds] = useState(false);

  const status = useQuery({
    queryKey: ['drive'],
    queryFn: () => api<DriveStatus>('GET', '/drive/status'),
    refetchInterval: (q) => (waiting || q.state.data?.syncing ? 2000 : false),
  });
  const s = status.data;
  const files = useQuery({
    queryKey: ['drive-files'],
    enabled: !!s?.connected,
    queryFn: async () => (await api<{ files: DriveFile[] }>('GET', '/drive/files')).files,
  });

  // The Android app is reopened by Google's redirect; the engine finishes the sign-in and tells us.
  useEffect(() => {
    const onChanged = () => { qc.invalidateQueries({ queryKey: ['drive'] }); qc.invalidateQueries({ queryKey: ['drive-files'] }); setWaiting(false); setAuthUrl(null); };
    window.addEventListener('bb-drive-changed', onChanged);
    return () => window.removeEventListener('bb-drive-changed', onChanged);
  }, [qc]);

  useEffect(() => {
    if (waiting && s?.connected) { setWaiting(false); setAuthUrl(null); qc.invalidateQueries({ queryKey: ['drive-files'] }); }
  }, [waiting, s?.connected, qc]);
  useEffect(() => {
    if (!waiting) return;
    const t = setTimeout(() => { setWaiting(false); setAuthUrl(null); }, 10 * 60_000); // the sign-in link expires after 10 minutes
    return () => clearTimeout(t);
  }, [waiting]);

  const refresh = () => { qc.invalidateQueries({ queryKey: ['drive'] }); qc.invalidateQueries({ queryKey: ['drive-files'] }); };
  const saveCreds = useMutation({
    mutationFn: () => api<DriveStatus>('PUT', '/drive/credentials', IS_LOCAL ? { client_id: clientId } : { client_id: clientId, client_secret: secret }),
    onSuccess: () => { setSecret(''); setEditingCreds(false); refresh(); },
  });
  const connect = useMutation({
    mutationFn: async () => (await api<{ auth_url: string }>('POST', '/drive/connect', {})).auth_url,
    onSuccess: (url) => { setAuthUrl(url); setWaiting(true); void openExternal(url); },
  });
  const sync = useMutation({ mutationFn: () => api('POST', '/drive/sync', {}), onSettled: refresh });
  const [cycleMsg, setCycleMsg] = useState<string | null>(null);
  const cycle = useMutation({
    mutationFn: () => api<{ result: CycleResult; status: DriveStatus }>('POST', '/drive/sync-cycle', { reason: 'manual' }),
    onSuccess: ({ result }) => {
      const text: Record<CycleResult['action'], string> = {
        none: 'Already up to date.', pushed: 'Uploaded your latest data to Google Drive.',         pulled: `Updated ${DEVICE} from Google Drive.`,
        conflict: 'Both sides have changes — choose which to keep.', remote_newer: 'Drive has newer data.', busy: 'A sync is already running.',
        error: result.message ?? 'Sync failed.', disabled: 'Live sync is off.',
      };
      setCycleMsg(text[result.action]);
      if (result.action === 'pulled') qc.invalidateQueries(); // this PC's data changed: refresh every screen
      refresh();
    },
  });
  const settings = useMutation({
    mutationFn: (body: { auto_sync?: boolean; keep_remote?: number; live_sync?: boolean }) => api('PUT', '/drive/settings', body),
    onSuccess: (_d, vars) => { if (vars.live_sync) setCycleMsg('Live sync is on. Press “Sync now” to run the first sync.'); refresh(); },
  });
  const disconnect = useMutation({ mutationFn: () => api('POST', '/drive/disconnect', {}), onSuccess: refresh });

  if (!s) return <Card title="Google Drive backup"><p className="text-sm text-slate-400">Loading…</p></Card>;
  const showCredsForm = !s.configured || editingCreds;
  const submitCreds = (e: FormEvent) => { e.preventDefault(); saveCreds.mutate(); };

  return (
    <Card
      title="Google Drive backup"
      actions={s.connected ? <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-700">Connected{s.account ? ` · ${s.account}` : ''}</span> : <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-medium text-slate-600">Not connected</span>}
    >
      <p className="mb-3 text-sm text-slate-500">
        Keeps your data safe in <b>your own</b> Google Drive (folder <b>{s.folder_name}</b>), using a limited permission that lets BillBook see only the files it creates. With <b>live sync</b>, Drive holds the latest database and each device updates itself when you log in; you can also upload dated backup copies.
      </p>

      {s.last_error && !waiting && <div className="mb-3"><ErrorMsg error={new Error(s.last_error)} /></div>}

      {showCredsForm ? (
        <form onSubmit={submitCreds} className="space-y-3">
          <details className="rounded-md border border-slate-200 bg-slate-50 p-3 text-sm text-slate-600" open={!s.configured}>
            {IS_LOCAL ? (
              <>
                <summary className="cursor-pointer font-medium">One-time setup: create an Android OAuth client (5 minutes, free)</summary>
                <ol className="mt-2 list-decimal space-y-1 pl-5">
                  <li>Use the <b>same Google Cloud project</b> as your PC app (console.cloud.google.com). The Drive API and consent screen are already set up there.</li>
                  <li><b>Credentials → Create credentials → OAuth client ID</b> → Application type <b>Android</b>.</li>
                  <li>Package name: <code>in.billbook.mobile</code>. SHA-1 certificate fingerprint: the one of the key that signed this APK (see the README: <code>gradlew signingReport</code>).</li>
                  <li>Under <b>Advanced settings</b>, turn on <b>Enable custom URI scheme</b>, then save.</li>
                  <li>Paste the <b>Client ID</b> below. No secret is needed on Android.</li>
                </ol>
                <p className="mt-2 rounded bg-amber-50 p-2 text-amber-900">Use the same Google account as on your PC. If Google says <b>access_denied / not verified</b>, add that account under <b>Test users</b> (or publish the app).</p>
              </>
            ) : (
              <>
                <summary className="cursor-pointer font-medium">One-time setup: get a Google OAuth client (5 minutes, free)</summary>
                <ol className="mt-2 list-decimal space-y-1 pl-5">
                  <li>Open <b>console.cloud.google.com</b>, create a project (e.g. “BillBook”).</li>
                  <li><b>APIs &amp; Services → Library</b> → enable <b>Google Drive API</b>.</li>
                  <li><b>Google Auth Platform → Audience</b> (or <b>OAuth consent screen</b>) → User type <b>External</b> → fill the app name and your email → under <b>Test users</b> add the exact Google account you will sign in with. Then click <b>Publish app</b> (In production) — otherwise Google signs you out every 7 days. No verification is needed because only the limited <code>drive.file</code> permission is used.</li>
                  <li><b>Credentials → Create credentials → OAuth client ID</b> → Application type <b>Desktop app</b>.</li>
                  <li>Paste the <b>Client ID</b> and <b>Client secret</b> below.</li>
                </ol>
                <p className="mt-2 rounded bg-amber-50 p-2 text-amber-900"><b>Seeing “Error 403: access_denied — has not completed the Google verification process”?</b> Your Google account is not in <b>Test users</b> yet (or the app is still in Testing). Add it there, wait a minute, and press Connect again. If Google shows an “unverified app” page, click <b>Advanced → Go to … (unsafe)</b>; that is normal for your own app.</p>
              </>
            )}
          </details>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Client ID"><Input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="1234…apps.googleusercontent.com" required /></Field>
            {!IS_LOCAL && <Field label="Client secret"><PasswordInput value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={s.has_secret ? '•••••••• (saved)' : 'GOCSPX-…'} required autoComplete="off" /></Field>}
          </div>
          <ErrorMsg error={saveCreds.error} />
          <div className="flex gap-2">
            <Button type="submit" disabled={saveCreds.isPending}>{saveCreds.isPending ? 'Saving…' : 'Save credentials'}</Button>
            {s.configured && <Button variant="secondary" onClick={() => setEditingCreds(false)}>Cancel</Button>}
          </div>
        </form>
      ) : !s.connected ? (
        <div className="space-y-3">
          {waiting ? (
            <div className="rounded-md border border-indigo-200 bg-indigo-50 p-3 text-sm text-indigo-800">
              Waiting for you to approve access in the Google window… {authUrl && <>If it did not open, <a className="font-semibold underline" href={authUrl} target="_blank" rel="noreferrer">click here</a>.</>}
              <div className="mt-2"><Button variant="secondary" onClick={() => { setWaiting(false); setAuthUrl(null); }}>Cancel</Button></div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => connect.mutate()} disabled={connect.isPending}>{connect.isPending ? 'Opening…' : 'Connect Google Drive'}</Button>
              <Button variant="ghost" onClick={() => { setClientId(s.client_id); setEditingCreds(true); }}>Change credentials</Button>
            </div>
          )}
          <ErrorMsg error={connect.error} />
        </div>
      ) : (
        <div className="space-y-4">
          <div className="rounded-md border border-indigo-100 bg-indigo-50/60 p-3">
            <label className="flex items-start gap-2 text-sm font-medium">
              <input type="checkbox" className="mt-1" checked={s.live_sync} onChange={(e) => settings.mutate({ live_sync: e.target.checked })} />
              <span>
                Keep Google Drive as the latest copy of my data
                <span className="block text-xs font-normal text-slate-500">Whenever you log in, BillBook checks Drive and brings {DEVICE} up to date; your changes are uploaded shortly after you save, and when you log out or close the app. Logins stay separate on each device.</span>
              </span>
            </label>
            {s.live_sync && (
              <div className="mt-3 space-y-2 text-sm">
                {s.conflict ? (
                  <div className="rounded-md border border-amber-300 bg-amber-50 p-3"><div className="mb-2 font-semibold text-amber-900">Needs your decision</div><ConflictPanel status={s} onDone={refresh} /></div>
                ) : (
                  <div className="flex flex-wrap items-center gap-3">
                    <Button onClick={() => cycle.mutate()} disabled={cycle.isPending || s.syncing}>{cycle.isPending ? 'Syncing…' : 'Sync now'}</Button>
                    <span className="text-slate-600">
                      {s.last_cycle_result === 'error' ? <span className="text-red-600">Last check failed</span> : <>Last check: <b>{fmtWhen(s.last_cycle_at)}</b></>}
                      {s.remote_at && <> · Drive copy from <b>{s.remote_device ?? 'unknown'}</b>, {fmtWhen(s.remote_at)}</>}
                    </span>
                  </div>
                )}
                {cycleMsg && <div className="text-slate-600">{cycleMsg}</div>}
                <ErrorMsg error={cycle.error} />
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button variant="secondary" onClick={() => sync.mutate()} disabled={sync.isPending || s.syncing}>{sync.isPending ? 'Uploading…' : 'Upload a backup copy now'}</Button>
            <span className="text-sm text-slate-500">Last backup copy: <b className="text-slate-700">{fmtWhen(s.last_sync_at)}</b>{s.last_sync_file ? ` (${s.last_sync_file}.gz)` : ''}</span>
            <Button variant="ghost" className="ml-auto" onClick={() => confirm('Disconnect Google Drive? Existing files in Drive are not deleted.') && disconnect.mutate()}>Disconnect</Button>
          </div>
          <ErrorMsg error={sync.error ?? settings.error ?? disconnect.error} />
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
            <label className={`flex items-center gap-2 ${IS_LOCAL ? 'hidden' : ''}`}>
              <input type="checkbox" checked={s.auto_sync} onChange={(e) => settings.mutate({ auto_sync: e.target.checked })} />
              Also upload automatically after the daily backup
            </label>
            <label className="flex items-center gap-2">
              Keep last
              <Input type="number" min={1} max={365} defaultValue={s.keep_remote} key={s.keep_remote} className="!w-20" onBlur={(e) => { const n = Number(e.target.value); if (n >= 1 && n <= 365 && n !== s.keep_remote) settings.mutate({ keep_remote: n }); }} />
              copies in Drive
            </label>
          </div>
          <div>
            <div className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">Backups in Drive</div>
            {files.isLoading ? <p className="text-sm text-slate-400">Loading…</p> : files.isError ? <ErrorMsg error={files.error} /> : files.data?.length ? (
              <ul className="divide-y divide-slate-100 text-sm">
                {files.data.slice(0, 5).map((f) => (
                  <li key={f.id} className="flex justify-between gap-2 py-1.5"><span className="truncate font-mono text-xs">{f.name}</span><span className="shrink-0 text-slate-500">{fmtSize(f.size_bytes)} · {fmtWhen(f.created_at)}</span></li>
                ))}
              </ul>
            ) : <p className="text-sm text-slate-400">No dated backup copies yet — click “Upload a backup copy now”.</p>}
            <p className="mt-2 text-xs text-slate-400">{IS_LOCAL ? 'To restore: use live sync on a device, or download a file from Drive, unzip it (.gz) and use Backups → Import database.' : <>To restore: download a file from Drive, unzip it (<code>.gz</code>), close BillBook, and replace <code>billing.db</code> in your BillBook data folder.</>}</p>
          </div>
        </div>
      )}
    </Card>
  );
}
