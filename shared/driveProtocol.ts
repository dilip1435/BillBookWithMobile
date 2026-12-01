// The Google Drive "latest database" protocol, shared by the PC server and the phone app so the two can never
// disagree about the rules. Pure functions and constants only.

export const DRIVE_FOLDER_NAME = 'BillBook Backups';
export const DRIVE_LATEST_NAME = 'billbook-latest.db.gz';
export const DRIVE_SIGNATURE_PREFIX = 'billbook-signature-';
/** Logins are per device: a sync must never replace the account you are signed in with, and never uploads it. */
export const NOT_SYNCED_TABLES = ['admins'];

export type CycleReason = 'login' | 'manual' | 'change' | 'quit';
export type SyncDecision = 'none' | 'push' | 'pull' | 'conflict' | 'remote_newer';

export interface DecisionInput {
  reason: CycleReason;
  hasRemote: boolean; // does a "latest" file exist on Drive?
  localEmpty: boolean; // this device has no company/clients/products/documents yet
  localChanged: boolean; // local data differs from what it was at the last sync (or, never synced and not empty)
  remoteChanged: boolean; // Drive revision differs from the one recorded at the last sync
}

/** Three-way comparison: Drive vs this device vs the state at the last sync. */
export function decide(i: DecisionInput): SyncDecision {
  if (!i.hasRemote) return i.localEmpty ? 'none' : 'push';
  if (!i.remoteChanged && !i.localChanged) return 'none';
  if (!i.remoteChanged) return 'push';
  if (!i.localChanged) return i.reason === 'change' || i.reason === 'quit' ? 'remote_newer' : 'pull'; // never change data under a working user
  return 'conflict';
}
