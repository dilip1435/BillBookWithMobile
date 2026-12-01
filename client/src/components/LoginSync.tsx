import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api.ts';
import { IS_LOCAL } from '../platform.ts';
import type { CycleResult, DriveStatus } from '../types.ts';
import { Button, ErrorMsg, Modal } from './ui.tsx';

export const SYNC_FLAG = 'bb-login-synced'; // sessionStorage: cleared on logout so the next login syncs again

const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : 'an unknown time');

/** Explains a conflict and lets the user pick a side. Nothing is overwritten until a button is pressed. */
export function ConflictPanel({ status, onDone }: { status: DriveStatus; onDone: (r: CycleResult) => void }) {
  const qc = useQueryClient();
  const resolve = useMutation({
    mutationFn: (choice: 'local' | 'drive') => api<{ result: CycleResult; status: DriveStatus }>('POST', '/drive/resolve', { choice }),
    onSuccess: ({ result }) => {
      qc.invalidateQueries(); // data may have been replaced: refresh every screen
      onDone(result);
    },
  });
  const c = status.conflict;
  return (
    <div className="space-y-3 text-sm">
      <p>
        {IS_LOCAL ? 'This phone' : 'This PC'} (<b>{status.this_device}</b>) and Google Drive <b>both have changes</b> the other does not.
        {c?.remote_device && <> The Drive copy was last updated by <b>{c.remote_device}</b> on {when(c.remote_at)}.</>}
      </p>
      <p className="text-slate-600">Choose which version to keep. The other one is not thrown away silently:</p>
      <ul className="list-disc space-y-1 pl-5 text-slate-600">
        <li><b>Use Drive version</b> — {IS_LOCAL ? 'this phone' : 'this PC'}'s current data is first saved as a backup (Backups page), then replaced.</li>
        <li><b>Keep {IS_LOCAL ? 'this phone' : 'this PC'}'s version</b> — the Drive copy is replaced; Google Drive usually still keeps the previous version in the file's version history for a while.</li>
      </ul>
      <ErrorMsg error={resolve.error} />
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => resolve.mutate('drive')} disabled={resolve.isPending}>Use Drive version</Button>
        <Button variant="secondary" onClick={() => resolve.mutate('local')} disabled={resolve.isPending}>Keep {IS_LOCAL ? 'this phone' : 'this PC'}'s version</Button>
      </div>
    </div>
  );
}

/** Runs once per login: if Google Drive live sync is on, bring this device up to date before the user starts working. */
export default function LoginSync() {
  const qc = useQueryClient();
  const started = useRef(false);
  const [slow, setSlow] = useState(false); // only show the overlay if the check takes a moment
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn'; text: string } | null>(null);
  const [conflict, setConflict] = useState<DriveStatus | null>(null);

  useEffect(() => {
    if (started.current || sessionStorage.getItem(SYNC_FLAG)) return;
    started.current = true;
    const timer = setTimeout(() => setSlow(true), 400);
    api<{ result: CycleResult; status: DriveStatus }>('POST', '/drive/sync-cycle', { reason: 'login' })
      .then(({ result, status }) => {
        if (result.action === 'busy') { started.current = false; return; } // another run is in progress; try again on next mount
        sessionStorage.setItem(SYNC_FLAG, '1');
        if (result.action === 'pulled') {
          qc.invalidateQueries(); // data on this device changed: refresh every screen
          setNotice({ kind: 'ok', text: `Updated from Google Drive${result.remote?.device ? ` (latest changes from ${result.remote.device})` : ''}.` });
        } else if (result.action === 'pushed') setNotice({ kind: 'ok', text: 'Your latest data was uploaded to Google Drive.' });
        else if (result.action === 'conflict') setConflict(status);
        else if (result.action === 'error') setNotice({ kind: 'warn', text: `Google Drive sync failed: ${result.message ?? 'unknown error'}. You can keep working; it will retry later.` });
      })
      .catch(() => { sessionStorage.setItem(SYNC_FLAG, '1'); }) // e.g. session expired: nothing to sync
      .finally(() => { clearTimeout(timer); setSlow(false); });
  }, [qc]);

  useEffect(() => {
    if (!notice || notice.kind === 'warn') return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  return (
    <>
      {slow && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50">
          <div className="rounded-lg bg-white px-6 py-5 text-center shadow-xl">
            <div className="mx-auto mb-3 h-8 w-8 animate-spin rounded-full border-4 border-indigo-200 border-t-indigo-600" />
            <div className="font-medium">Syncing with Google Drive…</div>
            <div className="text-xs text-slate-500">Getting the latest data before you start</div>
          </div>
        </div>
      )}
      {notice && (
        <div className={`fixed bottom-4 right-4 z-[60] max-w-sm rounded-md px-4 py-3 text-sm shadow-lg ${notice.kind === 'ok' ? 'bg-emerald-600 text-white' : 'bg-amber-100 text-amber-900'}`} role="status">
          {notice.text}
          <button className="ml-3 font-bold opacity-70 hover:opacity-100" onClick={() => setNotice(null)} aria-label="Dismiss">×</button>
        </div>
      )}
      {conflict && (
        <Modal title="Choose which data to keep" onClose={() => setConflict(null)}>
          <ConflictPanel status={conflict} onDone={() => setConflict(null)} />
        </Modal>
      )}
    </>
  );
}
