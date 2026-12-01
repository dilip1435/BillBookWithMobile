import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// A minimal in-memory fake of Google's OAuth + Drive v3 endpoints (the real ones need credentials and a network).
export interface RemoteFile {
  id: string;
  name: string;
  parents: string[];
  data: Buffer;
  createdTime: string;
  modifiedTime: string;
  appProperties: Record<string, string>;
  folder?: boolean;
}

export async function startFakeGoogle() {
  const state = { files: new Map<string, RemoteFile>(), challenge: '', revoked: false, revokeCalls: 0, uploads: 0, seq: 0, tokensIssued: 0 };
  let base = '';

  const readBody = (req: http.IncomingMessage) => new Promise<Buffer>((res) => { const c: Buffer[] = []; req.on('data', (d) => c.push(d)); req.on('end', () => res(Buffer.concat(c))); });
  const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const view = (f: RemoteFile) => ({ id: f.id, name: f.name, size: String(f.data.length), createdTime: f.createdTime, modifiedTime: f.modifiedTime, appProperties: f.appProperties });
  const now = () => new Date(Date.now() + state.seq).toISOString();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, base);
    const p = url.pathname;
    const body = await readBody(req);

    if (p === '/token') {
      const f = new URLSearchParams(body.toString());
      if (f.get('grant_type') === 'authorization_code') {
        const ok = f.get('code') === 'good-code' && crypto.createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') === state.challenge;
        if (!ok) return json(res, 400, { error: 'invalid_grant' });
        state.tokensIssued++;
        return json(res, 200, { access_token: 'at-1', expires_in: 1, refresh_token: 'rt-1' }); // short-lived: every call refreshes
      }
      if (f.get('grant_type') === 'refresh_token') {
        if (state.revoked || f.get('refresh_token') !== 'rt-1') return json(res, 400, { error: 'invalid_grant' });
        state.tokensIssued++;
        return json(res, 200, { access_token: `at-${state.tokensIssued}`, expires_in: 1 });
      }
    }
    if (p === '/revoke') { state.revokeCalls++; return json(res, 200, {}); }

    // Google's resumable-upload session URL is pre-authorised: no bearer token is sent to it.
    const sess = /^\/upload\/session\/(.+)$/.exec(p);
    if (sess && req.method === 'PUT') {
      const f = state.files.get(sess[1])!;
      f.data = body;
      f.modifiedTime = now();
      state.uploads++;
      return json(res, 200, view(f));
    }

    if (!req.headers.authorization?.startsWith('Bearer at-')) return json(res, 401, { error: { message: 'bad token' } });

    if (p === '/drive/about') return json(res, 200, { user: { emailAddress: 'owner@example.com' } });

    if (p === '/drive/files' && req.method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const parent = /'([^']+)' in parents/.exec(q)?.[1];
      const nameEq = /name='([^']+)'/.exec(q)?.[1];
      const contains = /name contains '([^']+)'/.exec(q)?.[1];
      let list = [...state.files.values()];
      if (q.includes('google-apps.folder')) list = list.filter((f) => f.folder && f.name === nameEq);
      else {
        list = list.filter((f) => !f.folder);
        if (parent) list = list.filter((f) => f.parents.includes(parent));
        if (nameEq) list = list.filter((f) => f.name === nameEq);
        if (contains) list = list.filter((f) => f.name.includes(contains));
      }
      list.sort((a, b) => b.createdTime.localeCompare(a.createdTime));
      return json(res, 200, { files: list.map(view) });
    }
    if (p === '/drive/files' && req.method === 'POST') {
      const m = JSON.parse(body.toString());
      const id = `folder-${++state.seq}`;
      state.files.set(id, { id, name: m.name, parents: [], data: Buffer.alloc(0), createdTime: now(), modifiedTime: now(), appProperties: {}, folder: true });
      return json(res, 200, { id });
    }
    const one = /^\/drive\/files\/([^/]+)$/.exec(p);
    if (one && req.method === 'GET') {
      const f = state.files.get(one[1]);
      if (!f) return json(res, 404, { error: { message: 'not found' } });
      if (url.searchParams.get('alt') === 'media') { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return res.end(f.data); }
      return json(res, 200, { id: f.id, trashed: false });
    }
    if (one && req.method === 'DELETE') { state.files.delete(one[1]); res.writeHead(204); return res.end(); }

    // resumable upload start: POST creates, PATCH replaces the content (and merges metadata) of an existing file
    if (p === '/upload/files' && req.method === 'POST') {
      const meta = JSON.parse(body.toString());
      const id = `file-${++state.seq}`;
      state.files.set(id, { id, name: meta.name, parents: meta.parents ?? [], data: Buffer.alloc(0), createdTime: now(), modifiedTime: now(), appProperties: meta.appProperties ?? {} });
      res.writeHead(200, { Location: `${base}/upload/session/${id}` });
      return res.end();
    }
    const patch = /^\/upload\/files\/([^/]+)$/.exec(p);
    if (patch && req.method === 'PATCH') {
      const f = state.files.get(patch[1]);
      if (!f) return json(res, 404, { error: { message: 'not found' } });
      const meta = JSON.parse(body.toString() || '{}');
      if (meta.appProperties) f.appProperties = { ...f.appProperties, ...meta.appProperties };
      res.writeHead(200, { Location: `${base}/upload/session/${f.id}` });
      return res.end();
    }
    json(res, 404, { error: { message: `unhandled ${req.method} ${p}` } });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    base,
    state,
    env: {
      GOOGLE_AUTH_URL: `${base}/auth`, GOOGLE_TOKEN_URL: `${base}/token`, GOOGLE_REVOKE_URL: `${base}/revoke`,
      GOOGLE_API_BASE: `${base}/drive`, GOOGLE_UPLOAD_BASE: `${base}/upload`,
    },
    /** Dated backups only. */
    backups: () => [...state.files.values()].filter((f) => !f.folder && f.name.startsWith('billing-')),
    latest: () => [...state.files.values()].find((f) => f.name === 'billbook-latest.db.gz'),
    close() { server.closeAllConnections(); server.close(); },
  };
}
export type FakeGoogle = Awaited<ReturnType<typeof startFakeGoogle>>;
