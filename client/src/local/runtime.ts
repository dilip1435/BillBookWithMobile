import initSqlJs from 'sql.js';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import schemaSql from '../../../server/src/db/schema.sql?raw';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { getDocument } from '../../../server/src/services/documents.ts';
import { HttpError, badRequest } from '../../../server/src/lib/errors.ts';
import type { Mail, SmtpSettings } from '../../../server/src/services/otp.ts';
import { COPY_LABELS, LocalEngine } from './engine.ts';
import { IdbKV } from './kv.ts';
import { renderDocumentPdf } from './pdf.ts';

const PACKAGE_ID = 'in.billbook.mobile';

const Smtp = registerPlugin<{ send(options: SmtpSettings & Mail): Promise<void> }>('Smtp');

/** Real SMTP on Android (native plugin). In `vite dev` in a browser the mail is only logged, so the flow can be tried. */
async function sendMail(settings: SmtpSettings, mail: Mail): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    try {
      await Smtp.send({ ...settings, ...mail });
    } catch (e) {
      throw new HttpError(502, 'SMTP_ERROR', e instanceof Error ? e.message : 'Could not send the email.');
    }
    return;
  }
  if (import.meta.env.DEV) {
    console.info('[dev mail]', mail.to, mail.subject);
    ((window as any).__mails ??= []).push(mail);
    return;
  }
  throw new HttpError(501, 'SMTP_UNSUPPORTED', 'Sending email only works in the Android app.');
}

let booting: Promise<LocalEngine> | null = null;

/** Opens (once) the on-device database and wires up the app lifecycle: save when backgrounded, finish Google sign-in. */
export function getEngine(): Promise<LocalEngine> {
  booting ??= (async () => {
    const SQL = await initSqlJs({ locateFile: () => wasmUrl } as unknown as Parameters<typeof initSqlJs>[0]);
    const engine = await LocalEngine.create({
      SQL, kv: new IdbKV(), schemaSql, packageId: PACKAGE_ID, sendMail,
      device: Capacitor.isNativePlatform() ? 'Android phone' : 'Browser (local mode)',
    });

    const saveNow = () => { void engine.flush(); void engine.drive.flush(); };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveNow(); });
    window.addEventListener('pagehide', saveNow);

    if (Capacitor.isNativePlatform()) {
      void App.addListener('pause', saveNow);
      void App.addListener('appUrlOpen', ({ url }) => {
        if (!url.startsWith(`${PACKAGE_ID}:`)) return;
        void Browser.close().catch(() => {});
        void engine.drive.handleRedirect(url).finally(() => window.dispatchEvent(new Event('bb-drive-changed')));
      });
    }
    return engine;
  })();
  booting.catch(() => { booting = null; });
  return booting;
}

export async function documentPdf(id: number, copy: string): Promise<Uint8Array> {
  const label = COPY_LABELS[copy];
  if (!label) throw badRequest('copy must be original|duplicate|triplicate');
  const engine = await getEngine();
  const doc = getDocument(engine.db, id);
  const file = doc.seller?.signature_file as string | null | undefined;
  const stored = file ? await engine.kv.get(`file:${file}`) : undefined;
  return renderDocumentPdf(doc, {
    copyLabel: label,
    signature: stored instanceof Uint8Array ? { bytes: stored, type: file!.endsWith('.png') ? 'png' : 'jpg' } : null,
  });
}

export async function exportDatabase(): Promise<Uint8Array> {
  return (await getEngine()).exportDatabase();
}

export async function importDatabase(bytes: Uint8Array): Promise<void> {
  await (await getEngine()).importDatabase(bytes);
}
