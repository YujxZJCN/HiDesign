import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSanitizedBrowserEnv } from './localCliRuntime';
import { sanitizeDeadProxyAndCaEnv } from './networkTransport';
import {
  acquireBrowserSlot,
  activeBrowserProcs,
  findHeadlessBrowserBinary,
  killBrowserProcessTree,
  MinimalCdpClient,
  registerBrowserExitCleanup,
} from './websiteBrowserCapture';

const ALLOWED_PDF_FONT_ORIGINS = new Set([
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
  'https://fonts.bunny.net',
  'https://use.typekit.net',
  'https://p.typekit.net',
  'https://fonts.font.im',
  'https://fonts.gstatic.font.im',
]);

export interface FallbackPdfSection {
  id: string;
  title: string;
  lines: string[];
}

export interface RenderProductSpecPdfOptions {
  html: string;
  documentTitle: string;
  subtitle?: string;
  sections: FallbackPdfSection[];
  timeoutMs?: number;
  executablePathOverride?: string;
  env?: Record<string, string | undefined>;
  onBlockedSubrequest?: (url: string) => void;
}

export interface RenderProductSpecPdfResult {
  pdfBuffer: Buffer;
  renderer: 'chromium-cdp' | 'pure-node-fallback';
  browserName?: string;
  blockedSubrequests: string[];
}

function isAllowedPdfResourceUrl(rawUrl: string): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  if (trimmed === 'about:blank' || trimmed === 'about:srcdoc') return true;
  if (/^(?:data|blob):/i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return ALLOWED_PDF_FONT_ORIGINS.has(parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

const VIRTUAL_PDF_ORIGIN = 'https://hidesign-pdf.invalid';
const VIRTUAL_PDF_ROOT_DOC_URL = `${VIRTUAL_PDF_ORIGIN}/__spec_document.html`;

function deduplicateLargeInlineBase64Assets(rawHtml: string): {
  html: string;
  virtualAssets: Map<string, { mime: string; b64: string }>;
} {
  const virtualAssets = new Map<string, { mime: string; b64: string }>();
  if (!rawHtml || rawHtml.length < 32_768) {
    return { html: rawHtml || '', virtualAssets };
  }
  const urlByHash = new Map<string, string>();
  const html = rawHtml.replace(
    /data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/=]{16384,})/g,
    (_full, rawMime: string, b64: string) => {
      const mime = rawMime.trim().toLowerCase() || 'application/octet-stream';
      const digest = crypto.createHash('sha256').update(mime).update(':').update(b64).digest('hex').slice(0, 28);
      let url = urlByHash.get(digest);
      if (!url) {
        url = `${VIRTUAL_PDF_ORIGIN}/__asset_${digest}`;
        urlByHash.set(digest, url);
        virtualAssets.set(url, { mime, b64 });
      }
      return url;
    }
  );
  return { html, virtualAssets };
}

function escapeHeaderHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function renderHtmlViaHeadlessChromiumPdf(
  opts: RenderProductSpecPdfOptions
): Promise<RenderProductSpecPdfResult | null> {
  const browser = findHeadlessBrowserBinary(opts.executablePathOverride, opts.env);
  if (!browser) return null;

  const timeoutMs = Math.max(5_000, Math.min(opts.timeoutMs ?? 22_000, 45_000));
  const deadlineMs = Date.now() + timeoutMs;
  const remaining = () => Math.max(300, deadlineMs - Date.now());
  const blockedSubrequests: string[] = [];

  let releaseSlot: (() => void) | null = null;
  try {
    releaseSlot = await acquireBrowserSlot(timeoutMs);
  } catch {
    return null;
  }

  let userDataDir: string | null = null;
  let proc: ChildProcess | null = null;
  let cdp: MinimalCdpClient | null = null;

  try {
    registerBrowserExitCleanup();
    userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-spec-pdf-'));

    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${userDataDir}`,
      '--incognito',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--disable-default-apps',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-translate',
      '--disable-component-update',
      '--mute-audio',
      '--hide-scrollbars',
      '--window-size=1280,900',
      '--force-device-scale-factor=1',
    ];
    const envForCheck = opts.env || process.env;
    const runningInLinuxContainer =
      process.platform === 'linux' &&
      ((typeof process.getuid === 'function' && process.getuid() === 0) ||
        /^(1|true|yes|on)$/i.test((envForCheck.HIDESIGN_BROWSER_NO_SANDBOX || '').trim()) ||
        Boolean((envForCheck.KUBERNETES_SERVICE_HOST || '').trim()) ||
        fsSync.existsSync('/.dockerenv') ||
        fsSync.existsSync('/run/.containerenv'));
    if (runningInLinuxContainer) {
      args.push('--no-sandbox', '--disable-setuid-sandbox');
    }
    args.push('about:blank');

    const browserEnv: NodeJS.ProcessEnv = buildSanitizedBrowserEnv(process.env);
    await sanitizeDeadProxyAndCaEnv(browserEnv);
    proc = spawn(browser.executablePath, args, {
      env: browserEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: process.platform !== 'win32',
    });
    activeBrowserProcs.add(proc);

    const wsUrl = await new Promise<string>((resolve, reject) => {
      let stderrBuf = '';
      let settled = false;
      const launchTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Headless browser PDF launch timed out'));
      }, Math.min(6_500, remaining()));

      const onData = (chunk: Buffer) => {
        if (settled) return;
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 32_768) {
          stderrBuf = stderrBuf.slice(-16_384);
        }
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/);
        if (m) {
          settled = true;
          clearTimeout(launchTimer);
          resolve(m[1]);
        }
      };
      const onExit = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(launchTimer);
        reject(new Error(`Headless browser exited early (code=${code})`));
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(launchTimer);
        reject(err);
      };

      proc!.stderr?.on('data', onData);
      proc!.once('exit', onExit);
      proc!.once('error', onError);
    });

    proc.stderr?.resume();
    cdp = await MinimalCdpClient.connect(wsUrl, Math.min(4_000, remaining()));

    await cdp
      .send('Browser.setDownloadBehavior', { behavior: 'deny' }, undefined, 2_000)
      .catch(() => undefined);

    const targetRes = await cdp.send('Target.createTarget', { url: 'about:blank' }, undefined, 3_000);
    const targetId = String(targetRes.targetId || '');
    const attachRes = await cdp.send(
      'Target.attachToTarget',
      { targetId, flatten: true },
      undefined,
      3_000
    );
    const sessionId = String(attachRes.sessionId || '');

    await Promise.all([
      cdp.send('Page.enable', {}, sessionId, 3_000),
      cdp.send('Network.enable', {}, sessionId, 3_000),
      cdp.send('Runtime.enable', {}, sessionId, 3_000),
      cdp
        .send(
          'Emulation.setDeviceMetricsOverride',
          { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false },
          sessionId,
          3_000
        )
        .catch(() => undefined),
    ]);

    // Deduplicate large repeated Base64 data URIs (e.g. multi-MB .woff2 brand fonts across
    // 2 * N_screens light/dark <iframe srcdoc="..."> viewports) and serve the root document via
    // synthetic HTTPS origin so Chromium allocates a valid SiteInstance (`has_site_ == true`)
    // without crashing OOPIF sandboxed `srcdoc` child frames on `about:blank`.
    const { html: dedupedHtml, virtualAssets } = deduplicateLargeInlineBase64Assets(opts.html);
    const rootDocBodyB64 = Buffer.from(dedupedHtml, 'utf8').toString('base64');

    // Strict SSRF + local-file lockdown during PDF rendering
    let browserLevelFetch = true;
    try {
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, undefined, 3_000);
    } catch {
      browserLevelFetch = false;
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId, 3_000);
    }

    cdp.on('Fetch.requestPaused', (params, sid) => {
      if (browserLevelFetch ? sid !== undefined : sid !== sessionId) return;
      const replySid = browserLevelFetch ? undefined : sessionId;
      const requestId = String(params.requestId || '');
      const req = (params.request || {}) as { url?: string };
      const reqUrl = String(req.url || '');
      if (reqUrl === VIRTUAL_PDF_ROOT_DOC_URL) {
        void cdp
          ?.send(
            'Fetch.fulfillRequest',
            {
              requestId,
              responseCode: 200,
              responseHeaders: [
                { name: 'Content-Type', value: 'text/html; charset=utf-8' },
                { name: 'Cache-Control', value: 'no-store' },
              ],
              body: rootDocBodyB64,
            },
            replySid,
            4_000
          )
          .catch(() => undefined);
        return;
      }
      const virtualAsset = virtualAssets.get(reqUrl);
      if (virtualAsset) {
        void cdp
          ?.send(
            'Fetch.fulfillRequest',
            {
              requestId,
              responseCode: 200,
              responseHeaders: [
                { name: 'Content-Type', value: virtualAsset.mime },
                { name: 'Access-Control-Allow-Origin', value: '*' },
                { name: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
              ],
              body: virtualAsset.b64,
            },
            replySid,
            5_000
          )
          .catch(() => undefined);
        return;
      }
      if (isAllowedPdfResourceUrl(reqUrl)) {
        void cdp
          ?.send('Fetch.continueRequest', { requestId }, replySid, 2_000)
          .catch(() => undefined);
      } else {
        blockedSubrequests.push(reqUrl);
        opts.onBlockedSubrequest?.(reqUrl);
        void cdp
          ?.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, replySid, 2_000)
          .catch(() => undefined);
      }
    });

    cdp.on('Page.javascriptDialogOpening', (_params, sid) => {
      if (sid !== sessionId) return;
      void cdp?.send('Page.handleJavaScriptDialog', { accept: false }, sessionId, 1_500).catch(() => undefined);
    });

    await cdp
      .send(
        'Page.addScriptToEvaluateOnNewDocument',
        {
          source: `
            window.__hdPdfFontsReadyCount = 0;
            window.addEventListener('message', function(ev) {
              if (ev && ev.data && ev.data.type === 'HIDESIGN_THUMB_FONTS_READY') {
                window.__hdPdfFontsReadyCount = (window.__hdPdfFontsReadyCount || 0) + 1;
              }
            });
          `,
        },
        sessionId,
        2_000
      )
      .catch(() => undefined);

    await cdp.send(
      'Page.navigate',
      { url: VIRTUAL_PDF_ROOT_DOC_URL },
      sessionId,
      Math.min(8_000, remaining())
    );

    // Settle root document load, fonts, and any embedded srcdoc prototype screen frames
    await cdp
      .send(
        'Runtime.evaluate',
        {
          awaitPromise: true,
          returnByValue: true,
          expression: `(async () => {
            try {
              if (document.readyState !== 'complete') {
                await new Promise(resolve => {
                  window.addEventListener('load', () => resolve(true), { once: true });
                  setTimeout(() => resolve(false), 3200);
                });
              }
              if (document.fonts && document.fonts.ready) {
                await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 1500))]);
              }
              const frames = Array.from(document.querySelectorAll('iframe'));
              if (frames.length > 0) {
                let fontsReadyCount = Number(window.__hdPdfFontsReadyCount || 0);
                let resolveAllFrameFonts = null;
                const allFrameFontsPromise = new Promise(resolve => {
                  resolveAllFrameFonts = resolve;
                });
                const onFrameMsg = ev => {
                  if (ev && ev.data && ev.data.type === 'HIDESIGN_THUMB_FONTS_READY') {
                    fontsReadyCount = Math.max(fontsReadyCount + 1, Number(window.__hdPdfFontsReadyCount || 0));
                    if (fontsReadyCount >= frames.length && resolveAllFrameFonts) {
                      resolveAllFrameFonts(true);
                    }
                  }
                };
                window.addEventListener('message', onFrameMsg);
                try {
                  await Promise.race([
                    Promise.all(frames.map(f => new Promise(resolve => {
                      if (f.dataset && f.dataset.hdLoaded === '1') {
                        resolve(true);
                        return;
                      }
                      try {
                        if (f.contentDocument && f.contentDocument.readyState === 'complete') {
                          resolve(true);
                          return;
                        }
                      } catch {}
                      f.addEventListener('load', () => resolve(true), { once: true });
                      setTimeout(() => resolve(false), 1800);
                    }))),
                    new Promise(r => setTimeout(r, 2200)),
                  ]);
                  fontsReadyCount = Math.max(fontsReadyCount, Number(window.__hdPdfFontsReadyCount || 0));
                  if (fontsReadyCount < frames.length) {
                    await Promise.race([
                      allFrameFontsPromise,
                      new Promise(r => setTimeout(r, 2200)),
                    ]);
                  }
                } finally {
                  window.removeEventListener('message', onFrameMsg);
                }
              }
              await new Promise(r => setTimeout(r, 150));
            } catch {}
            return true;
          })()`,
        },
        sessionId,
        Math.min(6_000, remaining())
      )
      .catch(() => undefined);

    const safeHeaderTitle = escapeHeaderHtml(opts.documentTitle).slice(0, 90);
    const pdfRes = await cdp.send(
      'Page.printToPDF',
      {
        landscape: false,
        displayHeaderFooter: true,
        printBackground: true,
        preferCSSPageSize: true,
        generateDocumentOutline: true,
        paperWidth: 8.27,
        paperHeight: 11.69,
        marginTop: 0.45,
        marginBottom: 0.5,
        marginLeft: 0.4,
        marginRight: 0.4,
        headerTemplate: `<div style="width:100%;font-size:8px;color:#8a8880;padding:0 28px;display:flex;justify-content:space-between;font-family:-apple-system,sans-serif;"><span>HiDesign Specification</span><span>${safeHeaderTitle}</span></div>`,
        footerTemplate: `<div style="width:100%;font-size:8px;color:#8a8880;padding:0 28px;display:flex;justify-content:space-between;font-family:-apple-system,sans-serif;"><span>Generated by HiDesign</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
      },
      sessionId,
      Math.min(12_000, remaining())
    );

    const b64 = typeof pdfRes.data === 'string' ? pdfRes.data : '';
    if (!b64) return null;
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < 64 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      return null;
    }

    return {
      pdfBuffer: buf,
      renderer: 'chromium-cdp',
      browserName: browser.browserName,
      blockedSubrequests,
    };
  } catch {
    return null;
  } finally {
    if (cdp) {
      await cdp.send('Browser.close', {}, undefined, 500).catch(() => undefined);
      cdp.close();
    }
    if (proc) {
      await killBrowserProcessTree(proc);
    }
    if (userDataDir) {
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
    }
    releaseSlot?.();
  }
}

