import { spawn, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseEnvBooleanFlag } from '@hidesign/shared';
import { buildSanitizedBrowserEnv } from './localCliRuntime';
import { sanitizeDeadProxyAndCaEnv } from './networkTransport';
import { assertSafeOutboundUrl, type OutboundUrlGuardOptions } from './urlGuard';

export interface RenderedColorSample {
  hex: string;
  rgba?: string;
  weight: number;
  count?: number;
}

export interface RenderedInteractiveSample {
  text: string;
  tag: string;
  bgHex: string | null;
  bgAlpha: number;
  colorHex: string | null;
  borderHex: string | null;
  gradientColors: string[];
  radiusPx: number;
  isPill: boolean;
  width: number;
  height: number;
  top: number;
  aboveFold: boolean;
  isButtonLike: boolean;
  isFab: boolean;
  isStatusOrNegative: boolean;
}

export interface RenderedFontSample {
  family: string;
  weight: number;
  role: 'display' | 'body';
  fontSize: number;
  loaded: boolean;
}

export interface RenderedRadiusSample {
  px: number;
  weight: number;
  kind: 'button' | 'input' | 'card' | 'other';
  isPill: boolean;
}

export interface RenderedScreenshotColorStats {
  width: number;
  height: number;
  dominantBgHex: string;
  dominantBgRatio: number;
  darkRatio: number;
  lightRatio: number;
  flatAccentColors: Array<{ hex: string; ratio: number; sat: number; lum: number }>;
  flatNeutralColors: Array<{ hex: string; ratio: number; lum: number }>;
}

export interface RenderedWebsiteCapture {
  finalUrl: string;
  pageTitle?: string;
  metaDescription?: string;
  ogSiteName?: string;
  ogTitle?: string;
  themeColor?: string;
  lang?: string;
  htmlTagBgHex?: string | null;
  bodyBgHex?: string | null;
  bodyColorHex?: string | null;
  viewportCanvas: RenderedColorSample[];
  pageCanvas: RenderedColorSample[];
  surfaces: RenderedColorSample[];
  headingColors: RenderedColorSample[];
  bodyTextColors: RenderedColorSample[];
  mutedTextColors: RenderedColorSample[];
  borders: RenderedColorSample[];
  interactive: RenderedInteractiveSample[];
  chromaticElements: Array<{
    hex: string;
    weight: number;
    area: number;
    aboveFold: boolean;
    isInteractive: boolean;
    isFab: boolean;
    isStatusOrNegative: boolean;
    role: string;
  }>;
  fonts: RenderedFontSample[];
  loadedFontFamilies: string[];
  radii: RenderedRadiusSample[];
  pillButtonCount: number;
  nonPillButtonCount: number;
  stylesheetsCount: number;
  cssVarsCount: number;
  resolvedCssVars: Record<string, string>;
  domSvgs?: Array<{
    svg: string;
    inHeader: boolean;
    hint: string;
    width: number;
    height: number;
  }>;
  fontFaceDecls?: Array<{
    family: string;
    url: string;
  }>;
  visibleTextLength: number;
  visibleElementCount: number;
  screenshotPng?: Buffer;
  screenshotStats?: RenderedScreenshotColorStats | null;
  browserName: string;
  elapsedMs: number;
}

export interface BrowserCaptureOptions {
  guard?: OutboundUrlGuardOptions;
  timeoutMs?: number;
  captureScreenshot?: boolean;
  executablePathOverride?: string;
  onProcessSpawned?: (pid: number) => void;
}

export class BrowserCaptureSsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserCaptureSsrfError';
  }
}

export class BrowserCaptureNonHtmlError extends Error {
  readonly contentType: string;
  constructor(contentType: string) {
    super(`目标地址返回的内容类型（${contentType.split(';')[0]}）不是网页 HTML`);
    this.name = 'BrowserCaptureNonHtmlError';
    this.contentType = contentType;
  }
}

export class BrowserCaptureHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`目标网址访问失败（HTTP ${status}），请确认页面可公开访问`);
    this.name = 'BrowserCaptureHttpError';
    this.status = status;
  }
}

const MAX_CONCURRENT_BROWSERS = 2;
const MAX_BROWSER_SUBREQUESTS = 160;
const MAX_MAIN_REDIRECTS = 5;

const BLOCKED_TRACKING_HOST_RE =
  /(?:^|\.)(?:google-analytics\.com|googletagmanager\.com|doubleclick\.net|googlesyndication\.com|facebook\.net|connect\.facebook\.net|hotjar\.com|clarity\.ms|sentry\.io|browser-intake-datadoghq\.com|datadoghq\.com|segment\.io|segment\.com|mixpanel\.com|amplitude\.com|intercom\.io|widget\.intercom\.io|fullstory\.com|heap-api\.com|newrelic\.com|nr-data\.net|hm\.baidu\.com|cnzz\.com|umeng\.com)$/i;

const BLOCKED_RESOURCE_TYPES = new Set([
  'Media',
  'WebSocket',
  'EventSource',
  'Ping',
  'Manifest',
  'CSPViolationReport',
  'SignedExchange',
]);

export const activeBrowserProcs = new Set<ChildProcess>();
let exitHookRegistered = false;

export function registerBrowserExitCleanup(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    for (const proc of activeBrowserProcs) {
      try {
        if (proc.pid && process.platform !== 'win32') {
          process.kill(-proc.pid, 'SIGKILL');
        } else {
          proc.kill('SIGKILL');
        }
      } catch {
        // ignore exit cleanup error
      }
    }
    activeBrowserProcs.clear();
  });
}

let activeSlots = 0;
const slotWaiters: Array<() => void> = [];

export async function acquireBrowserSlot(timeoutMs: number): Promise<() => void> {
  if (activeSlots < MAX_CONCURRENT_BROWSERS) {
    activeSlots += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeSlots = Math.max(0, activeSlots - 1);
      const next = slotWaiters.shift();
      if (next) next();
    };
  }
  return new Promise<() => void>((resolve, reject) => {
    let settled = false;
    const onGrant = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeSlots += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        activeSlots = Math.max(0, activeSlots - 1);
        const next = slotWaiters.shift();
        if (next) next();
      });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = slotWaiters.indexOf(onGrant);
      if (idx >= 0) slotWaiters.splice(idx, 1);
      reject(new Error('无头浏览器渲染队列繁忙，已降级为静态样式解析'));
    }, Math.min(timeoutMs, 8_000));
    slotWaiters.push(onGrant);
  });
}

