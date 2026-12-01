# BillBook — GST Invoicing & Quotation (local SQLite)

Status: **server, schema, GST engine, PDF pipeline, and the React client are implemented.** 25 server tests pass and the full browser flow (login → forced password change → company → client → product → quotation → convert → PDF → logout) was verified end-to-end in Chrome.

## 1. Architecture

```
BillBook/
├─ package.json            npm workspaces (server, later client)
├─ shared/                 PURE TS, no deps — imported by server AND client (live totals in the UI == server totals)
│  ├─ money.ts             paise math, formatINR (1,03,000.00), rupeesToPaise
│  ├─ gst.ts               computeTotals(): CGST/SGST vs IGST, HSN summary, round-off
│  ├─ numberToWords.ts     Indian words (Crore/Lakh/Thousand)
│  └─ gstin.ts             state codes, GSTIN checksum, PAN
├─ server/                 Node 22.22, Express 5, node:sqlite, runs TS natively (type stripping, no build step)
│  ├─ src/
│  │  ├─ config.ts  index.ts  app.ts
│  │  ├─ db/        schema.sql  connection.ts (pragmas, migrate, withTransaction)
│  │  ├─ services/  documents.ts (ACID create/update/convert)  backup.ts  auth.ts  pdf.ts
│  │  ├─ routes/    auth.ts  masters.ts  documents.ts  backups.ts
│  │  ├─ middleware/http.ts   auth guard, same-origin guard, error mapping
│  │  ├─ templates/document.html.ts   A4 GST layout (HTML/CSS)
│  │  ├─ schemas.ts           zod request validation
│  │  └─ scripts/seed.ts      default admin
│  └─ test/                   node:test — shared math, transactions, API, backup, PDF
├─ client/                 (planned) Vite + React + TS + Tailwind
├─ data/                   (legacy) old project-local data; the default is now %APPDATA%\BillBook\data — see §9
└─ uploads/                (legacy) old project-local uploads; default is %APPDATA%\BillBook\uploads
```

Runtime: one Node process serves `/api/*` and, in production, the built SPA from `client/dist` (same origin → HTTP-only SameSite=Strict cookie, no CORS). In development Vite proxies `/api` to `127.0.0.1:4000`. The server binds to `127.0.0.1` only.

**Key decisions**

| Concern | Decision | Why |
|---|---|---|
| SQLite driver | built-in `node:sqlite` (`DatabaseSync`) | No native build on Windows, synchronous, supports `RETURNING`, `VACUUM INTO`. Marked experimental in Node 22 (warning silenced); swapping to `better-sqlite3` only touches `db/connection.ts` + `.prepare().get/run` call sites (same API shape). |
| Money | integer **paise**; qty in **thousandths**; GST rate in **basis points** (1800 = 18%) | No floats anywhere. BigInt used for qty×rate and tax products; half-up rounding. |
| GST rounding | tax computed per **(HSN, rate) group** on summed taxable value; CGST = SGST = taxable×rate/2 | Header totals, HSN table and CGST/SGST rows reconcile to the paisa. Grand total rounded to the rupee; `round_off_paise` stored. |
| Intra vs inter | `seller.state_code == place_of_supply` → CGST+SGST, else IGST | Place of supply defaults to client state; overridable per document. |
| Immutability | seller / bill-to / ship-to **snapshots** (JSON) on each document | Editing a client or company later never alters an issued invoice. |
| Numbering | `sequences` row incremented in the same `BEGIN IMMEDIATE` tx as the insert | Rollback un-consumes the number → gap-free. Documents are **cancelled, never deleted**. |
| Auth | bcrypt (cost 12, `bcryptjs` — pure JS, same hash format as `bcrypt`) + JWT in HTTP-only, SameSite=Strict cookie (Bearer also accepted) | `token_version` column revokes all tokens on password change; login lockout after 5 failures/15 min; generated seed password forces change on first login. |
| PDF | **server-side Puppeteer (Chromium) rendering an HTML/CSS template** | See §6. |