// ============================================================================
// Pure-Node Standards-Compliant Multi-Page PDF 1.4 Fallback (with /Outlines Bookmarks & Unicode/CJK)
// ============================================================================

function encodeUtf16BeHex(text: string, includeBom = false): string {
  const clean = String(text || '').replace(/[\0-\x08\x0b\x0c\x0e-\x1f]/g, ' ');
  const parts: string[] = [];
  if (includeBom) parts.push('FEFF');
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    parts.push(code.toString(16).toUpperCase().padStart(4, '0'));
  }
  return `<${parts.join('')}>`;
}

function escapePdfAsciiLiteral(text: string): string {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7e]/g, '?');
}

function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7e) return true;
  }
  return false;
}

function estimateVisualCols(text: string): number {
  let cols = 0;
  for (const ch of text) {
    cols += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  }
  return cols;
}

function wrapVisualTextLines(rawLine: string, maxCols: number): string[] {
  const trimmed = String(rawLine ?? '').replace(/\t/g, '  ');
  if (!trimmed) return [''];
  if (estimateVisualCols(trimmed) <= maxCols) return [trimmed];
  const out: string[] = [];
  let cur = '';
  let curCols = 0;
  for (const ch of trimmed) {
    const w = ch.charCodeAt(0) > 0x7f ? 2 : 1;
    if (curCols + w > maxCols && cur.length > 0) {
      out.push(cur);
      cur = ch;
      curCols = w;
    } else {
      cur += ch;
      curCols += w;
    }
  }
  if (cur) out.push(cur);
  return out;
}

