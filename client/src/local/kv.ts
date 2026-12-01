/** Tiny async key-value store for the phone app: the database bytes, settings, signature image, local backups. */
export interface KV {
  get(key: string): Promise<Uint8Array | string | undefined>;
  put(key: string, value: Uint8Array | string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(prefix?: string): Promise<string[]>;
}

export class MemoryKV implements KV {
  private m = new Map<string, Uint8Array | string>();
  async get(key: string) { return this.m.get(key); }
  async put(key: string, value: Uint8Array | string) { this.m.set(key, typeof value === 'string' ? value : new Uint8Array(value)); }
  async delete(key: string) { this.m.delete(key); }
  async keys(prefix = '') { return [...this.m.keys()].filter((k) => k.startsWith(prefix)); }
}

/** IndexedDB-backed store: persistent app-private storage inside the Android WebView (and any browser). */
export class IdbKV implements KV {
  private dbp: Promise<IDBDatabase> | null = null;
  private open() {
    this.dbp ??= new Promise((resolve, reject) => {
      const req = indexedDB.open('billbook', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.dbp;
  }
  private async tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const t = db.transaction('kv', mode);
      const r = fn(t.objectStore('kv'));
      t.oncomplete = () => resolve(r.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  get(key: string) { return this.tx('readonly', (s) => s.get(key)) as Promise<Uint8Array | string | undefined>; }
  async put(key: string, value: Uint8Array | string) { await this.tx('readwrite', (s) => s.put(value, key)); }
  async delete(key: string) { await this.tx('readwrite', (s) => s.delete(key)); }
  async keys(prefix = '') { return ((await this.tx('readonly', (s) => s.getAllKeys())) as string[]).filter((k) => k.startsWith(prefix)); }
}

export const getJson = async <T>(kv: KV, key: string): Promise<T | undefined> => {
  const v = await kv.get(key);
  return typeof v === 'string' ? (JSON.parse(v) as T) : undefined;
};
export const putJson = (kv: KV, key: string, value: unknown) => kv.put(key, JSON.stringify(value));