Not covered by design (deliberately out of scope): e-invoice IRN/QR, e-way bill, TCS/TDS, discounts, multi-currency, multi-company, financial-year-reset numbering (`sequences` can be extended with a `fiscal_year` key if you need `INV/25-26/001`).

## 2. Database

Full DDL: [`server/src/db/schema.sql`](server/src/db/schema.sql) (tables: `admins`, `company_profile`, `clients`, `products`, `sequences`, `documents`, `document_items`, `document_tax_summary`). Applied via `PRAGMA user_version` migrations in [`connection.ts`](server/src/db/connection.ts). Highlights:

- Startup pragmas: `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`.
- `STRICT` tables, `CHECK` constraints (doc_type/status pairing, state codes, rate ranges, `json_valid` snapshots).
- `UNIQUE(doc_type, doc_number)`; partial unique index on `source_quotation_id` → a quotation converts **at most once**, enforced by the DB.
- Indexes: `(doc_type, issue_date DESC, id DESC)`, `client_id`, `(doc_type, status)`, name indexes on clients/products.
- `ON DELETE RESTRICT` for document→client; `CASCADE` for items/tax summary; products `SET NULL` (documents keep their own copy of item text/rates).

Statuses — Quotation: `OPEN → ACCEPTED / REJECTED → CONVERTED` (CONVERTED only via the convert endpoint). Invoice: `ISSUED ⇄ PAID`, `→ CANCELLED` (final). Only `OPEN/ACCEPTED/REJECTED` quotations and `ISSUED` invoices are editable.

## 3. Transactions

`withTransaction()` in `connection.ts` wraps `BEGIN IMMEDIATE … COMMIT`, `ROLLBACK` on any throw (IMMEDIATE takes the write lock up front, so concurrent writers wait on `busy_timeout` instead of failing on lock upgrade).

- **Create** (`createDocument`): allocate number (`UPDATE sequences … RETURNING`) → insert header → items → HSN summary, one tx.
- **Update**: status guard → recompute → replace items + summary → header, one tx.
- **Convert** (`convertQuotationToInvoice`): validate quotation → insert invoice (+ items, HSN summary, `INV` counter) → `UPDATE quotation SET status='CONVERTED' … WHERE status IN ('OPEN','ACCEPTED')` and require `changes === 1`, one tx.

Tests prove rollback leaves no header/items/summary rows and **does not burn the number**, including a sabotaged conversion.

**Backups** ([`backup.ts`](server/src/services/backup.ts)): `VACUUM INTO 'data/backups/billing-YYYYMMDD-HHmmss.db'` (online, consistent, compacted, no WAL files; written to `.tmp` then renamed). Runs at startup and every `BACKUP_EVERY_HOURS` (default 24, `0` disables), keeps the newest `BACKUP_KEEP` (14), and is available via `POST /api/backups`. **To restore:** stop the server, replace `data/billing.db` with a snapshot, delete `billing.db-wal/-shm`, start. Also copy `data/backups` off-machine (USB/cloud) — same-disk backups don't survive disk failure.

## 3a. Capacity (measured)

SQLite's hard limits (281 TB file, 2^64 rows) are irrelevant here. Measured on this machine with **500,000 invoices** (1.5 M line items, 438 MB): open an invoice 0.2 ms · create an invoice (full ACID tx) 0.9 ms · first list page 50 ms · date/status-filtered list 3 ms · dashboard for a ~100k-invoice year 0.6 s · free-text search (`LIKE %…%`, full scan) 0.5 s. Roughly 1 KB–2 KB per invoice on disk, so 10,000 invoices/year ≈ 20 MB/year. Schema v2 (auto-applied on startup) adds `uq_documents_number_nocase` and the covering `idx_documents_report`; these took creation from 69 ms to <1 ms and the dashboard from 1.7 s to 0.6 s at that size.

## 4. REST API