interface PdfPageSpec {
  sectionTitle: string;
  sectionIndex: number;
  isFirstPageOfSection: boolean;
  commands: string[];
}

/**
 * Pure-Node zero-dependency multi-page PDF 1.4 generator with `/Outlines` bookmark tree,
 * Helvetica + Adobe-GB1 UTF-16BE CJK CIDFont resources, vector header/card geometry,
 * and exact binary xref offsets. Guarantees `/api/projects/[id]/export?format=spec-pdf`
 * always delivers a valid multi-page PDF even on hosts without Chromium installed.
 */
export function buildFallbackSpecPdfBuffer(opts: {
  documentTitle: string;
  subtitle?: string;
  sections: FallbackPdfSection[];
}): Buffer {
  const PAGE_W = 595.28; // A4 width pt
  const PAGE_H = 841.89; // A4 height pt
  const MARGIN_X = 44;
  const TOP_Y = PAGE_H - 64;
  const BOTTOM_Y = 54;

  const drawTextCmd = (
    text: string,
    x: number,
    y: number,
    size: number,
    bold = false,
    rgb: [number, number, number] = [0.09, 0.09, 0.08]
  ): string => {
    const colorOp = `${rgb[0].toFixed(3)} ${rgb[1].toFixed(3)} ${rgb[2].toFixed(3)} rg`;
    if (hasNonAscii(text)) {
      const hex = encodeUtf16BeHex(text, false);
      return `BT ${colorOp} /F3 ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td ${hex} Tj ET`;
    }
    const fontKey = bold ? '/F2' : '/F1';
    return `BT ${colorOp} ${fontKey} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${escapePdfAsciiLiteral(text)}) Tj ET`;
  };

  const pages: PdfPageSpec[] = [];
  const safeSections: FallbackPdfSection[] =
    opts.sections.length > 0
      ? opts.sections
      : [{ id: 'overview', title: opts.documentTitle || 'Product Specification', lines: [opts.subtitle || ''] }];

  // Page 1: Cover + Table of Contents summary + first section start
  let currentCmds: string[] = [];
  let cursorY = TOP_Y;

  // Vector dark cover banner
  currentCmds.push('0.094 0.090 0.082 rg');
  currentCmds.push(`${MARGIN_X} ${(PAGE_H - 134).toFixed(2)} ${(PAGE_W - MARGIN_X * 2).toFixed(2)} 82 re f`);
  currentCmds.push(drawTextCmd('HiDesign Product Specification', MARGIN_X + 18, PAGE_H - 80, 10, true, [0.78, 0.77, 0.74]));
  currentCmds.push(
    drawTextCmd(
      (opts.documentTitle || 'Product Specification').slice(0, 56),
      MARGIN_X + 18,
      PAGE_H - 103,
      17,
      true,
      [0.98, 0.98, 0.96]
    )
  );
  if (opts.subtitle) {
    currentCmds.push(
      drawTextCmd(opts.subtitle.slice(0, 82), MARGIN_X + 18, PAGE_H - 122, 9.5, false, [0.82, 0.81, 0.78])
    );
  }
  cursorY = PAGE_H - 162;

  const sectionStartPageIndices: number[] = [];

  safeSections.forEach((sec, secIdx) => {
    // Start major prototype/wireframe sections or low-space sections on a fresh page so multi-page PDF structure & bookmarks map cleanly
    const needsFreshPage =
      (secIdx > 0 && cursorY < BOTTOM_Y + 130) || (secIdx >= 1 && currentCmds.length > 28);
    if (needsFreshPage) {
      pages.push({
        sectionTitle: safeSections[Math.max(0, secIdx - 1)].title,
        sectionIndex: Math.max(0, secIdx - 1),
        isFirstPageOfSection: false,
        commands: currentCmds,
      });
      currentCmds = [];
      cursorY = TOP_Y;
    }

    sectionStartPageIndices[secIdx] = pages.length;

    // Section heading pill background + divider rule
    currentCmds.push('0.957 0.953 0.937 rg');
    currentCmds.push(`${MARGIN_X} ${(cursorY - 6).toFixed(2)} ${(PAGE_W - MARGIN_X * 2).toFixed(2)} 24 re f`);
    currentCmds.push(drawTextCmd(`${secIdx + 1}. ${sec.title}`, MARGIN_X + 10, cursorY + 2, 12, true, [0.09, 0.09, 0.08]));
    cursorY -= 24;

    for (const rawLine of sec.lines) {
      const wrapped = wrapVisualTextLines(rawLine, 78);
      for (const line of wrapped) {
        if (cursorY < BOTTOM_Y + 18) {
          pages.push({
            sectionTitle: sec.title,
            sectionIndex: secIdx,
            isFirstPageOfSection: sectionStartPageIndices[secIdx] === pages.length,
            commands: currentCmds,
          });
          currentCmds = [];
          cursorY = TOP_Y;
        }
        if (!line) {
          cursorY -= 8;
          continue;
        }
        const isSubhead = line.startsWith('### ') || line.startsWith('• ');
        const cleanText = line.startsWith('### ') ? line.slice(4) : line;
        currentCmds.push(
          drawTextCmd(
            cleanText,
            MARGIN_X + 4,
            cursorY,
            isSubhead ? 10.5 : 9.5,
            line.startsWith('### '),
            line.startsWith('### ') ? [0.1, 0.1, 0.09] : [0.24, 0.24, 0.22]
          )
        );
        cursorY -= isSubhead ? 15.5 : 13.5;
      }
    }
    cursorY -= 12;
  });

  if (currentCmds.length > 0 || pages.length === 0) {
    const lastIdx = safeSections.length - 1;
    if (sectionStartPageIndices[lastIdx] === undefined) {
      sectionStartPageIndices[lastIdx] = pages.length;
    }
    pages.push({
      sectionTitle: safeSections[lastIdx].title,
      sectionIndex: lastIdx,
      isFirstPageOfSection: sectionStartPageIndices[lastIdx] === pages.length,
      commands: currentCmds,
    });
  }

  // Stamp running header & page number footer on every page
  pages.forEach((p, idx) => {
    p.commands.push('0.88 0.87 0.85 RG 0.5 w');
    p.commands.push(`${MARGIN_X} ${(BOTTOM_Y - 12).toFixed(2)} m ${(PAGE_W - MARGIN_X).toFixed(2)} ${(BOTTOM_Y - 12).toFixed(2)} l S`);
    p.commands.push(
      drawTextCmd(
        `HiDesign Specification  |  Page ${idx + 1} of ${pages.length}`,
        MARGIN_X,
        BOTTOM_Y - 26,
        8,
        false,
        [0.52, 0.51, 0.48]
      )
    );
  });

  // Assemble PDF object graph:
  // 1: Catalog
  // 2: Pages
  // 3: Font F1 (Helvetica)
  // 4: Font F2 (Helvetica-Bold)
  // 5: Font F3 (Type0 UniGB-UTF16-H CIDFont for Chinese/Unicode)
  // 6: Descendant CIDFont (STSong-Light / Adobe-GB1)
  // 7: Outlines root
  // 8 .. 8 + N_SECTIONS - 1: Outline items
  // Next: Page & Contents pairs
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length; // 1-based PDF object number
  };

  const catalogObjId = addObj(''); // 1 placeholder
  const pagesObjId = addObj(''); // 2 placeholder
  const f1ObjId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2ObjId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const f3ObjId = addObj(''); // 5 placeholder
  const cidFontObjId = addObj(
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>'
  );
  objects[f3ObjId - 1] = `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UTF16-H /DescendantFonts [${cidFontObjId} 0 R] >>`;

  const outlinesRootId = addObj('');
  const outlineItemIds: number[] = safeSections.map(() => addObj(''));

  const pageObjIds: number[] = [];
  for (const page of pages) {
    const streamBody = page.commands.join('\n');
    const byteLen = Buffer.byteLength(streamBody, 'latin1');
    const contentObjId = addObj(`<< /Length ${byteLen} >>\nstream\n${streamBody}\nendstream`);
    const pageObjId = addObj(
      `<< /Type /Page /Parent ${pagesObjId} 0 R /MediaBox [0 0 ${PAGE_W.toFixed(2)} ${PAGE_H.toFixed(2)}] /Resources << /Font << /F1 ${f1ObjId} 0 R /F2 ${f2ObjId} 0 R /F3 ${f3ObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>`
    );
    pageObjIds.push(pageObjId);
  }

  // Wire Outline bookmarks to target page objects
  safeSections.forEach((sec, idx) => {
    const targetPageIdx = Math.min(pageObjIds.length - 1, Math.max(0, sectionStartPageIndices[idx] ?? 0));
    const targetPageObjId = pageObjIds[targetPageIdx];
    const prevPart = idx > 0 ? ` /Prev ${outlineItemIds[idx - 1]} 0 R` : '';
    const nextPart = idx < outlineItemIds.length - 1 ? ` /Next ${outlineItemIds[idx + 1]} 0 R` : '';
    const titleHex = encodeUtf16BeHex(`${idx + 1}. ${sec.title}`, true);
    objects[outlineItemIds[idx] - 1] =
      `<< /Title ${titleHex} /Parent ${outlinesRootId} 0 R${prevPart}${nextPart} /Dest [${targetPageObjId} 0 R /XYZ 0 ${PAGE_H.toFixed(2)} null] >>`;
  });

  objects[outlinesRootId - 1] =
    outlineItemIds.length > 0
      ? `<< /Type /Outlines /First ${outlineItemIds[0]} 0 R /Last ${outlineItemIds[outlineItemIds.length - 1]} 0 R /Count ${outlineItemIds.length} >>`
      : '<< /Type /Outlines /Count 0 >>';

  objects[pagesObjId - 1] =
    `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>`;

  objects[catalogObjId - 1] =
    `<< /Type /Catalog /Pages ${pagesObjId} 0 R /Outlines ${outlinesRootId} 0 R /PageMode /UseOutlines >>`;

  const chunks: Buffer[] = [];
  let offset = 0;
  const pushAscii = (str: string) => {
    const b = Buffer.from(str, 'latin1');
    chunks.push(b);
    offset += b.length;
  };

  pushAscii('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  const xrefOffsets: number[] = [0];
  objects.forEach((body, idx) => {
    xrefOffsets.push(offset);
    pushAscii(`${idx + 1} 0 obj\n${body}\nendobj\n`);
  });

  const xrefStart = offset;
  pushAscii(`xref\n0 ${objects.length + 1}\n`);
  pushAscii('0000000000 65535 f \n');
  for (let i = 1; i <= objects.length; i += 1) {
    pushAscii(`${String(xrefOffsets[i]).padStart(10, '0')} 00000 n \n`);
  }

  const titleHex = encodeUtf16BeHex(opts.documentTitle || 'HiDesign Product Specification', true);
  pushAscii(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogObjId} 0 R /Info << /Title ${titleHex} /Producer (HiDesign Spec Exporter) >> >>\nstartxref\n${xrefStart}\n%%EOF\n`
  );

  return Buffer.concat(chunks);
}

/**
 * Renders a merged multi-page Product Specification PDF via Headless Chromium CDP (`Page.printToPDF`
 * with `generateDocumentOutline: true`) when available on the host, seamlessly degrading to the
 * pure-Node multi-page PDF 1.4 generator when Chromium is absent or disabled.
 */
export async function renderProductSpecPdfBuffer(
  opts: RenderProductSpecPdfOptions
): Promise<RenderProductSpecPdfResult> {
  const chromiumRes = await renderHtmlViaHeadlessChromiumPdf(opts);
  if (chromiumRes) {
    return chromiumRes;
  }
  const fallbackBuf = buildFallbackSpecPdfBuffer({
    documentTitle: opts.documentTitle,
    subtitle: opts.subtitle,
    sections: opts.sections,
  });
  return {
    pdfBuffer: fallbackBuf,
    renderer: 'pure-node-fallback',
    blockedSubrequests: [],
  };
}