function isExecutableFileSync(filePath: string): boolean {
  try {
    const st = fsSync.statSync(filePath);
    if (!st.isFile()) return false;
    fsSync.accessSync(filePath, process.platform === 'win32' ? fsSync.constants.F_OK : fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findHeadlessBrowserBinary(
  overridePath?: string,
  env: Record<string, string | undefined> = process.env
): { executablePath: string; browserName: string } | null {
  if (typeof globalThis.WebSocket !== 'function') {
    return null;
  }
  if (parseEnvBooleanFlag(env.HIDESIGN_DISABLE_HEADLESS_BROWSER) === true) {
    return null;
  }
  const modeEnv = (env.HIDESIGN_WEBSITE_BROWSER_MODE || '').trim().toLowerCase();
  if (modeEnv === 'off' || modeEnv === 'static' || modeEnv === 'disabled') {
    return null;
  }

  const explicit = (
    overridePath ||
    env.HIDESIGN_BROWSER_PATH ||
    env.CHROMIUM_PATH ||
    env.PUPPETEER_EXECUTABLE_PATH ||
    ''
  ).trim();
  if (explicit) {
    if (isExecutableFileSync(explicit)) {
      return { executablePath: explicit, browserName: path.basename(explicit) };
    }
    return null;
  }

  const candidates: Array<{ path: string; name: string }> =
    process.platform === 'darwin'
      ? [
          { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', name: 'Google Chrome' },
          { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', name: 'Chromium' },
          { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', name: 'Microsoft Edge' },
          { path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', name: 'Brave' },
        ]
      : process.platform === 'win32'
        ? [
            { path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', name: 'Google Chrome' },
            { path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', name: 'Google Chrome' },
            { path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', name: 'Microsoft Edge' },
            { path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe', name: 'Microsoft Edge' },
          ]
        : [
            { path: '/usr/bin/google-chrome', name: 'Google Chrome' },
            { path: '/usr/bin/google-chrome-stable', name: 'Google Chrome' },
            { path: '/usr/bin/chromium', name: 'Chromium' },
            { path: '/usr/bin/chromium-browser', name: 'Chromium' },
            { path: '/usr/local/bin/chromium', name: 'Chromium' },
            { path: '/usr/bin/microsoft-edge', name: 'Microsoft Edge' },
          ];

  for (const cand of candidates) {
    if (isExecutableFileSync(cand.path)) {
      return { executablePath: cand.path, browserName: cand.name };
    }
  }
  return null;
}

// ============================================================================
// Pure-Node PNG Pixel Histogram Analyzer (Zero external dependencies)
// ============================================================================

function rgbToHex6(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return `#${clamp(r).toString(16).padStart(2, '0')}${clamp(g).toString(16).padStart(2, '0')}${clamp(b).toString(16).padStart(2, '0')}`;
}

function rgbSatLum(r: number, g: number, b: number): { sat: number; lum: number } {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const l = (max + min) / 2;
  const d = max - min;
  const sat = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  const toLin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  return { sat, lum };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes an 8-bit non-interlaced RGB/RGBA PNG (the exact format emitted by Chrome CDP
 * `Page.captureScreenshot`) using built-in `node:zlib` and extracts:
 * - Dominant viewport canvas color & light/dark pixel ratio
 * - Flat-fill UI accent colors (pixels identical to >=2 cardinal neighbors, cleanly separating
 *   solid UI buttons/FABs/badges from continuous-tone photographs)
 */
export function samplePngVisualColors(pngBytes: Buffer): RenderedScreenshotColorStats | null {
  try {
    if (!pngBytes || pngBytes.length < 33) return null;
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    if (
      pngBytes[0] !== 0x89 ||
      pngBytes[1] !== 0x50 ||
      pngBytes[2] !== 0x4e ||
      pngBytes[3] !== 0x47
    ) {
      return null;
    }

    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    const idatChunks: Buffer[] = [];

    let offset = 8;
    while (offset + 12 <= pngBytes.length) {
      const length = pngBytes.readUInt32BE(offset);
      const type = pngBytes.toString('ascii', offset + 4, offset + 8);
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      if (dataEnd + 4 > pngBytes.length) break;

      if (type === 'IHDR' && length >= 13) {
        width = pngBytes.readUInt32BE(dataStart);
        height = pngBytes.readUInt32BE(dataStart + 4);
        bitDepth = pngBytes[dataStart + 8];
        colorType = pngBytes[dataStart + 9];
        interlace = pngBytes[dataStart + 12];
      } else if (type === 'IDAT') {
        idatChunks.push(pngBytes.subarray(dataStart, dataEnd));
      } else if (type === 'IEND') {
        break;
      }
      offset = dataEnd + 4;
    }

    if (
      width < 8 ||
      height < 8 ||
      width > 4096 ||
      height > 4096 ||
      bitDepth !== 8 ||
      (colorType !== 2 && colorType !== 6) ||
      interlace !== 0 ||
      idatChunks.length === 0
    ) {
      return null;
    }

    const bpp = colorType === 6 ? 4 : 3;
    const rowBytes = width * bpp;
    const expectedRawLen = (rowBytes + 1) * height;
    const raw = zlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength: 64 * 1024 * 1024 });
    if (raw.length < expectedRawLen) return null;

    // Unfilter all scanlines into contiguous RGB/RGBA buffer
    const pixels = new Uint8Array(width * height * bpp);
    for (let y = 0; y < height; y += 1) {
      const srcRow = y * (rowBytes + 1);
      const filterType = raw[srcRow];
      const dstRow = y * rowBytes;
      const prevRow = (y - 1) * rowBytes;

      for (let x = 0; x < rowBytes; x += 1) {
        const filt = raw[srcRow + 1 + x];
        const left = x >= bpp ? pixels[dstRow + x - bpp] : 0;
        const up = y > 0 ? pixels[prevRow + x] : 0;
        const upLeft = y > 0 && x >= bpp ? pixels[prevRow + x - bpp] : 0;
        let val = filt;
        if (filterType === 1) val = (filt + left) & 0xff;
        else if (filterType === 2) val = (filt + up) & 0xff;
        else if (filterType === 3) val = (filt + ((left + up) >> 1)) & 0xff;
        else if (filterType === 4) val = (filt + paethPredictor(left, up, upLeft)) & 0xff;
        pixels[dstRow + x] = val;
      }
    }

    const step = width >= 600 ? 2 : 1;
    const allBuckets = new Map<number, { count: number; rSum: number; gSum: number; bSum: number }>();
    const flatAccentBuckets = new Map<number, { count: number; rSum: number; gSum: number; bSum: number }>();
    const flatNeutralBuckets = new Map<number, { count: number; rSum: number; gSum: number; bSum: number }>();

    let totalSampled = 0;
    let darkCount = 0;
    let lightCount = 0;

    const bucketKey = (r: number, g: number, b: number) => ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);

    const isSameRgb = (idxA: number, r: number, g: number, b: number) =>
      Math.abs(pixels[idxA] - r) <= 2 &&
      Math.abs(pixels[idxA + 1] - g) <= 2 &&
      Math.abs(pixels[idxA + 2] - b) <= 2;

    for (let y = 1; y < height - 1; y += step) {
      const rowOff = y * rowBytes;
      for (let x = 1; x < width - 1; x += step) {
        const idx = rowOff + x * bpp;
        if (bpp === 4 && pixels[idx + 3] < 200) continue;
        const r = pixels[idx];
        const g = pixels[idx + 1];
        const b = pixels[idx + 2];

        totalSampled += 1;
        const { sat, lum } = rgbSatLum(r, g, b);
        if (lum < 0.2) darkCount += 1;
        else if (lum > 0.55) lightCount += 1;

        const key = bucketKey(r, g, b);
        const existing = allBuckets.get(key);
        if (existing) {
          existing.count += 1;
          existing.rSum += r;
          existing.gSum += g;
          existing.bSum += b;
        } else {
          allBuckets.set(key, { count: 1, rSum: r, gSum: g, bSum: b });
        }

        // Check if pixel belongs to a flat UI fill (matches >= 3 of 4 cardinal neighbors)
        let sameNeighbors = 0;
        if (isSameRgb(idx - bpp, r, g, b)) sameNeighbors += 1;
        if (isSameRgb(idx + bpp, r, g, b)) sameNeighbors += 1;
        if (isSameRgb(idx - rowBytes, r, g, b)) sameNeighbors += 1;
        if (isSameRgb(idx + rowBytes, r, g, b)) sameNeighbors += 1;

        if (sameNeighbors >= 3) {
          const targetMap = sat >= 0.3 && Math.max(r, g, b) - Math.min(r, g, b) >= 28 ? flatAccentBuckets : flatNeutralBuckets;
          const bkt = targetMap.get(key);
          if (bkt) {
            bkt.count += 1;
            bkt.rSum += r;
            bkt.gSum += g;
            bkt.bSum += b;
          } else {
            targetMap.set(key, { count: 1, rSum: r, gSum: g, bSum: b });
          }
        }
      }
    }

    if (totalSampled === 0) return null;

    const topFlatNeutral = Array.from(flatNeutralBuckets.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 8)
      .map((b) => {
        const r = b.rSum / b.count;
        const g = b.gSum / b.count;
        const bl = b.bSum / b.count;
        return {
          hex: rgbToHex6(r, g, bl),
          ratio: b.count / totalSampled,
          lum: rgbSatLum(r, g, bl).lum,
        };
      });

    const topAll = Array.from(allBuckets.values()).sort((a, b) => b.count - a.count)[0];
    const dominantBgSource =
      topFlatNeutral.length > 0 && topFlatNeutral[0].ratio >= 0.12
        ? { hex: topFlatNeutral[0].hex, ratio: topFlatNeutral[0].ratio }
        : {
            hex: rgbToHex6(topAll.rSum / topAll.count, topAll.gSum / topAll.count, topAll.bSum / topAll.count),
            ratio: topAll.count / totalSampled,
          };

    const flatAccentColors = Array.from(flatAccentBuckets.values())
      .filter((b) => b.count / totalSampled >= 0.0008 && b.count / totalSampled <= 0.35)
      .sort((a, b) => b.count - a.count)
      .slice(0, 8)
      .map((b) => {
        const r = b.rSum / b.count;
        const g = b.gSum / b.count;
        const bl = b.bSum / b.count;
        const sl = rgbSatLum(r, g, bl);
        return {
          hex: rgbToHex6(r, g, bl),
          ratio: b.count / totalSampled,
          sat: sl.sat,
          lum: sl.lum,
        };
      });

    return {
      width,
      height,
      dominantBgHex: dominantBgSource.hex,
      dominantBgRatio: dominantBgSource.ratio,
      darkRatio: darkCount / totalSampled,
      lightRatio: lightCount / totalSampled,
      flatAccentColors,
      flatNeutralColors: topFlatNeutral,
    };
  } catch {
    return null;
  }
}

// ============================================================================
// Minimal CDP Client over Node Built-in WebSocket
// ============================================================================

export class MinimalCdpClient {
  private ws: WebSocket;
  private seq = 0;
  private pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private listeners = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
          method?: string;
          params?: Record<string, unknown>;
          sessionId?: string;
        };
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) {
            p.reject(new Error(msg.error.message || 'CDP command failed'));
          } else {
            p.resolve(msg.result || {});
          }
          return;
        }
        if (msg.method) {
          const handlers = this.listeners.get(msg.method);
          if (handlers) {
            for (const fn of handlers) {
              try {
                fn(msg.params || {}, msg.sessionId);
              } catch {
                // isolate event listener errors
              }
            }
          }
        }
      } catch {
        // ignore malformed CDP frame
      }
    };
    ws.onclose = () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        p.reject(new Error('CDP socket closed'));
      }
      this.pending.clear();
    };
    ws.onerror = () => {
      // onclose will reject pending calls
    };
  }

  static async connect(wsUrl: string, timeoutMs: number): Promise<MinimalCdpClient> {
    return new Promise<MinimalCdpClient>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error('CDP WebSocket 连接超时'));
      }, timeoutMs);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new MinimalCdpClient(ws));
      };
      ws.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('CDP WebSocket 连接失败'));
      };
    });
  }

  on(method: string, fn: (params: Record<string, unknown>, sessionId?: string) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 8_000
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error('CDP socket closed'));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP ${method} timed out`));
        }
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      try {
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

export async function killBrowserProcessTree(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null) {
    // Even if the main browser PID exited via Browser.close, reap any lingering detached helpers in its process group
    if (proc.pid && process.platform !== 'win32') {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        // process group already exited
      }
    }
    activeBrowserProcs.delete(proc);
    return;
  }
  const waitExit = (ms: number) =>
    new Promise<boolean>((resolve) => {
      if (proc.exitCode !== null) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => {
        proc.off('exit', onExit);
        resolve(false);
      }, ms);
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      proc.once('exit', onExit);
    });

  try {
    if (proc.pid && process.platform !== 'win32') {
      process.kill(-proc.pid, 'SIGTERM');
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    // process may have exited already
  }

  const exitedCleanly = await waitExit(800);
  if (!exitedCleanly) {
    try {
      if (proc.pid && process.platform !== 'win32') {
        process.kill(-proc.pid, 'SIGKILL');
      } else {
        proc.kill('SIGKILL');
      }
    } catch {
      // ignore
    }
    await waitExit(500);
  }
  activeBrowserProcs.delete(proc);
}

// ============================================================================
// In-Page DOM Computed-Style Visual Inspector Script
// ============================================================================

const IN_PAGE_VISUAL_INSPECTOR_EXPR = `(() => {
  const VW = Math.max(window.innerWidth || 1440, 1);
  const VH = Math.max(window.innerHeight || 900, 1);

  // Offscreen 1x1 canvas normalizes any modern CSS color (oklch, oklab, color(srgb ...), color-mix, hsl, etc.) to sRGB bytes
  let colorCanvasCtx = null;
  try {
    const c = document.createElement('canvas');
    c.width = 1;
    c.height = 1;
    colorCanvasCtx = c.getContext('2d', { willReadFrequently: true });
  } catch {}

  const colorCache = new Map();
  function parseColor(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const key = raw.trim();
    if (!key || key === 'transparent' || key === 'none' || key === 'rgba(0, 0, 0, 0)') return null;
    if (colorCache.has(key)) return colorCache.get(key);

    let res = null;
    const m = key.match(/^rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\s*[,\\s]+(\\d+(?:\\.\\d+)?)\\s*[,\\s]+(\\d+(?:\\.\\d+)?)(?:\\s*[,\\/]\\s*([\\d.]+%?))?\\s*\\)$/i);
    if (m) {
      let a = 1;
      if (m[4] !== undefined) {
        a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      }
      if (Number.isFinite(a) && a > 0.02) {
        res = {
          r: Math.max(0, Math.min(255, Math.round(parseFloat(m[1])))),
          g: Math.max(0, Math.min(255, Math.round(parseFloat(m[2])))),
          b: Math.max(0, Math.min(255, Math.round(parseFloat(m[3])))),
          a: Math.max(0, Math.min(1, a)),
        };
      }
    } else if (colorCanvasCtx) {
      try {
        colorCanvasCtx.clearRect(0, 0, 1, 1);
        colorCanvasCtx.fillStyle = 'rgba(0,0,0,0)';
        colorCanvasCtx.fillStyle = key;
        colorCanvasCtx.fillRect(0, 0, 1, 1);
        const d = colorCanvasCtx.getImageData(0, 0, 1, 1).data;
        const a = d[3] / 255;
        if (a > 0.02) {
          res = { r: d[0], g: d[1], b: d[2], a };
        }
      } catch {}
    }
    colorCache.set(key, res);
    return res;
  }

  function toHex(r, g, b) {
    const h = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return '#' + h(r) + h(g) + h(b);
  }

  function compositeOver(fg, bg) {
    if (!fg) return null;
    const a = fg.a;
    if (a >= 0.99 || !bg) return { r: fg.r, g: fg.g, b: fg.b, a: 1 };
    return {
      r: Math.round(fg.r * a + bg.r * (1 - a)),
      g: Math.round(fg.g * a + bg.g * (1 - a)),
      b: Math.round(fg.b * a + bg.b * (1 - a)),
      a: 1,
    };
  }

  function satLum(c) {
    const max = Math.max(c.r, c.g, c.b) / 255;
    const min = Math.min(c.r, c.g, c.b) / 255;
    const l = (max + min) / 2;
    const d = max - min;
    const sat = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    const toLin = (x) => {
      const s = x / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const lum = 0.2126 * toLin(c.r) + 0.7152 * toLin(c.g) + 0.0722 * toLin(c.b);
    return { sat, lum, spread: Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b) };
  }

  function addPool(map, hex, weight, rgba) {
    if (!hex || !(weight > 0)) return;
    const key = hex.toLowerCase();
    const cur = map.get(key);
    if (cur) {
      cur.weight += weight;
      cur.count += 1;
      if (rgba && !cur.rgba) cur.rgba = rgba;
    } else {
      map.set(key, { hex: key, rgba, weight, count: 1 });
    }
  }

  function sortPool(map, limit) {
    return Array.from(map.values())
      .sort((a, b) => b.weight - a.weight)
      .slice(0, limit);
  }

  function getMeta(nameOrProp) {
    const el =
      document.querySelector('meta[name="' + nameOrProp + '"]') ||
      document.querySelector('meta[property="' + nameOrProp + '"]');
    return el ? (el.getAttribute('content') || '').trim() : '';
  }

  function getClassString(el) {
    if (!el) return '';
    if (typeof el.className === 'string') return el.className;
    return (el.getAttribute && el.getAttribute('class')) || '';
  }

  function extractGradientColors(bgImg) {
    if (!bgImg || bgImg === 'none' || !bgImg.includes('gradient')) return [];
    const out = [];
    const matches = bgImg.match(/(?:rgba?|hsla?|oklch|oklab|color)\\([^)]+\\)|#[0-9a-f]{3,8}/gi) || [];
    for (const tok of matches.slice(0, 6)) {
      const parsed = parseColor(tok);
      if (parsed && parsed.a >= 0.4) {
        const hex = toHex(parsed.r, parsed.g, parsed.b);
        if (!out.includes(hex)) out.push(hex);
      }
    }
    return out;
  }

  function getDirectReadableText(el) {
    let txt = '';
    for (const node of el.childNodes) {
      if (node.nodeType === 3 && node.nodeValue) {
        txt += node.nodeValue;
      }
    }
    return txt.replace(/\\s+/g, ' ').trim();
  }

  function hasReadableGlyphs(str) {
    if (!str || str.length < 2) return false;
    // Must contain at least 2 real alphanumeric or CJK/Cyrillic/Latin letters (excludes PUA icon font glyphs)
    const clean = str.replace(/[\\uE000-\\uF8FF\\s\\p{P}\\p{S}]/gu, '');
    return clean.length >= 2;
  }

  function resolveEffectiveBg(el, fallbackRgb) {
    const layers = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 14) {
      const cs = getComputedStyle(cur);
      const parsed = parseColor(cs.backgroundColor);
      if (parsed) {
        layers.push(parsed);
        if (parsed.a >= 0.99) break;
      }
      cur = cur.parentElement;
      depth += 1;
    }
    let base = fallbackRgb || { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      base = compositeOver(layers[i], base);
    }
    return base;
  }

  const effectiveOpacityCache = new WeakMap();
  function getEffectiveOpacity(el) {
    if (!el || el.nodeType !== 1) return 1;
    const cached = effectiveOpacityCache.get(el);
    if (cached !== undefined) return cached;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') {
      effectiveOpacityCache.set(el, 0);
      return 0;
    }
    const selfOp = parseFloat(cs.opacity);
    const clamped = Number.isFinite(selfOp) ? Math.max(0, Math.min(1, selfOp)) : 1;
    if (clamped < 0.08) {
      effectiveOpacityCache.set(el, 0);
      return 0;
    }
    const parentOp = el.parentElement ? getEffectiveOpacity(el.parentElement) : 1;
    const eff = clamped * parentOp;
    effectiveOpacityCache.set(el, eff);
    return eff;
  }

  // 1. Root & viewport canvas sampling via elementsFromPoint grid
  const htmlStyle = getComputedStyle(document.documentElement);
  const bodyStyle = document.body ? getComputedStyle(document.body) : htmlStyle;
  const htmlBgParsed = parseColor(htmlStyle.backgroundColor);
  const bodyBgParsed = parseColor(bodyStyle.backgroundColor);
  const rootBaseRgb =
    bodyBgParsed && bodyBgParsed.a >= 0.95
      ? bodyBgParsed
      : htmlBgParsed && htmlBgParsed.a >= 0.95
        ? htmlBgParsed
        : { r: 255, g: 255, b: 255, a: 1 };

  const viewportCanvasMap = new Map();
  const skipMediaTags = new Set(['IMG', 'VIDEO', 'SVG', 'CANVAS', 'PICTURE', 'PATH', 'RECT', 'CIRCLE', 'G', 'IFRAME']);
  const cols = 18;
  const rows = 10;
  for (let cx = 0; cx < cols; cx += 1) {
    const x = Math.round(((cx + 0.5) / cols) * VW);
    for (let ry = 0; ry < rows; ry += 1) {
      const y = Math.round(((ry + 0.5) / rows) * VH);
      const stack = document.elementsFromPoint(x, y);
      let foundLayers = [];
      for (const el of stack) {
        if (!el || el.nodeType !== 1) continue;
        if (skipMediaTags.has(el.tagName)) continue;
        // Skip small interactive buttons/badges when sampling the underlying canvas
        const rect = el.getBoundingClientRect();
        const isSmallOverlay =
          el.tagName !== 'HTML' &&
          el.tagName !== 'BODY' &&
          rect.width < VW * 0.22 &&
          rect.height < 110;
        if (isSmallOverlay) continue;
        const effOp = getEffectiveOpacity(el);
        if (effOp < 0.08) continue;
        const cs = getComputedStyle(el);
        const bg = parseColor(cs.backgroundColor);
        if (bg) {
          const scaledBg = effOp < 0.99 ? { r: bg.r, g: bg.g, b: bg.b, a: bg.a * effOp } : bg;
          if (scaledBg.a > 0.02) {
            foundLayers.push(scaledBg);
            if (scaledBg.a >= 0.98) break;
          }
        }
      }
      let finalRgb = rootBaseRgb;
      if (foundLayers.length > 0) {
        finalRgb = rootBaseRgb;
        for (let i = foundLayers.length - 1; i >= 0; i -= 1) {
          finalRgb = compositeOver(foundLayers[i], finalRgb);
        }
      }
      addPool(viewportCanvasMap, toHex(finalRgb.r, finalRgb.g, finalRgb.b), 1);
    }
  }

  const topViewportCanvas = sortPool(viewportCanvasMap, 6);
  const dominantCanvasRgb = parseColor(
    topViewportCanvas[0] ? topViewportCanvas[0].hex : toHex(rootBaseRgb.r, rootBaseRgb.g, rootBaseRgb.b)
  ) || rootBaseRgb;
  const dominantCanvasHex = toHex(dominantCanvasRgb.r, dominantCanvasRgb.g, dominantCanvasRgb.b);

  // 2. Loaded webfonts via document.fonts (tracked both verbatim and lowercased for case-insensitive matching)
  const loadedFontSet = new Set();
  const loadedFontLowerSet = new Set();
  try {
    if (document.fonts) {
      for (const f of document.fonts) {
        if (f.status === 'loaded' && f.family) {
          const cleanFam = String(f.family).trim().replace(/^["']|["']$/g, '');
          if (cleanFam) {
            loadedFontSet.add(cleanFam);
            loadedFontLowerSet.add(cleanFam.toLowerCase());
          }
        }
      }
    }
  } catch {}

  // 3. Walk visible DOM elements (bounded to 1800 elements for fast deterministic execution)
  const pageCanvasMap = new Map();
  const surfaceMap = new Map();
  const headingColorMap = new Map();
  const bodyTextColorMap = new Map();
  const mutedTextColorMap = new Map();
  const borderMap = new Map();
  const fontAcc = new Map();
  const interactive = [];
  const chromaticElements = [];
  const radii = [];
  let pillButtonCount = 0;
  let nonPillButtonCount = 0;
  let visibleTextLength = 0;
  let visibleElementCount = 0;

  const NEGATIVE_STATUS_RE =
    /(?:^|[-_\\s])(?:danger|error|destructive|loss|sell|down|negative|warning|warn|alert|cookie|consent|gdpr|onetrust|banner-close|dismiss|close-btn|toast-error|pnl-down|red-bg|red-text)(?:$|[-_\\s])/i;

  const COOKIE_BUTTON_TEXT_RE =
    /^(?:accept\\s+all|only\\s+necessary|reject\\s+all|decline\\s+all|allow\\s+all(?:\\s+cookies)?|accept\\s+cookies|manage\\s+(?:cookies|preferences)|cookie\\s+(?:settings|preferences)|necessary\\s+only|i\\s+agree|got\\s+it|同意所有|全部接受|仅必要|拒绝全部|接受\\s*cookie|管理偏好)$/i;

  const cookieAncCache = new WeakMap();
  function isInsideCookieBanner(el) {
    if (!el || el.nodeType !== 1) return false;
    const cached = cookieAncCache.get(el);
    if (cached !== undefined) return cached;
    const cls = getClassString(el);
    const idStr = el.id || '';
    const ariaLabel = (el.getAttribute && el.getAttribute('aria-label')) || '';
    const testId = (el.getAttribute && el.getAttribute('data-testid')) || '';
    const selfHit = /cookie|consent|gdpr|onetrust|privacy-banner/i.test(cls + ' ' + idStr + ' ' + ariaLabel + ' ' + testId);
    const res = selfHit || (el.parentElement ? isInsideCookieBanner(el.parentElement) : false);
    cookieAncCache.set(el, res);
    return res;
  }

  // Priority pass: never skip semantic headings, buttons, links, inputs, headers, cards on large DOMs
  const seenNodes = new Set();
  const orderedNodes = [];
  const priorityNodes = document.querySelectorAll(
    'h1, h2, h3, header, nav, main, footer, button, a, input, textarea, select, [role="button"], [class*="btn"], [class*="cta"], [class*="card"], [class*="fab"]'
  );
  for (let i = 0; i < priorityNodes.length && orderedNodes.length < 900; i += 1) {
    const n = priorityNodes[i];
    if (!seenNodes.has(n)) {
      seenNodes.add(n);
      orderedNodes.push(n);
    }
  }
  const allNodes = document.querySelectorAll('body *');
  const stepNode = allNodes.length > 1600 ? allNodes.length / 1600 : 1;
  for (let idxF = 0; idxF < allNodes.length && orderedNodes.length < 2200; idxF += stepNode) {
    const n = allNodes[Math.floor(idxF)];
    if (n && !seenNodes.has(n)) {
      seenNodes.add(n);
      orderedNodes.push(n);
    }
  }

  for (let idx = 0; idx < orderedNodes.length && visibleElementCount < 1600; idx += 1) {
    const el = orderedNodes[idx];
    if (!el || el.nodeType !== 1) continue;
    const tag = el.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'META' || tag === 'LINK' || tag === 'HEAD' || tag === 'TEMPLATE') {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) continue;
    if (rect.bottom < -50 || rect.top > 3200) continue;

    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const opacity = getEffectiveOpacity(el);
    if (!Number.isFinite(opacity) || opacity < 0.08) continue;

    visibleElementCount += 1;
    const aboveFold = rect.top < VH && rect.bottom > 0;
    const area = Math.min(rect.width, VW) * Math.min(rect.height, 1400);
    const cls = getClassString(el);
    const idStr = el.id || '';
    const roleAttr = (el.getAttribute('role') || '').toLowerCase();
    const clsId = (cls + ' ' + idStr + ' ' + roleAttr).toLowerCase();
    const isStatusOrNegative = NEGATIVE_STATUS_RE.test(clsId) || isInsideCookieBanner(el);

    const bgParsed = parseColor(cs.backgroundColor);
    const bgComp = bgParsed ? compositeOver(bgParsed, dominantCanvasRgb) : null;
    const bgHex = bgComp ? toHex(bgComp.r, bgComp.g, bgComp.b) : null;
    const bgSL = bgComp ? satLum(bgComp) : null;
    const gradColors = extractGradientColors(cs.backgroundImage);

    const bwTop = parseFloat(cs.borderTopWidth) || 0;
    const bwBottom = parseFloat(cs.borderBottomWidth) || 0;
    const hasBorder =
      (bwTop >= 0.5 && bwTop <= 4 && cs.borderTopStyle !== 'none') ||
      (bwBottom >= 0.5 && bwBottom <= 4 && cs.borderBottomStyle !== 'none');
    const borderParsed = hasBorder
      ? parseColor(bwTop >= 0.5 ? cs.borderTopColor : cs.borderBottomColor)
      : null;
    const borderComp = borderParsed ? compositeOver(borderParsed, dominantCanvasRgb) : null;
    const borderHex = borderComp ? toHex(borderComp.r, borderComp.g, borderComp.b) : null;

    // Classify interactive controls first so buttons never pollute surface cards
    const isFab =
      (cs.position === 'fixed' || cs.position === 'sticky') &&
      rect.width >= 32 &&
      rect.width <= 88 &&
      rect.height >= 32 &&
      rect.height <= 88 &&
      Math.abs(rect.width - rect.height) <= 18 &&
      Boolean(bgHex && bgHex !== dominantCanvasHex);

    const isNativeAction =
      tag === 'BUTTON' ||
      roleAttr === 'button' ||
      (tag === 'INPUT' && (el.type === 'submit' || el.type === 'button'));
    const isStyledLink =
      tag === 'A' &&
      rect.width >= 40 &&
      rect.width <= 460 &&
      rect.height >= 22 &&
      rect.height <= 96 &&
      (Boolean(bgHex && bgHex !== dominantCanvasHex) || gradColors.length > 0 || Boolean(hasBorder && borderParsed));
    const isButtonLike =
      (isNativeAction || isStyledLink || isFab) &&
      rect.width >= 28 &&
      rect.width <= 480 &&
      rect.height >= 20 &&
      rect.height <= 110;

    // 3A. Large page-section canvas containers
    if (
      !skipMediaTags.has(tag) &&
      !isButtonLike &&
      bgHex &&
      rect.width >= VW * 0.65 &&
      rect.height >= 160 &&
      (bgParsed.a >= 0.7 || (bgSL && bgSL.sat <= 0.15))
    ) {
      const foldBoost = aboveFold ? 2.2 : 1.0;
      addPool(pageCanvasMap, bgHex, (area / 50000) * foldBoost);
    }

    // 3B. Surface layers (cards, headers, navs, inputs, panels, footers — NEVER buttons/links!)
    const isSurfaceTag =
      tag === 'HEADER' ||
      tag === 'NAV' ||
      tag === 'ASIDE' ||
      tag === 'ARTICLE' ||
      tag === 'FOOTER' ||
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      /card|panel|surface|box|modal|drawer|popover|search|tile|item|container|footer|header|nav/i.test(clsId);
    if (
      !skipMediaTags.has(tag) &&
      !isButtonLike &&
      tag !== 'BUTTON' &&
      tag !== 'A' &&
      bgHex &&
      bgHex !== dominantCanvasHex &&
      bgSL &&
      bgSL.sat <= 0.24 &&
      area >= 2400 &&
      rect.width <= VW * 0.98 &&
      (isSurfaceTag || area <= VW * 550)
    ) {
      const w = (isSurfaceTag ? 4 : 1.5) * (aboveFold ? 1.5 : 1.0);
      addPool(surfaceMap, bgHex, w);
    }

    // 3C. Borders on cards, inputs, headers, dividers
    if (borderParsed && borderHex && borderHex !== dominantCanvasHex) {
      const bSL = satLum(borderComp);
      if (bSL.sat <= 0.25) {
        const rgbaStr =
          borderParsed.a < 0.95
            ? 'rgba(' + borderParsed.r + ', ' + borderParsed.g + ', ' + borderParsed.b + ', ' + Number(borderParsed.a.toFixed(2)) + ')'
            : borderHex;
        addPool(borderMap, borderHex, (aboveFold ? 3 : 1.5) * (isSurfaceTag ? 2 : 1), rgbaStr);
      }
    }

    // 3D. Rendered text colors & fonts (ONLY elements with direct readable non-PUA text)
    const directText = getDirectReadableText(el);
    if (directText && hasReadableGlyphs(directText)) {
      visibleTextLength += Math.min(directText.length, 300);
      const fontSize = parseFloat(cs.fontSize) || 14;
      const fontWeight = parseInt(cs.fontWeight, 10) || 400;
      const fillRaw = cs.webkitTextFillColor && cs.webkitTextFillColor !== cs.color ? cs.webkitTextFillColor : cs.color;
      const textParsed = parseColor(fillRaw) || parseColor(cs.color);
      const elBg = resolveEffectiveBg(el, dominantCanvasRgb);
      let textComp = textParsed ? compositeOver(textParsed, elBg) : null;
      // Handle gradient-clipped hero headings (e.g. background-clip: text; color: transparent)
      if (!textComp && gradColors.length > 0) {
        textComp = parseColor(gradColors[0]);
      }
      const textHex = textComp ? toHex(textComp.r, textComp.g, textComp.b) : null;
      const textLenWeight = Math.min(directText.length, 80);

      const isHeading =
        tag === 'H1' ||
        tag === 'H2' ||
        tag === 'H3' ||
        Boolean(el.closest && el.closest('h1, h2, h3')) ||
        (fontSize >= 26 && fontWeight >= 500 && rect.height <= 420);
      const isMutedCandidate =
        !isHeading &&
        (opacity < 0.82 ||
          (textParsed && textParsed.a < 0.78) ||
          tag === 'SMALL' ||
          tag === 'FOOTER' ||
          /muted|sub|secondary|caption|desc|meta|hint|placeholder|footer|copyright/i.test(clsId) ||
          fontSize <= 14);

      if (textHex) {
        const foldBoost = aboveFold ? 2.5 : 1.0;
        if (isHeading) {
          addPool(headingColorMap, textHex, textLenWeight * (fontSize / 16) * foldBoost);
        } else if (isMutedCandidate && textHex !== '#ffffff' && textHex !== '#000000') {
          addPool(mutedTextColorMap, textHex, textLenWeight * foldBoost);
        } else {
          addPool(bodyTextColorMap, textHex, textLenWeight * foldBoost);
        }
      }

      // Track actually rendered font-family stack per role (never drop brand fonts placed after system/hack fallbacks)
      const stackParts = (cs.fontFamily || '')
        .split(',')
        .map((p) => p.trim().replace(/^["']|["']$/g, '').trim())
        .filter(Boolean);
      const loadedHit = stackParts.find((f) => loadedFontLowerSet.has(f.toLowerCase()));
      const selectedStack = loadedHit ? loadedHit : stackParts.slice(0, 6).join(', ');
      if (selectedStack) {
        const role = isHeading ? 'display' : 'body';
        const fk = role + '::' + selectedStack.toLowerCase();
        const fw = (isHeading ? 4 : 1) * Math.min(directText.length, 60) * (aboveFold ? 2 : 1);
        const existingF = fontAcc.get(fk);
        if (existingF) {
          existingF.weight += fw;
        } else {
          fontAcc.set(fk, {
            family: selectedStack,
            weight: fw,
            role,
            fontSize: Math.round(fontSize),
            loaded: Boolean(loadedHit),
          });
        }
      }
    }

    // 3E. Interactive elements (buttons, CTA links, FABs, prominent chromatic links)
    const br = parseFloat(cs.borderTopLeftRadius) || 0;
    const minDim = Math.min(rect.width, rect.height);
    const isPill = br >= minDim * 0.45 && minDim >= 18;

    if (isButtonLike && interactive.length < 70) {
      const btnText = (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 48);
      const isCookieBtn = isStatusOrNegative || COOKIE_BUTTON_TEXT_RE.test(btnText);
      const colParsed = parseColor(cs.color);
      const colHex = colParsed ? toHex(colParsed.r, colParsed.g, colParsed.b) : null;
      interactive.push({
        text: btnText,
        tag,
        bgHex,
        bgAlpha: bgParsed ? bgParsed.a : 0,
        colorHex: colHex,
        borderHex,
        gradientColors: gradColors,
        radiusPx: Math.round(br),
        isPill,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        top: Math.round(rect.top),
        aboveFold,
        isButtonLike: true,
        isFab,
        isStatusOrNegative: isCookieBtn,
      });
      if (!isCookieBtn && (bgHex || hasBorder || gradColors.length > 0)) {
        if (isPill && rect.width > rect.height * 1.35) pillButtonCount += 1;
        else if (!isFab && br >= 0 && br <= 28) nonPillButtonCount += 1;
      }
    } else if (tag === 'A' && interactive.length < 70) {
      const colParsed = parseColor(cs.color);
      if (colParsed) {
        const sl = satLum(colParsed);
        if (sl.sat >= 0.35 && sl.spread >= 35) {
          interactive.push({
            text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
            tag,
            bgHex: null,
            bgAlpha: 0,
            colorHex: toHex(colParsed.r, colParsed.g, colParsed.b),
            borderHex: null,
            gradientColors: [],
            radiusPx: 0,
            isPill: false,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            top: Math.round(rect.top),
            aboveFold,
            isButtonLike: false,
            isFab: false,
            isStatusOrNegative,
          });
        }
      }
    }

    // 3F. Visible chromatic UI fills (catches non-button FABs, inner-div CTA fills, accent badges, active pills)
    if (
      !skipMediaTags.has(tag) &&
      bgHex &&
      bgSL &&
      bgSL.sat >= 0.28 &&
      bgSL.spread >= 28 &&
      bgParsed.a >= 0.5 &&
      rect.width >= 14 &&
      rect.height >= 14 &&
      rect.width <= VW * 0.75 &&
      rect.height <= 420 &&
      chromaticElements.length < 80
    ) {
      const parentInteractive =
        !isButtonLike && tag !== 'A' && el.closest ? el.closest('button, a, [role="button"]') : null;
      const parentInteractiveText = parentInteractive
        ? (parentInteractive.innerText || parentInteractive.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 48)
        : '';
      const parentIsNeg =
        parentInteractive &&
        (NEGATIVE_STATUS_RE.test((getClassString(parentInteractive) + ' ' + (parentInteractive.id || '')).toLowerCase()) ||
          isInsideCookieBanner(parentInteractive) ||
          COOKIE_BUTTON_TEXT_RE.test(parentInteractiveText));
      const nestedCta = Boolean(parentInteractive && !parentIsNeg && rect.width >= 24 && rect.height >= 24 && rect.width <= 480 && rect.height <= 110);
      chromaticElements.push({
        hex: bgHex,
        weight: (isButtonLike || isFab || nestedCta ? 24 : 8) * (aboveFold ? 2 : 1),
        area: Math.round(rect.width * rect.height),
        aboveFold,
        isInteractive: isButtonLike || tag === 'A' || nestedCta,
        isFab,
        isStatusOrNegative: isStatusOrNegative || Boolean(parentIsNeg),
        role: isFab ? 'fab' : isButtonLike || nestedCta ? 'button' : tag.toLowerCase(),
      });
    }

    // 3G. Component border-radius (ONLY visibly painted controls, inputs, and cards!)
    const hasVisibleBox =
      (Boolean(bgHex && bgHex !== dominantCanvasHex) || Boolean(hasBorder && borderParsed)) &&
      rect.width >= 32 &&
      rect.height >= 24 &&
      rect.width <= VW * 0.92;
    if (hasVisibleBox && radii.length < 250) {
      const kind =
        tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
          ? 'input'
          : isButtonLike
            ? 'button'
            : isSurfaceTag
              ? 'card'
              : 'other';
      // Skip circular avatars/icons and oversized decorative circles (>28px non-pill)
      const isCircularIcon = isPill && Math.abs(rect.width - rect.height) <= 16 && rect.width <= 96;
      const isDecorativeBlob = !isPill && br > 28;
      if (!isCircularIcon && !isDecorativeBlob && (br === 0 || br >= 2)) {
        // Only record 0px for explicit buttons/inputs/cards (avoid layout wrapper divs diluting radius to 0)
        if (br > 0 || kind === 'button' || kind === 'input') {
          radii.push({
            px: Math.round(br),
            weight: (kind === 'card' || kind === 'input' ? 5 : kind === 'button' ? 4 : 2) * (aboveFold ? 1.6 : 1),
            kind,
            isPill,
          });
        }
      }
    }
  }

  // 4. Inspect active resolved CSS custom properties on :root / body (recursing into @import, @layer, @supports, @media)
  const resolvedCssVars = {};
  let cssVarsCount = 0;
  let stylesheetsCount = 0;
  try {
    stylesheetsCount = document.styleSheets ? document.styleSheets.length : 0;
    const varNames = new Set();
    const visitRules = (rules, depth) => {
      if (!rules || depth > 4) return;
      for (let rIdx = 0; rIdx < Math.min(rules.length, 4000); rIdx += 1) {
        const rule = rules[rIdx];
        if (!rule) continue;
        // Follow @import rules into their imported CSSStyleSheet
        if (rule.styleSheet) {
          stylesheetsCount += 1;
          try {
            visitRules(rule.styleSheet.cssRules, depth + 1);
          } catch {}
          continue;
        }
        // Follow grouping rules (@layer, @supports, active @media)
        if (rule.cssRules && rule.cssRules.length > 0) {
          const cond = String(rule.conditionText || rule.media?.mediaText || '').toLowerCase();
          if (cond.includes('prefers-color-scheme: dark') || cond.includes('print')) {
            continue;
          }
          visitRules(rule.cssRules, depth + 1);
          continue;
        }
        if (rule.style) {
          const sel = (rule.selectorText || '').toLowerCase();
          if (/:root|html|body|theme|dark|light/.test(sel)) {
            for (let p = 0; p < rule.style.length; p += 1) {
              const prop = rule.style[p];
              if (prop && prop.startsWith('--')) {
                varNames.add(prop);
              }
            }
          }
        }
      }
    };
    for (let sIdx = 0; sIdx < Math.min(document.styleSheets ? document.styleSheets.length : 0, 30); sIdx += 1) {
      const sheet = document.styleSheets[sIdx];
      try {
        visitRules(sheet.cssRules, 0);
      } catch {
        continue;
      }
    }
    cssVarsCount = varNames.size;
    const semanticVarRe = /(?:bg|background|surface|card|canvas|fg|foreground|text|ink|muted|accent|primary|brand|border|radius|font)/i;
    let kept = 0;
    for (const vn of varNames) {
      if (kept >= 140) break;
      if (!semanticVarRe.test(vn)) continue;
      const val = (bodyStyle.getPropertyValue(vn) || htmlStyle.getPropertyValue(vn) || '').trim();
      if (val && val.length <= 140) {
        resolvedCssVars[vn.toLowerCase()] = val;
        kept += 1;
      }
    }
  } catch {}

  const bodyTextColorParsed = parseColor(bodyStyle.color);

  const domSvgs = [];
  try {
    const svgNodes = document.querySelectorAll('svg');
    for (let si = 0; si < Math.min(svgNodes.length, 45); si += 1) {
      const svgEl = svgNodes[si];
      if (!svgEl) continue;
      const outer = svgEl.outerHTML || '';
      if (!outer || outer.length > 48000 || outer.length < 32) continue;
      const rect = svgEl.getBoundingClientRect();
      const inHeader = Boolean(svgEl.closest && svgEl.closest('header, nav, [role="banner"], [class*="logo" i], [id*="logo" i]'));
      const parentA = svgEl.closest ? svgEl.closest('a, button') : null;
      const hint = [
        svgEl.getAttribute('aria-label') || '',
        svgEl.getAttribute('data-icon') || '',
        svgEl.getAttribute('id') || '',
        typeof svgEl.className === 'object' ? (svgEl.className.baseVal || '') : (svgEl.getAttribute('class') || ''),
        parentA ? (parentA.getAttribute('aria-label') || parentA.getAttribute('class') || '') : '',
      ].filter(Boolean).join(' ').slice(0, 120);
      domSvgs.push({
        svg: outer,
        inHeader,
        hint,
        width: Math.round(rect.width || 0),
        height: Math.round(rect.height || 0),
      });
    }
  } catch {}

  const fontFaceDecls = [];
  try {
    const seenFf = new Set();
    const scanFfRules = (rules, depth) => {
      if (!rules || depth > 4 || fontFaceDecls.length >= 8) return;
      for (let i = 0; i < Math.min(rules.length, 2000); i += 1) {
        const r = rules[i];
        if (!r) continue;
        if (r.styleSheet) {
          try { scanFfRules(r.styleSheet.cssRules, depth + 1); } catch {}
          continue;
        }
        if (r.cssRules) {
          try { scanFfRules(r.cssRules, depth + 1); } catch {}
          continue;
        }
        if (r.type === 5 && r.style) {
          const fam = (r.style.getPropertyValue('font-family') || '').replace(/["']/g, '').trim();
          const src = r.style.getPropertyValue('src') || r.cssText || '';
          const um = src.match(/url\\(\\s*["']?([^"')]+?\\.(?:woff2|woff|ttf|otf)(?:\\?[^"')]*)?)["']?\\s*\\)/i);
          if (fam && um && um[1]) {
            const abs = new URL(um[1], location.href).href;
            const key = fam.toLowerCase() + '::' + abs;
            if (!seenFf.has(key)) {
              seenFf.add(key);
              fontFaceDecls.push({ family: fam.slice(0, 64), url: abs });
            }
          }
        }
      }
    };
    for (let s = 0; s < Math.min(document.styleSheets ? document.styleSheets.length : 0, 25); s += 1) {
      try { scanFfRules(document.styleSheets[s].cssRules, 0); } catch {}
    }
  } catch {}

  return {
    finalUrl: location.href,
    pageTitle: (document.title || '').trim().slice(0, 140) || undefined,
    metaDescription: (getMeta('description') || getMeta('og:description')).slice(0, 220) || undefined,
    ogSiteName: getMeta('og:site_name').slice(0, 80) || undefined,
    ogTitle: getMeta('og:title').slice(0, 120) || undefined,
    themeColor: getMeta('theme-color').slice(0, 40) || undefined,
    lang: (document.documentElement.getAttribute('lang') || '').trim().slice(0, 20) || undefined,
    htmlTagBgHex: htmlBgParsed ? toHex(htmlBgParsed.r, htmlBgParsed.g, htmlBgParsed.b) : null,
    bodyBgHex: bodyBgParsed ? toHex(bodyBgParsed.r, bodyBgParsed.g, bodyBgParsed.b) : null,
    bodyColorHex: bodyTextColorParsed ? toHex(bodyTextColorParsed.r, bodyTextColorParsed.g, bodyTextColorParsed.b) : null,
    viewportCanvas: topViewportCanvas,
    pageCanvas: sortPool(pageCanvasMap, 6),
    surfaces: sortPool(surfaceMap, 10),
    headingColors: sortPool(headingColorMap, 8),
    bodyTextColors: sortPool(bodyTextColorMap, 8),
    mutedTextColors: sortPool(mutedTextColorMap, 8),
    borders: sortPool(borderMap, 8),
    interactive,
    chromaticElements,
    fonts: Array.from(fontAcc.values()).sort((a, b) => b.weight - a.weight).slice(0, 16),
    loadedFontFamilies: Array.from(loadedFontSet).slice(0, 20),
    radii,
    pillButtonCount,
    nonPillButtonCount,
    stylesheetsCount,
    cssVarsCount,
    resolvedCssVars,
    domSvgs,
    fontFaceDecls,
    visibleTextLength,
    visibleElementCount,
  };
})()`;

const IN_PAGE_SSRF_LOCKDOWN_SCRIPT = `(() => {
  try {
    Object.defineProperty(window, 'open', { value: () => null, configurable: false, writable: false });
  } catch {
    try { window.open = () => null; } catch {}
  }

  class InertSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = String(url || '');
      this.readyState = 3;
      this.bufferedAmount = 0;
      this.extensions = '';
      this.protocol = '';
      this.binaryType = 'blob';
      queueMicrotask(() => {
        const ev = new Event('close');
        this.dispatchEvent(ev);
        if (typeof this.onclose === 'function') {
          try { this.onclose(ev); } catch {}
        }
      });
    }
    send() {}
    close() {}
  }
  InertSocket.CONNECTING = 0;
  InertSocket.OPEN = 1;
  InertSocket.CLOSING = 2;
  InertSocket.CLOSED = 3;

  class InertEventSource extends EventTarget {
    constructor(url) {
      super();
      this.url = String(url || '');
      this.readyState = 2;
      this.withCredentials = false;
      queueMicrotask(() => {
        const ev = new Event('error');
        this.dispatchEvent(ev);
        if (typeof this.onerror === 'function') {
          try { this.onerror(ev); } catch {}
        }
      });
    }
    close() {}
  }
  InertEventSource.CONNECTING = 0;
  InertEventSource.OPEN = 1;
  InertEventSource.CLOSED = 2;

  class InertWorker extends EventTarget {
    constructor() {
      super();
      this.port = new EventTarget();
      this.port.start = () => {};
      this.port.postMessage = () => {};
      this.port.close = () => {};
    }
    postMessage() {}
    terminate() {}
  }

  class InertRtcPeerConnection extends EventTarget {
    constructor() {
      super();
      this.connectionState = 'closed';
      this.iceConnectionState = 'closed';
      this.signalingState = 'closed';
    }
    createOffer() { return Promise.reject(new Error('Disabled')); }
    createAnswer() { return Promise.reject(new Error('Disabled')); }
    setLocalDescription() { return Promise.reject(new Error('Disabled')); }
    setRemoteDescription() { return Promise.reject(new Error('Disabled')); }
    addIceCandidate() { return Promise.resolve(); }
    close() {}
  }

  const lock = (name, val) => {
    try {
      Object.defineProperty(window, name, { value: val, configurable: false, writable: false });
    } catch {
      try { window[name] = val; } catch {}
    }
  };
  lock('WebSocket', InertSocket);
  lock('EventSource', InertEventSource);
  lock('Worker', InertWorker);
  lock('SharedWorker', InertWorker);
  if ('RTCPeerConnection' in window) lock('RTCPeerConnection', InertRtcPeerConnection);
  if ('webkitRTCPeerConnection' in window) lock('webkitRTCPeerConnection', InertRtcPeerConnection);
  try {
    if (navigator && navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      Object.defineProperty(navigator.serviceWorker, 'register', {
        value: () => Promise.reject(new Error('ServiceWorker disabled')),
        configurable: false,
        writable: false,
      });
    }
  } catch {}
})();`;

function isLikelyBotChallengePage(capture: Pick<RenderedWebsiteCapture, 'pageTitle' | 'visibleTextLength' | 'visibleElementCount'>): boolean {
  const title = (capture.pageTitle || '').toLowerCase();
  const challengeTitle =
    /^(?:just a moment|attention required|verify you are human|checking your browser|checking if the site connection is secure|please wait|access denied|403 forbidden|security check|vercel security checkpoint|ddos-guard|one more step|robot or human|human verification|安全验证|人机验证)/i.test(
      title
    );
  if (challengeTitle && capture.visibleTextLength < 500) {
    return true;
  }
  if (capture.visibleElementCount < 3 && capture.visibleTextLength < 10) {
    return true;
  }
  return false;
}

/**
 * Renders a website inside an isolated, SSRF-firewalled ephemeral headless Chromium instance via CDP
 * (using Node's built-in WebSocket with zero external browser-driver packages), extracts real
 * computed DOM styles + viewport color coverage + optional screenshot pixel stats, and guarantees
 * clean process-group & temp-profile cleanup on every code path.
 */
export async function captureRenderedWebsiteDesign(
  rawUrl: string,
  opts?: BrowserCaptureOptions
): Promise<RenderedWebsiteCapture | null> {
  const browser = findHeadlessBrowserBinary(opts?.executablePathOverride, opts?.guard?.env);
  if (!browser) {
    return null;
  }

  // Pre-flight SSRF validation BEFORE spawning any browser process
  let safeInitialUrl: string;
  try {
    safeInitialUrl = await assertSafeOutboundUrl(rawUrl, {
      label: '目标网址',
      ...opts?.guard,
    });
  } catch (err) {
    throw new BrowserCaptureSsrfError(err instanceof Error ? err.message : String(err));
  }

  const timeoutMs = Math.max(4_000, Math.min(opts?.timeoutMs ?? 18_000, 30_000));
  const deadlineMs = Date.now() + timeoutMs;
  const remaining = () => Math.max(200, deadlineMs - Date.now());
  const startedAt = Date.now();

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
    userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-web-extract-'));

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
      '--window-size=1440,900',
      '--force-device-scale-factor=1',
      '--disable-blink-features=AutomationControlled',
    ];
    const runningInLinuxContainer =
      process.platform === 'linux' &&
      ((typeof process.getuid === 'function' && process.getuid() === 0) ||
        /^(1|true|yes|on)$/i.test((process.env.HIDESIGN_BROWSER_NO_SANDBOX || '').trim()) ||
        Boolean((process.env.KUBERNETES_SERVICE_HOST || '').trim()) ||
        fsSync.existsSync('/.dockerenv') ||
        fsSync.existsSync('/run/.containerenv'));
    if (runningInLinuxContainer) {
      args.push('--no-sandbox', '--disable-setuid-sandbox');
    }
    args.push('about:blank');

    // Allowlist-only OS/display/locale/proxy/TLS env so headless Chromium never inherits server secrets or tokens
    const browserEnv: NodeJS.ProcessEnv = buildSanitizedBrowserEnv(process.env);
    await sanitizeDeadProxyAndCaEnv(browserEnv);
    proc = spawn(browser.executablePath, args, {
      env: browserEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: process.platform !== 'win32',
    });
    activeBrowserProcs.add(proc);
    if (proc.pid) {
      opts?.onProcessSpawned?.(proc.pid);
    }

    const wsUrl = await new Promise<string>((resolve, reject) => {
      let stderrBuf = '';
      let settled = false;
      const launchTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('无头浏览器启动超时'));
      }, Math.min(6_000, remaining()));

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
        reject(new Error(`无头浏览器提前退出 (code=${code})`));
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

    // Drain stderr after handshake so pipe buffer never blocks Chrome
    proc.stderr?.resume();

    cdp = await MinimalCdpClient.connect(wsUrl, Math.min(4_000, remaining()));

    // Deny all file downloads & query browser UA so we strip the "HeadlessChrome" tell
    const [, versionRes] = await Promise.all([
      cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }, undefined, 2_000).catch(() => undefined),
      cdp.send('Browser.getVersion', {}, undefined, 2_000).catch(() => ({} as Record<string, unknown>)),
    ]);
    const rawBrowserUa = typeof versionRes?.userAgent === 'string' ? versionRes.userAgent : '';
    const cleanUa = rawBrowserUa
      ? rawBrowserUa.replace(/HeadlessChrome\//g, 'Chrome/')
      : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    const targetRes = await cdp.send('Target.createTarget', { url: 'about:blank' }, undefined, 3_000);
    const targetId = String(targetRes.targetId || '');
    const attachRes = await cdp.send(
      'Target.attachToTarget',
      { targetId, flatten: true },
      undefined,
      3_000
    );
    const sessionId = String(attachRes.sessionId || '');

    // Immediately close any unexpected extra page/popup target spawned during navigation
    await cdp.send('Target.setDiscoverTargets', { discover: true }, undefined, 2_000).catch(() => undefined);
    cdp.on('Target.targetCreated', (params) => {
      const info = (params.targetInfo || {}) as { targetId?: string; type?: string; url?: string };
      if (
        info.type === 'page' &&
        info.targetId &&
        info.targetId !== targetId &&
        info.url !== 'about:blank'
      ) {
        void cdp?.send('Target.closeTarget', { targetId: info.targetId }, undefined, 1_500).catch(() => undefined);
      }
    });

    await Promise.all([
      cdp.send('Page.enable', {}, sessionId, 3_000),
      cdp.send('Network.enable', {}, sessionId, 3_000),
      cdp.send('Runtime.enable', {}, sessionId, 3_000),
      cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: IN_PAGE_SSRF_LOCKDOWN_SCRIPT },
        sessionId,
        2_000
      ),
      cdp.send(
        'Emulation.setUserAgentOverride',
        { userAgent: cleanUa, acceptLanguage: 'en-US,en;q=0.9,zh-CN;q=0.8' },
        sessionId,
        2_000
      ).catch(() => undefined),
      cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
        sessionId,
        3_000
      ),
      cdp.send(
        'Emulation.setEmulatedMedia',
        {
          features: [
            { name: 'prefers-color-scheme', value: 'light' },
            { name: 'prefers-reduced-motion', value: 'reduce' },
          ],
        },
        sessionId,
        2_000
      ).catch(() => undefined),
      cdp.send(
        'Network.setExtraHTTPHeaders',
        { headers: { 'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8' } },
        sessionId,
        2_000
      ).catch(() => undefined),
    ]);

    // Resolve mainFrameId BEFORE Page.navigate so main-frame vs sub-frame classification has zero race window
    let mainFrameId = targetId;
    const frameTreeRes = await cdp.send('Page.getFrameTree', {}, sessionId, 2_000).catch(() => null);
    const rootFrameId = (frameTreeRes?.frameTree as { frame?: { id?: string } } | undefined)?.frame?.id;
    if (typeof rootFrameId === 'string' && rootFrameId) {
      mainFrameId = rootFrameId;
    }

    // Auto-dismiss any alert/confirm/prompt dialogs so hostile sites cannot freeze the tab
    cdp.on('Page.javascriptDialogOpening', (_params, sid) => {
      if (sid !== sessionId) return;
      void cdp?.send('Page.handleJavaScriptDialog', { accept: false }, sessionId, 1_500).catch(() => undefined);
    });

    // Enable strict SSRF + resource firewall at BROWSER level (intercepts main page, redirects, popups, OOPIFs & workers!)
    // Falls back to page-session Fetch.enable only if an older Chromium build rejects browser-level Fetch.
    let browserLevelFetch = true;
    try {
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, undefined, 3_000);
    } catch {
      browserLevelFetch = false;
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId, 3_000);
    }

    const originCheckCache = new Map<string, Promise<boolean>>();
    let subrequestCount = 0;
    let mainDocNavCount = 0;
    let fatalError: Error | null = null;
    let mainHttpStatus = 200;
    let mainContentType = '';
    let rejectWaiters: ((err: Error) => void) | null = null;

    const triggerFatal = (err: Error) => {
      if (!fatalError) {
        fatalError = err;
        rejectWaiters?.(err);
      }
    };

    const checkOriginSafe = (reqUrl: string, isMainDoc: boolean): Promise<{ ok: boolean; error?: string }> => {
      let parsed: URL;
      try {
        parsed = new URL(reqUrl);
      } catch {
        return Promise.resolve({ ok: false, error: '目标网址格式不正确，已拦截（SSRF 防护）' });
      }
      if (parsed.protocol === 'about:' && reqUrl === 'about:blank') {
        return Promise.resolve({ ok: true });
      }
      if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
        if (isMainDoc) {
          return Promise.resolve({ ok: false, error: '目标网址仅支持 http:// 或 https:// 协议（SSRF 防护）' });
        }
        return Promise.resolve({ ok: true });
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return Promise.resolve({ ok: false, error: '目标网址仅支持 http:// 或 https:// 协议（SSRF 防护）' });
      }
      // Reject embedded credentials synchronously BEFORE any origin-cache lookup
      if (parsed.username || parsed.password) {
        return Promise.resolve({
          ok: false,
          error: isMainDoc ? '目标网址不允许包含内嵌账号或密码凭据（SSRF 防护）' : 'blocked-subresource-creds',
        });
      }
      if (!isMainDoc && BLOCKED_TRACKING_HOST_RE.test(parsed.hostname)) {
        return Promise.resolve({ ok: false, error: 'blocked-tracker' });
      }

      // Always run full URL validation on main-frame document navigations/redirects; cache origin checks for subresources
      if (isMainDoc) {
        return assertSafeOutboundUrl(reqUrl, { label: '目标网址', ...opts?.guard })
          .then(() => ({ ok: true }))
          .catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      }

      const originKey = parsed.origin;
      let cached = originCheckCache.get(originKey);
      if (!cached) {
        cached = assertSafeOutboundUrl(reqUrl, { label: '网页资源', ...opts?.guard })
          .then(() => true)
          .catch(() => false);
        originCheckCache.set(originKey, cached);
      }
      return cached.then((ok) => (ok ? { ok: true } : { ok: false, error: 'blocked-subresource' }));
    };

    cdp.on('Fetch.requestPaused', (params, sid) => {
      if (browserLevelFetch ? sid !== undefined : sid !== sessionId) return;
      const replySid = browserLevelFetch ? undefined : sessionId;
      const requestId = String(params.requestId || '');
      const req = (params.request || {}) as { url?: string };
      const reqUrl = String(req.url || '');
      const resourceType = String(params.resourceType || '');
      const reqFrameId = String(params.frameId || '');
      const isMainDoc =
        resourceType === 'Document' && (!mainFrameId || !reqFrameId || reqFrameId === mainFrameId);

      const failReq = () =>
        cdp
          ?.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, replySid, 2_000)
          .catch(() => undefined);
      const continueReq = () =>
        cdp
          ?.send('Fetch.continueRequest', { requestId }, replySid, 2_000)
          .catch(() => undefined);

      if (fatalError) {
        void failReq();
        return;
      }

      if (isMainDoc) {
        mainDocNavCount += 1;
        if (mainDocNavCount > MAX_MAIN_REDIRECTS + 1) {
          void failReq();
          triggerFatal(new BrowserCaptureSsrfError('目标网址重定向次数过多，已拦截（SSRF 防护）'));
          return;
        }
      } else {
        if (BLOCKED_RESOURCE_TYPES.has(resourceType)) {
          void failReq();
          return;
        }
        subrequestCount += 1;
        if (subrequestCount > MAX_BROWSER_SUBREQUESTS) {
          void failReq();
          return;
        }
      }

      void checkOriginSafe(reqUrl, isMainDoc).then((verdict) => {
        if (verdict.ok && !fatalError) {
          void continueReq();
        } else {
          void failReq();
          if (isMainDoc && verdict.error) {
            triggerFatal(new BrowserCaptureSsrfError(verdict.error));
          }
        }
      });
    });

    cdp.on('Network.responseReceived', (params, sid) => {
      if (sid !== sessionId) return;
      const type = String(params.type || '');
      const frameId = String(params.frameId || '');
      if (type !== 'Document') return;
      if (mainFrameId && frameId && frameId !== mainFrameId) return;
      const response = (params.response || {}) as {
        status?: number;
        headers?: Record<string, string>;
        mimeType?: string;
      };
      if (typeof response.status === 'number') {
        mainHttpStatus = response.status;
      }
      const headerCt = Object.entries(response.headers || {}).find(
        ([k]) => k.toLowerCase() === 'content-type'
      )?.[1];
      mainContentType = (headerCt || response.mimeType || '').toLowerCase();
      if (mainHttpStatus >= 400) {
        triggerFatal(new BrowserCaptureHttpError(mainHttpStatus));
      } else if (
        mainContentType &&
        !mainContentType.includes('text/html') &&
        !mainContentType.includes('application/xhtml') &&
        !mainContentType.includes('text/plain')
      ) {
        triggerFatal(new BrowserCaptureNonHtmlError(mainContentType));
      }
    });

    let dclCount = 0;
    let loadCount = 0;
    let navInFlight = false;
    const dclWaiters: Array<() => void> = [];
    const loadWaiters: Array<() => void> = [];
    const fatalPromise = new Promise<never>((_res, rej) => {
      rejectWaiters = rej;
    });
    fatalPromise.catch(() => undefined);

    const waitForNextDcl = (targetCount: number, maxWaitMs: number) => {
      if (dclCount >= targetCount) return Promise.resolve();
      return Promise.race([
        new Promise<void>((resolve) => {
          const check = () => {
            if (dclCount >= targetCount) resolve();
            else dclWaiters.push(check);
          };
          dclWaiters.push(check);
        }),
        fatalPromise,
        new Promise<void>((r) => setTimeout(r, maxWaitMs)),
      ]);
    };

    const waitForNextLoad = (targetCount: number, maxWaitMs: number) => {
      if (loadCount >= targetCount) return Promise.resolve();
      return Promise.race([
        new Promise<void>((resolve) => {
          const check = () => {
            if (loadCount >= targetCount) resolve();
            else loadWaiters.push(check);
          };
          loadWaiters.push(check);
        }),
        fatalPromise,
        new Promise<void>((r) => setTimeout(r, maxWaitMs)),
      ]);
    };

    cdp.on('Page.frameStartedNavigating', (params, sid) => {
      if (sid !== sessionId) return;
      const fid = String(params.frameId || '');
      if (fid && mainFrameId && fid !== mainFrameId) return;
      navInFlight = true;
    });
    cdp.on('Page.domContentEventFired', (_p, sid) => {
      if (sid !== sessionId) return;
      navInFlight = false;
      dclCount += 1;
      const list = dclWaiters.splice(0, dclWaiters.length);
      for (const fn of list) fn();
    });
    cdp.on('Page.loadEventFired', (_p, sid) => {
      if (sid !== sessionId) return;
      navInFlight = false;
      loadCount += 1;
      const list = loadWaiters.splice(0, loadWaiters.length);
      for (const fn of list) fn();
    });

    const navRes = await Promise.race([
      cdp.send('Page.navigate', { url: safeInitialUrl }, sessionId, Math.min(9_000, remaining())),
      fatalPromise,
    ]);
    if (typeof navRes.frameId === 'string' && navRes.frameId) {
      mainFrameId = navRes.frameId;
    }
    if (typeof navRes.errorText === 'string' && navRes.errorText) {
      if (fatalError) throw fatalError;
      throw new Error(`页面导航失败: ${navRes.errorText}`);
    }

    const settlePageRender = async (expectedDcl: number, expectedLoad: number) => {
      await waitForNextDcl(expectedDcl, Math.min(8_000, remaining()));
      if (fatalError) throw fatalError;

      const postDclWait = Math.min(3_200, Math.max(500, remaining() - 2_800));
      await waitForNextLoad(expectedLoad, postDclWait);
      if (fatalError) throw fatalError;

      await cdp!
        .send(
          'Runtime.evaluate',
          {
            awaitPromise: true,
            returnByValue: true,
            expression: `Promise.race([document.fonts ? document.fonts.ready.then(() => true) : Promise.resolve(true), new Promise(r => setTimeout(() => r(false), 1200))])`,
          },
          sessionId,
          2_000
        )
        .catch(() => undefined);
      await new Promise<void>((r) => setTimeout(r, Math.min(450, Math.max(100, remaining() - 1_500))));
      if (fatalError) throw fatalError;
    };

    await settlePageRender(1, 1);

    // Handle client-side JS geo/locale redirects (e.g. feishu.cn -> larksuite.com) gracefully within budget
    let rawResult: Omit<RenderedWebsiteCapture, 'browserName' | 'elapsedMs'> | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (navInFlight && remaining() > 2_000) {
        await settlePageRender(dclCount + 1, loadCount + 1);
      }
      try {
        const evalRes = await cdp.send(
          'Runtime.evaluate',
          {
            returnByValue: true,
            expression: IN_PAGE_VISUAL_INSPECTOR_EXPR,
          },
          sessionId,
          Math.min(4_500, remaining())
        );
        const val = (evalRes.result as { value?: Omit<RenderedWebsiteCapture, 'browserName' | 'elapsedMs'> } | undefined)
          ?.value;
        if (val && typeof val === 'object' && val.finalUrl) {
          if (attempt === 0 && navInFlight && remaining() > 2_000) {
            await settlePageRender(dclCount + 1, loadCount + 1);
            continue;
          }
          // If page looks like an empty redirect stub (no readable text yet), wait briefly to see if JS triggers navigation
          if (
            attempt === 0 &&
            val.visibleElementCount < 3 &&
            val.visibleTextLength < 10 &&
            remaining() > 3_500
          ) {
            const dclBefore = dclCount;
            await new Promise<void>((r) => setTimeout(r, 600));
            if (fatalError) throw fatalError;
            if (navInFlight || dclCount > dclBefore) {
              await settlePageRender(Math.max(dclBefore + 1, dclCount), Math.max(loadCount + (navInFlight ? 1 : 0), loadCount));
              continue;
            }
          }
          rawResult = val;
          break;
        }
      } catch {
        if (fatalError) throw fatalError;
        if (attempt === 0 && remaining() > 2_500) {
          await settlePageRender(dclCount + 1, loadCount + 1);
          continue;
        }
        throw new Error('页面计算样式采集失败');
      }
    }

    if (!rawResult || typeof rawResult !== 'object' || !rawResult.finalUrl) {
      return null;
    }

    // Defense-in-depth: validate final browser URL via SSRF guard
    try {
      await assertSafeOutboundUrl(rawResult.finalUrl, { label: '目标网址', ...opts?.guard });
    } catch (err) {
      throw new BrowserCaptureSsrfError(err instanceof Error ? err.message : String(err));
    }

    if (isLikelyBotChallengePage(rawResult)) {
      return null;
    }

    // Optional viewport screenshot (at 0.5 scale = 720x450 PNG) for pixel verification + multimodal LLM vision
    let screenshotPng: Buffer | undefined;
    let screenshotStats: RenderedScreenshotColorStats | null = null;
    if (opts?.captureScreenshot !== false && remaining() >= 1_200) {
      try {
        const shot = await cdp.send(
          'Page.captureScreenshot',
          {
            format: 'png',
            clip: { x: 0, y: 0, width: 1440, height: 900, scale: 0.5 },
            captureBeyondViewport: false,
          },
          sessionId,
          Math.min(3_000, remaining())
        );
        if (typeof shot.data === 'string' && shot.data.length > 100) {
          screenshotPng = Buffer.from(shot.data, 'base64');
          screenshotStats = samplePngVisualColors(screenshotPng);
        }
      } catch {
        // Screenshot is optional; DOM computed telemetry is already captured
      }
    }

    return {
      ...rawResult,
      screenshotPng,
      screenshotStats,
      browserName: browser.browserName,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (
      err instanceof BrowserCaptureSsrfError ||
      err instanceof BrowserCaptureNonHtmlError ||
      err instanceof BrowserCaptureHttpError
    ) {
      throw err;
    }
    // Check if an SSRF error bubbled from assertSafeOutboundUrl
    if (err instanceof Error && /SSRF|仅支持|不允许包含|缺少有效主机名|格式不正确|未通过安全校验/.test(err.message)) {
      throw err;
    }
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