Base `/api`. JSON in/out. Errors: `{ "error": { "code", "message", "details?" } }` (400 bad request, 401 unauthenticated, 403 password-change-required / cross-origin, 404, 409 conflict, 422 validation, 429 lockout). All routes except `/health` and `/auth/login` require the session cookie (or `Authorization: Bearer`). Money fields are integer paise; `qty` is a decimal (≤3 dp); `gst_rate_bp` is basis points.

### Auth
| Method | Route | Body → Response |
|---|---|---|
| POST | `/auth/login` | `{username,password}` where `username` may be the username, the verified email, or an Indian mobile (`98765 43210`, `+91…`, `0…`) → `200 {user:{id,username,mustChangePassword}}` + `Set-Cookie: bb_session` (HttpOnly; SameSite=Strict) |
| POST | `/auth/logout` | → `204` (clears cookie) |
| GET | `/auth/me` | → `{user}` |
| POST | `/auth/change-password` | `{current_password,new_password(≥10)}` → `{user}` + fresh cookie (old tokens revoked) |
| POST | `/auth/forgot` | public. `{identifier}` → `{sent:true,hint}` ("o****@g****.com"); emails a 6-digit code to the account's recovery email. `409 RECOVERY_NOT_SET_UP` if no email/SMTP is configured; unknown identifiers get the same `200` (hint `null`) |
| POST | `/auth/reset` | public. `{identifier,code,new_password(≥10)}` → `{ok:true}`; sets the password and revokes every session |

### Account (signed in)
| Method | Route | Body → Response |
|---|---|---|
| GET / PUT | `/account` | `{username,email,mobile,smtp}` / `{username,mobile}` (`mobile` normalised to 10 digits, `""` clears) |
| POST | `/account/email/send-code` | `{email,current_password}` → `{sent,hint}`; the code goes to the *new* address (needs SMTP set up) |
| POST | `/account/email/verify` | `{code}` → `{…account}`; the address is saved only now |
| POST | `/account/email/remove` | `{current_password}` |
| PUT | `/account/smtp` | `{host,port,secure,user,password?,from_email,from_name}` (omit `password` to keep the saved one) |
| POST | `/account/smtp/test` | `{to?}` → `{sent,to}` |

**Password reset design.** Codes are 6 digits from a CSPRNG, valid 10 minutes, single use, burned after 5 wrong tries, at most one send per 60 s and 5 per hour; only a salted SHA-256 of the code is kept (in memory on the PC, in local storage on the phone). The email (SMTP) goes out through *your own* mail account: host/port/login are saved in `data/smtp.json` next to the database, **outside** it (so it never reaches Google Drive), password AES-256-GCM-encrypted with a key derived from the server secret. A recovery email must be proven with a code before it is saved, and changing/removing it needs the current password. If email is not set up, `npm run reset-password` on the PC issues a new one-time password. OTP delivery by SMS is deliberately not implemented (needs a paid, DLT-registered gateway); the `Mailer` interface in `services/otp.ts` is the place to add one.

### Masters
| Method | Route | Body → Response |
|---|---|---|
| GET | `/meta` | → `{states[], gst_rates_bp[], units[]}` |
| GET / PUT | `/company` | PUT `{business_name,address,state_code,gstin,pan,mobile,email,bank_account_name,bank_name,bank_account_no,bank_ifsc,default_terms}` (GSTIN checksum + state match validated) → `{company}` |
| POST / GET / DELETE | `/company/signature` | POST multipart field `signature` (PNG/JPEG ≤1 MB, magic-byte checked) → `{signature_file}`; GET streams image |
| GET / POST | `/clients?q=&include_inactive=` | POST `{name,billing_address,shipping_same_as_billing,shipping_address,gstin,pan,mobile,state_code}` → `201 {client}` |
| GET / PUT / DELETE | `/clients/:id` | DELETE → `409` if documents exist (deactivate with `is_active:false`) |
| GET / POST | `/products?q=&include_inactive=` | POST `{name,description,hsn_sac,unit,default_rate_paise,gst_rate_bp}` → `201 {product}` |
| PUT / DELETE | `/products/:id` | |

