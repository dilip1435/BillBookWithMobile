import fs from 'node:fs';
import path from 'node:path';
import type { Browser } from 'puppeteer';
import type { Config } from '../config.ts';
import { renderDocumentHtml, type CopyLabel } from '../templates/document.html.ts';

const CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

/** Turns a complete A4 HTML document into PDF bytes. */
export interface HtmlToPdf {
  render(html: string): Promise<Uint8Array>;
  close?(): Promise<void>;
}

/** Default renderer: one long-lived headless Chromium (Puppeteer), one page per render. Puppeteer is loaded lazily
 *  so hosts that supply their own renderer (the Electron app) never need it installed. */
export function createPuppeteerRenderer(cfg: Pick<Config, 'chromePath'>): HtmlToPdf {
  let browser: Promise<Browser> | null = null;

  const getBrowser = () => {
    browser ??= import('puppeteer')
      .then(async ({ default: puppeteer }) => {
        let exe = cfg.chromePath;
        if (!exe) {
          try {
            if (!fs.existsSync(await Promise.resolve(puppeteer.executablePath()))) exe = CANDIDATES.find((p) => fs.existsSync(p));
          } catch {
            exe = CANDIDATES.find((p) => fs.existsSync(p));
          }
        }
        return puppeteer.launch({ headless: true, executablePath: exe, args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'] });
      })
      .then((b) => {
        b.on('disconnected', () => { browser = null; });
        return b;
      })
      .catch((e) => { browser = null; throw e; });
    return browser;
  };

  return {
    async render(html) {
      const page = await (await getBrowser()).newPage();
      try {
        await page.setJavaScriptEnabled(false);
        await page.setContent(html, { waitUntil: 'load' });
        return await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });
      } finally {
        await page.close();
      }
    },
    async close() {
      if (browser) await (await browser).close().catch(() => {});
      browser = null;
    },
  };
}

export function createPdfService(cfg: Config, renderer: HtmlToPdf = createPuppeteerRenderer(cfg)) {
  function signatureDataUri(file?: string | null): string | null {
    if (!file) return null;
    const p = path.join(cfg.uploadDir, path.basename(file));
    if (!fs.existsSync(p)) return null;
    return `data:${MIME[path.extname(p).toLowerCase()] ?? 'image/png'};base64,${fs.readFileSync(p).toString('base64')}`;
  }
  const html = (doc: Record<string, any>, copyLabel: CopyLabel) =>
    renderDocumentHtml(doc, { copyLabel, signatureDataUri: signatureDataUri(doc.seller?.signature_file) });

  return {
    html,
    render: (doc: Record<string, any>, copyLabel: CopyLabel = 'ORIGINAL FOR RECIPIENT') => renderer.render(html(doc, copyLabel)),
    close: async () => { await renderer.close?.(); },
  };
}
export type PdfService = ReturnType<typeof createPdfService>;
