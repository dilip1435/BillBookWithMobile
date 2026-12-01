import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api.ts';
import { IS_LOCAL, deliverFile, pickFile } from '../platform.ts';
import type { BackupInfo } from '../types.ts';
import { Button, Card, ErrorMsg, PageHeader, Spinner } from '../components/ui.tsx';

export default function Backups() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['backups'], queryFn: async () => (await api<{ backups: BackupInfo[] }>('GET', '/backups')).backups });
  const create = useMutation({
    mutationFn: () => api('POST', '/backups'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['backups'] }),
  });

  // Phone only: the database lives inside the app, so it is exported/imported as a file.
  const exportDb = useMutation({
    mutationFn: async () => {
      const { exportDatabase } = await import('../local/runtime.ts');
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      await deliverFile(`billbook-${stamp}.db`, await exportDatabase(), 'application/vnd.sqlite3', 'download');
    },
  });
  const importDb = useMutation({
    mutationFn: async () => {
      const file = await pickFile('.db,application/octet-stream,application/vnd.sqlite3,*/*');
      if (!file || !confirm('Replace ALL data on this device with this file? Your current data is saved as a backup first.')) return false;
      const { importDatabase } = await import('../local/runtime.ts');
      await importDatabase(new Uint8Array(await file.arrayBuffer()));
      return true;
    },
    onSuccess: (done) => { if (done) qc.invalidateQueries(); },
  });
  const restore = useMutation({
    mutationFn: (file: string) => api('POST', '/backups/restore', { file }),
    onSuccess: () => qc.invalidateQueries(),
  });

  return (
    <>
      <PageHeader title="Database Backups">
        {IS_LOCAL && <Button variant="secondary" onClick={() => exportDb.mutate()} disabled={exportDb.isPending}>Export database</Button>}
        {IS_LOCAL && <Button variant="secondary" onClick={() => importDb.mutate()} disabled={importDb.isPending}>Import database</Button>}
        <Button onClick={() => create.mutate()} disabled={create.isPending}>{create.isPending ? 'Backing up…' : 'Back up now'}</Button>
      </PageHeader>
      <p className="mb-3 text-sm text-slate-500">
        {IS_LOCAL
          ? 'Your data lives inside this app. The last 5 snapshots are kept here (made before every Drive pull or import). Use Export to save a copy of the database file, or turn on Google Drive sync from the Dashboard.'
          : <>Snapshots are stored in <code>data/backups</code> (made automatically at startup and daily). Download one and keep a copy on another drive.</>}
      </p>
      <ErrorMsg error={create.error ?? exportDb.error ?? importDb.error ?? restore.error} />
      <Card className="mt-3 overflow-x-auto !p-0">
        {list.isLoading ? <Spinner /> : (
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs uppercase text-slate-500"><tr><th className="px-4 py-2">{IS_LOCAL ? 'Snapshot' : 'File'}</th><th className="px-4 py-2">Created</th><th className="px-4 py-2 text-right">Size</th><th className="px-4 py-2" /></tr></thead>
            <tbody>
              {list.data?.map((b) => (
                <tr key={b.file} className="border-t border-slate-100">
                  <td className="px-4 py-2 font-mono text-xs">{IS_LOCAL ? b.file.replace('backup:', '') : b.file}</td>
                  <td className="px-4 py-2">{new Date(b.created_at).toLocaleString()}</td>
                  <td className="px-4 py-2 text-right">{(b.size_bytes / 1024).toFixed(0)} KB</td>
                  <td className="px-4 py-2 text-right">
                    {IS_LOCAL
                      ? <button className="text-indigo-600 hover:underline" onClick={() => confirm('Restore this snapshot? Current data is saved as a backup first.') && restore.mutate(b.file)}>Restore</button>
                      : <a className="text-indigo-600 hover:underline" href={`/api/backups/${b.file}`}>Download</a>}
                  </td>
                </tr>
              ))}
              {list.data?.length === 0 && <tr><td colSpan={4} className="px-4 py-8 text-center text-slate-400">No backups yet.</td></tr>}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