### Documents
| Method | Route | Body → Response |
|---|---|---|
| GET | `/documents?type=&status=&q=&from=&to=&client_id=&page=&page_size=` | → `{rows:[{id,doc_type,doc_number,status,issue_date,due_date,grand_total_paise,client_id,client_name}],total,page,pageSize}` |
| POST | `/documents` | `{doc_type:'QUOTATION'\|'TAX_INVOICE',doc_number?,client_id,issue_date,due_date?,place_of_supply_state_code?,notes?,terms?,items:[{product_id?,description,hsn_sac,unit,qty,rate_paise,gst_rate_bp}]}` → `201 {document}`. `doc_number` is optional (auto-assigned if omitted): ≤16 chars of letters/digits/`/`/`-`, unique per type case-insensitively (`409` if taken). A typed number does not consume the counter; auto-numbering skips numbers already used. |
| GET | `/documents/next-number?type=` | → `{doc_number}` — what auto-assignment would produce (for pre-filling the form) |
| GET | `/documents/:id` | → `{document}` = header + `seller/bill_to/ship_to` snapshots + `items[]` + `tax_summary[]` + totals (`subtotal_paise,cgst_paise,sgst_paise,igst_paise,total_tax_paise,round_off_paise,grand_total_paise,amount_in_words`) + `source_quotation_number` / `converted_invoice_id` |
| PUT | `/documents/:id` | same body as POST → `{document}` (`409` if not editable). Send `doc_number` to rename; omit to keep. |
| PATCH | `/documents/:id/status` | `{status}` → `{document}` |
| POST | `/documents/:id/convert` | `{issue_date,due_date?,doc_number?}` → `201 {document: invoice, quotation}` (`409` if already converted/rejected or number taken) |
| GET | `/documents/:id/pdf?copy=original\|duplicate\|triplicate&download=1` | → `application/pdf` (A4) |
| GET | `/documents/:id/preview?copy=` | → the same HTML (iframe preview / debugging) |

### Reports
| Method | Route | Response |
|---|---|---|
| GET | `/reports/overview?fy=2025-26` | `fy` optional (default: current Indian FY, Apr–Mar). → `{fy,from,to,current_fy,fys[],totals,months[12],top_clients[5],quotations,fy_summary[]}`. `months[]` = `{month:'YYYY-MM',invoices,taxable_paise,cgst_paise,sgst_paise,igst_paise,tax_paise,total_paise,paid_paise,outstanding_paise,cancelled}` zero-filled for all 12 months. Tax invoices only, bucketed by invoice date; **cancelled invoices are excluded from amounts** (only counted). Outstanding = total − PAID. |

### Backups
| Method | Route | Response |
|---|---|---|
| POST | `/backups` | `201 {backup:{file,size_bytes,created_at}}` |
| GET | `/backups` | `{backups[]}` newest first |
| GET | `/backups/:file` | file download (name must match `billing-YYYYMMDD-HHmmss.db`) |

## 5. GST & words utilities
[`shared/gst.ts`](shared/gst.ts), [`shared/money.ts`](shared/money.ts), [`shared/numberToWords.ts`](shared/numberToWords.ts), [`shared/gstin.ts`](shared/gstin.ts) — e.g. `formatINR(10300000) → "1,03,000.00"`, `amountInWords(12154000) → "One Lakh Twenty One Thousand Five Hundred Forty Rupees"` (`… and Fifty Paise` when paise exist).

## 6. PDF strategy — recommendation: server-side Puppeteer

| Option | Verdict |
|---|---|
| **Puppeteer (Chromium) + HTML/CSS** ✅ | Full CSS (flex/tables, `@page A4`, repeating table headers, `break-inside`), selectable vector text, `₹` and Indic fonts render correctly, identical output on every client browser, the template is plain HTML you can also preview. Cost: needs Chromium (bundled ~150 MB via `npm i`, or set `PUPPETEER_EXECUTABLE_PATH` to an installed Chrome/Edge — auto-detected on Windows). One shared browser, page-per-request (~100–300 ms after warm-up). |
| Playwright | Equivalent; pick it only if you already use it for E2E. |
| `@react-pdf/renderer` | Own layout engine (no real CSS/tables); a dense bordered GST sheet with a stretching items table and two-pass layout is painful. |
| `html2pdf` / `html2canvas` | Rasterises to an image → blurry, large, unselectable text; pagination is unreliable. Avoid for statutory documents. |

