import { Capacitor } from '@capacitor/core';

/** True in the Android build: the whole backend runs inside the app (sql.js) instead of the Node server. */
export const IS_LOCAL = import.meta.env.VITE_LOCAL === 'true';
export const IS_NATIVE = Capacitor.isNativePlatform();

const toBase64 = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};

export type DeliverMode = 'open' | 'download' | 'share';

/** Hands a generated file to the user: the Android share sheet in the app, or a tab/download in a browser. */
export async function deliverFile(name: string, data: Uint8Array | string, mime: string, mode: DeliverMode = 'download') {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  if (IS_NATIVE) {
    const [{ Filesystem, Directory }, { Share }] = await Promise.all([import('@capacitor/filesystem'), import('@capacitor/share')]);
    const { uri } = await Filesystem.writeFile({ path: name, data: toBase64(bytes), directory: Directory.Cache, recursive: true });
    await Share.share({ title: name, url: uri, dialogTitle: name });
    return;
  }
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  if (mode === 'open') {
    window.open(url, '_blank');
  } else {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Opens a web page (Google sign-in) outside the app: a Chrome Custom Tab on Android, a new tab elsewhere. */
export async function openExternal(url: string) {
  if (IS_NATIVE) {
    const { Browser } = await import('@capacitor/browser');
    await Browser.open({ url });
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

export async function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.oncancel = () => resolve(null);
    input.click();
  });
}