Template: [`server/src/templates/document.html.ts`](server/src/templates/document.html.ts) (inline CSS, no network, HTML-escaped, signature embedded as a data URI). It renders the spec layout: type badge + copy label, seller block + No/Date/Due grid, Bill To / Ship To (GSTIN, PAN, Mobile, Place of Supply), `S.NO./ITEMS/HSN/QTY./RATE/AMOUNT` table that stretches to fill the page, Subtotal + CGST/SGST (or IGST) + Round Off + TOTAL, HSN/SAC breakdown (Taxable, CGST rate/amount, SGST rate/amount, total tax), amount-in-words banner, and a three-column footer (Bank / Terms / Authorized Signatory). Verified: 3 items → 1 page; 40 items → 2 pages with repeated header.

## 7. Running

```
npm install                       # PUPPETEER_SKIP_DOWNLOAD=1 if you will use installed Chrome/Edge
npm run seed                      # creates "admin" with a one-time password (must be changed at first login)
npm run dev                       # API on :4000 + Vite UI on http://localhost:5173  (open this one)
npm run build && npm start        # production-style: one process serves UI + API on http://127.0.0.1:4000
npm test                          # 25 server tests;  npm run typecheck (server + client)
```
Env: `PORT`, `DATA_DIR`, `UPLOAD_DIR`, `JWT_SECRET` (else generated into `data/.jwt_secret`), `JWT_TTL_HOURS`, `COOKIE_SECURE=true` (HTTPS), `BACKUP_EVERY_HOURS`, `BACKUP_KEEP`, `PUPPETEER_EXECUTABLE_PATH`.
Requires Node ≥ 22.18 (native TypeScript type stripping; the server uses `.ts` import specifiers and erasable-only syntax).

## 10. Google Drive: live sync + dated backups

Lives in `server/src/services/drive.ts` (+ `routes/drive.ts`, `client/src/components/DriveSync.tsx`, `LoginSync.tsx`). One Google account, OAuth "installed app" flow with PKCE and the narrow `drive.file` scope (the app only sees files it created). The Client ID/secret you create in Google Cloud and the refresh token are kept in `data/drive.json` (mode 0600) — **not** in the SQLite DB, so they never end up in a backup. Test coverage uses a fake Google server (`server/test/helpers/fakeGoogle.ts`); it has not been run against real Google.

**Why not just put `billing.db` in Drive:** a synced SQLite file (with its `-wal`) corrupts when two devices write. Instead Drive holds one gzip snapshot, `BillBook Backups/billbook-latest.db.gz`, tagged with a random `rev` (Drive `appProperties`), and devices exchange snapshots with a three-way check.

**Decision (every login / "Sync now")** — compare *Drive rev* and *local data fingerprint* against the values recorded at the last sync:

| Drive changed? | This PC changed? | Action |
|---|---|---|
| no | no | nothing |
| no | yes | **push** (upload new snapshot, new rev) |
| yes | no | **pull** at login/manual (local data is first saved as a local backup); background runs only report `remote_newer` |
| yes | yes | **conflict** — nothing is overwritten; user chooses *Use Drive version* (local saved as backup) or *Keep this PC's version* (Drive replaced; Drive keeps old versions for a while) |

First connect with data on both sides and no common base is also a conflict; an empty device simply pulls. The "local changed" test is a SHA-256 over every row of every synced table (all tables except `admins`), taken *before* the snapshot, so a concurrent write can only cause an extra push, never a lost one. Pull merges into the live connection inside one transaction (`ATTACH` + delete/insert per table, FK check, rollback on failure), after migrating an older-schema copy; a copy from a *newer* app version is refused.

**What syncs:** company profile, clients, products, documents (+items, HSN rows), sequences (so invoice numbers continue across devices), and the signature image. **What does not:** `admins` — each device keeps its own login and a sync can never log you out.

**When it runs:** at login (blocking "Syncing with Google Drive…" step + conflict dialog), after any save (debounced, `DRIVE_SYNC_DEBOUNCE_MS`, default 2 min), on logout, and on app quit (bounded wait). Plus optional dated backup copies (`billing-….db.gz`, keep last N) and a manual "Upload a backup copy now".

**Limits to know:** it is "one writer at a time" syncing, not real-time merging — editing on two devices between syncs produces a conflict you resolve by choosing a side. The fingerprint scan costs a few seconds on a ~500k-invoice database. A future Android client must implement the same protocol (download latest → compare `rev`/local change → upload with a new `rev`); `schema` in `appProperties` guards against version mismatch.

**API:** `GET /drive/status`, `PUT /drive/credentials`, `PUT /drive/settings {live_sync,auto_sync,keep_remote}`, `POST /drive/connect` → `{auth_url}`, `GET /drive/callback` (public; authorised only by the one-time OAuth `state`), `POST /drive/sync-cycle {reason:'login'|'manual'}` → `{result:{action},status}`, `POST /drive/resolve {choice:'local'|'drive'}`, `POST /drive/sync` (dated copy), `GET /drive/files`, `POST /drive/disconnect`.

## 9. Windows desktop app (Electron)

`desktop/` wraps the same server + UI in a native Windows app (`BillBook Setup 1.0.0.exe`, NSIS installer, per-user, ~116 MB).

- **How it works:** Electron's main process opens the SQLite DB, runs the Express server in-process on a random `127.0.0.1` port and loads the built UI in a window. esbuild bundles the server + main process into one `dist/main.cjs` (no `node_modules` shipped; `node:sqlite` is built in).
- **PDFs:** rendered by Electron's own Chromium (`webContents.printToPDF`) through the pluggable `HtmlToPdf` interface in `server/src/services/pdf.ts` — same HTML/CSS template, nothing extra to install. The browser-based dev/server mode still uses Puppeteer (lazy-loaded).
- **Data:** `%APPDATA%\BillBook\data` (`billing.db`, `backups\`, `.jwt_secret`) and `%APPDATA%\BillBook\uploads`. **The dev/web server (`npm run dev` / `npm start`) uses the same folder by default**, so the desktop app and the browser version always show the same data and can even run at the same time (SQLite WAL handles multiple processes on one PC; numbering stays gap-free because the counter lives in the DB). Install/uninstall/update never touch it. Override with `DATA_DIR` / `UPLOAD_DIR`, or `BILLBOOK_DATA_ROOT` for the desktop app. Do **not** put this folder inside Google Drive/OneDrive sync.
- **First run:** creates user `admin` and shows a one-time password in a dialog (Copy button); you must change it at first login.
- **Safety:** single-instance lock (two copies would fight over the DB), clean shutdown (stops backups, closes server, checkpoints WAL), links to other sites open in the default browser, menu → *File → Open data folder / backups folder*.
- **Build:** `npm run desktop` (run from source) · `npm run desktop:dist` → `desktop/release/BillBook Setup 1.0.0.exe` (+ `win-unpacked/BillBook.exe`).
- **Not done:** custom app icon (`desktop/build/icon.ico` + `"icon"` in the builder config) and code signing (Windows SmartScreen will warn "unknown publisher" on first install until the app is signed).

`client/` — Vite + React 19 + TypeScript + Tailwind 4 + React Router + TanStack Query. It imports `shared/gst.ts` directly, so the editor's live totals are computed by the same code as the server. Pages: Login, forced Change Password, Company Profile (with signature upload), Clients (Same-as-Billing toggle, GSTIN → state auto-fill), Products, Quotation/Invoice lists (search, status, date filters, paging), Document editor (catalog picker, live CGST/SGST/IGST + HSN summary + words), Document view (PDF open/download, copy type, embedded preview, status actions, convert-to-invoice), Backups.

## 11. Android app (Capacitor, offline-first)

`mobile/` wraps the **same React client** in an Android app. There is no server on the phone: the client is built in *local mode* (`vite build --mode android`, `VITE_LOCAL=true`) and `api()` talks to an in-app engine instead of `fetch('/api')`.

```
React UI (same pages) ── api(method,url,body) ──► LocalEngine (client/src/local/engine.ts)
                                                    ├─ the SAME services as the PC server (documents, reports, masters, zod schemas)
                                                    ├─ SQLite compiled to WebAssembly (sql.js) via a `Db` adapter  (sqljsAdapter.ts)
                                                    ├─ persistence: db bytes in IndexedDB, saved ~300 ms after each change and on pause
                                                    ├─ LocalAuth: per-device password, PBKDF2-SHA256 150k, 5 tries/min (auth.ts)
                                                    ├─ LocalDrive: the Drive live-sync protocol (drive.ts, shared/driveProtocol.ts)
                                                    └─ PDF: pdf-lib vector A4 GST layout (pdf.ts) → Android share sheet
```

- **Same business logic, same rules.** `server/src/db/core.ts` defines a runtime-neutral `Db` interface that both `node:sqlite` and sql.js implement; GST maths, numbering (editable, unique, gap-free counter), conversion, reports and Drive `decide()` are shared code. `server/test/sqljsParity.test.ts` runs them against both engines.
- **Sync with the PC.** Phone and PC use one Drive file (`BillBook Backups/billbook-latest.db.gz`) and the same `rev`/fingerprint three-way decision (push / pull / conflict). `server/test/phoneEngine.test.ts` proves PC → phone → PC round trips against a fake Google server, including conflicts and that `admins` never leave a device. Logins are per device: the first launch asks for a password.
- **Account on the phone.** Same screens as the PC (Account page, Forgot password). Credentials, recovery email and mobile live in the phone's local storage (never synced). Reset codes are e-mailed by a small native plugin (`SmtpPlugin.java`, JavaMail) using the SMTP settings you enter in the app; they are stored only on the phone, unencrypted app-private storage. Minimum password length on the phone is 6.
- **Google sign-in on Android:** OAuth with PKCE (no client secret) through a Chrome Custom Tab; Google redirects to `in.billbook.mobile:/oauth2redirect`, which the manifest intent-filter routes back to the app (`appUrlOpen`).
  1. In the *same* Google Cloud project as the PC app, create **OAuth client ID → Android**: package `in.billbook.mobile`, SHA-1 of the signing key (`cd mobile/android && gradlew signingReport`; debug builds use the debug keystore), and under *Advanced settings* enable **custom URI scheme**.
  2. Paste the Client ID on the Dashboard → Google Drive card in the app. Use the same Google account as on the PC.
- **PDF:** generated on-device with pdf-lib (standard Helvetica: Latin text only, `₹` prints as `Rs.`). Layout mirrors the PC PDF (header badge, seller/meta grid, Bill To/Ship To, paginated items, tax rows, HSN table, words banner, bank/terms/signature). The HTML *preview* in the app is the same template as the PC.
- **Backups on the phone:** last 5 snapshots (taken before every pull/import) with *Restore*; *Export database* shares the `.db`; *Import database* replaces data from a `.db` file.
- **Build:** `npm run android:apk` → `mobile/release/BillBook-debug.apk`. Needs the Android SDK and a **JDK 17–21** (Gradle 8 / AGP 8 do not run on Android Studio's Java 25; the script finds `~/.jdks/*`, `JAVA_HOME`, Program Files). Dev loop in a browser without a phone: `npm run dev:android -w client` (http://localhost:5174, IndexedDB-backed).
- **Limits / not done:** release signing and a Play Store listing; custom icon/splash; Drive/Google behaviour from a real device and Google's acceptance of the custom-scheme redirect are untested here; sync is still "one writer at a time" with conflict choice, not merging.
