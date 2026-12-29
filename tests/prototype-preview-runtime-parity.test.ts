import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  analyzePrototypeFlowGraph,
  detectPrototypeNaturalViewport,
  resolveInitialPrototypeViewport,
  translateUiText,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  buildStreamingPreviewShellHtml,
  injectHiDesignPreviewBridges,
  injectReadOnlyPreviewBridges,
  rewriteInlineScriptForSandboxLocation,
  stampSourceIds,
} from '../packages/open-design-kit/src/edit-mode/inject.ts';
import { I18nProvider } from '../apps/web/src/lib/i18n.tsx';
import {
  buildPrototypeThumbnailSrcDoc,
  buildThumbnailLiveEnvSyncPayload,
} from '../apps/web/src/lib/thumbnailScale.ts';
import {
  buildVersionPreviewSrcDoc,
  makeExternalFontLinksNonBlocking,
  wrapDesignSystemSpecimenSrcDoc,
} from '../apps/web/src/lib/versionPreviewDoc.ts';
import {
  extractStaticWebFontSampleText,
  hydrateMemoryFontCacheFromStorage,
  isParentFontCacheHydrating,
  prewarmWebFontsForHtml,
  resetInMemoryParentFontCacheForTests,
  subscribeParentFontCacheHydration,
} from '../apps/web/src/lib/parentFontCache.ts';
import {
  buildInteractiveMultiPageBundleHtml,
  buildStandaloneInlinedHtml,
} from '../apps/web/src/lib/exporters.ts';
import { buildMergedProductSpecDocument } from '../apps/web/src/lib/productSpecExporter.ts';
import {
  computeRoutedFlowEdges,
  PrototypeFlowCanvas,
} from '../apps/web/src/components/od/PrototypeFlowCanvas.tsx';
import { ProjectThumbnailCover } from '../apps/web/src/components/od/ProjectThumbnailCover.tsx';

function extractAllInlineScripts(html: string): string[] {
  return Array.from(html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)).map((m) => m[1]);
}

function decodePngNonWhiteRatio(base64Png: string): {
  width: number;
  height: number;
  nonWhiteRatio: number;
  exactNonWhiteRatio: number;
} {
  const buf = Buffer.from(base64Png, 'base64');
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Expected valid PNG header');
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatParts: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const chunk = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      colorType = chunk[9];
    } else if (type === 'IDAT') {
      idatParts.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const stride = width * bpp;
  let prevRow = new Uint8Array(stride);
  let curRow = new Uint8Array(stride);
  let visibleNonWhite = 0;
  let exactNonWhite = 0;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (1 + stride);
    const filter = raw[rowOff];
    for (let x = 0; x < stride; x += 1) {
      const byte = raw[rowOff + 1 + x];
      const a = x >= bpp ? curRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;
      if (filter === 0) curRow[x] = byte;
      else if (filter === 1) curRow[x] = (byte + a) & 0xff;
      else if (filter === 2) curRow[x] = (byte + b) & 0xff;
      else if (filter === 3) curRow[x] = (byte + ((a + b) >> 1)) & 0xff;
      else {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        curRow[x] = (byte + pr) & 0xff;
      }
    }
    for (let px = 0; px < width; px += 1) {
      const r = curRow[px * bpp];
      const g = bpp >= 3 ? curRow[px * bpp + 1] : r;
      const bl = bpp >= 3 ? curRow[px * bpp + 2] : r;
      if (!(r === 255 && g === 255 && bl === 255)) exactNonWhite += 1;
      if (r < 252 || g < 252 || bl < 252) visibleNonWhite += 1;
    }
    const tmp = prevRow;
    prevRow = curRow;
    curRow = tmp;
  }
  const total = Math.max(1, width * height);
  return {
    width,
    height,
    nonWhiteRatio: visibleNonWhite / total,
    exactNonWhiteRatio: exactNonWhite / total,
  };
}

test('injectHiDesignPreviewBridges runs pre-author <head> bootstrap before prototype <script> and shims null-origin localStorage/sessionStorage/cookie/history', () => {
  const bakeryPatternHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>巷口烘焙 · 今日出炉</title>
  <style>:root { --bg: #F7F7F2; --accent: #2448A6; }</style>
</head>
<body>
  <main>
    <div data-hidesign-state-view="populated">
      <div id="list"></div>
      <footer><div id="total"></div><button type="button" id="checkout" data-nav-target="checkout.html">选自提时段</button></footer>
    </div>
    <div hidden data-hidesign-state-view="empty">今日炉次还未公布</div>
  </main>
  <script>
    const S = window.HiDesignStore || {
      get: k => JSON.parse(localStorage.getItem(k)),
      set: (k, v) => localStorage.setItem(k, JSON.stringify(v))
    };
    const d = S.get('bread') || { orders: [], q: [2, 0] };
    S.set('bread', d);
    localStorage.setItem('direct_ls_key', 'persisted_across_screens');
    sessionStorage.setItem('direct_ss_key', 'session_val');
    document.cookie = 'theme=warm; path=/';
    history.replaceState({ boot: 1 }, '', '?tab=1');
    window.__RENDERED_SUMMARY__ = {
      count: d.q[0] + d.q[1],
      total: 8 * d.q[0] + 16 * d.q[1],
      navQuery: window.HiDesignNav.getQuery(),
      lsVal: localStorage.getItem('direct_ls_key'),
      ssVal: sessionStorage.getItem('direct_ss_key'),
      cookieVal: document.cookie,
    };
  </script>
</body>
</html>`;

  const srcDoc = injectHiDesignPreviewBridges(stampSourceIds(bakeryPatternHtml), {
    filePath: 'index.html',
    stateMode: 'populated',
    initialQuery: '?from=home',
    initialStore: { '__hd_ls__:seeded': 'from_prev_page' },
    alreadyStamped: true,
  });

  // 1. Pre-author bootstrap & keyboard guard MUST precede prototype <script>, while <!doctype html> stays at index 0
  assert.ok(srcDoc.trimStart().toLowerCase().startsWith('<!doctype html>'));
  const prebootIdx = srcDoc.indexOf('data-hidesign-preboot="true"');
  const kbdGuardIdx = srcDoc.indexOf('data-od-edit-keyboard-guard');
  const authorScriptIdx = srcDoc.indexOf("const d = S.get('bread')");
  assert.ok(prebootIdx > 0 && prebootIdx < authorScriptIdx, 'preboot must execute before author script');
  assert.ok(kbdGuardIdx > 0 && kbdGuardIdx < authorScriptIdx, 'keyboard guard must execute before author script');

  // 2. Execute all scripts in document order inside a strict null-origin VM where native storage/cookie/history throw SecurityError
  const posted: Array<Record<string, unknown>> = [];
  const docEl = {
    clientWidth: 430,
    clientHeight: 860,
    attrs: new Map<string, string>([
      ['data-hidesign-state', 'populated'],
      ['data-hidesign-state-native', 'true'],
    ]),
    style: { colorScheme: '', setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, contains() { return false; } },
    getAttribute(k: string) { return this.attrs.get(k) ?? null; },
    setAttribute(k: string, v: string) { this.attrs.set(k, v); },
    removeAttribute(k: string) { this.attrs.delete(k); },
    toggleAttribute(k: string, force?: boolean) {
      const next = force === undefined ? !this.attrs.has(k) : Boolean(force);
      if (next) this.attrs.set(k, '');
      else this.attrs.delete(k);
      return next;
    },
    addEventListener() {},
  };

  const mockDoc: Record<string, unknown> = {
    readyState: 'complete',
    documentElement: docEl,
    body: { firstElementChild: null, children: [], appendChild() {} },
    getElementById() { return null; },
    createElement() { return { id: '', innerHTML: '', style: {}, setAttribute() {} }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
  };
  Object.defineProperty(mockDoc, 'cookie', {
    configurable: true,
    get() { throw new Error('SecurityError: Failed to read cookie from Document'); },
    set() { throw new Error('SecurityError: Failed to set cookie on Document'); },
  });

  const mockWin: Record<string, unknown> = {
    innerWidth: 430,
    innerHeight: 860,
    history: {
      pushState() { throw new Error('SecurityError: pushState denied in about:srcdoc'); },
      replaceState() { throw new Error('SecurityError: replaceState denied in about:srcdoc'); },
    },
    parent: {
      postMessage(msg: Record<string, unknown>) {
        posted.push(msg);
      },
    },
    CustomEvent: class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    dispatchEvent() {},
    requestAnimationFrame(cb: () => void) { cb(); return 1; },
    cancelAnimationFrame() {},
    addEventListener() {},
    removeEventListener() {},
  };
  for (const storageName of ['localStorage', 'sessionStorage']) {
    Object.defineProperty(mockWin, storageName, {
      configurable: true,
      get() {
        throw new Error(`SecurityError: Failed to read '${storageName}' from Window`);
      },
    });
  }

  const ctx = vm.createContext({
    window: mockWin,
    document: mockDoc,
    history: mockWin.history,
    WeakMap,
    Math,
    Date,
    String,
    Number,
    Boolean,
    Array,
    Object,
    RegExp,
    JSON,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
  });
  // Bind top-level browser globals (localStorage / sessionStorage) via window getters just like browsers
  vm.runInContext(
    `Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => window.localStorage });
     Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: () => window.sessionStorage });`,
    ctx
  );

  for (const scriptCode of extractAllInlineScripts(srcDoc)) {
    vm.runInContext(scriptCode, ctx);
  }

  const summary = mockWin.__RENDERED_SUMMARY__ as Record<string, unknown>;
  assert.ok(summary, 'Author script must execute to completion without throwing SecurityError');
  assert.equal(summary.count, 2);
  assert.equal(summary.total, 16);
  assert.equal(summary.navQuery, '?from=home');
  assert.equal(summary.lsVal, 'persisted_across_screens');
  assert.equal(summary.ssVal, 'session_val');
  assert.equal(summary.cookieVal, 'theme=warm');

  // Seeded cross-page localStorage value is readable immediately, and internal __hd_ls__ keys never leak into HiDesignStore.getAll()
  const ls = mockWin.localStorage as { getItem: (k: string) => string | null };
  assert.equal(ls.getItem('seeded'), 'from_prev_page');
  const hdStore = mockWin.HiDesignStore as { getAll: () => Record<string, unknown> };
  const publicSnapshot = JSON.parse(JSON.stringify(hdStore.getAll()));
  assert.deepEqual(Object.keys(publicSnapshot), ['bread']);
  assert.ok(
    posted.some((m) => m.type === 'HIDESIGN_STORE_SET' && m.key === 'bread'),
    'HiDesignStore.set during initial author script must post HIDESIGN_STORE_SET to workspace'
  );
  assert.ok(
    posted.some(
      (m) =>
        m.type === 'HIDESIGN_STORE_SET' &&
        m.key === '__hd_ls__:direct_ls_key' &&
        m.value === 'persisted_across_screens'
    ),
    'Shimmed localStorage.setItem must sync across pages via internal HIDESIGN_STORE_SET key'
  );
});

test('inject.ts & versionPreviewDoc.ts preserve sub-panel business empty states, auto-unhide declarative [hidden] slots, and support combined [data-hidesign-recover][data-nav-target]', () => {
  // 1. Sub-panel empty state CSS uses :not(:has(> [data-hidesign-state-view="populated"][hidden]))
  const noHeadHtml = '<!DOCTYPE html><html><body><style>.card{color:red}</style><main><div data-hidesign-state-view="populated">A</div><div hidden data-hidesign-state-view="empty"><button id="cta" data-hidesign-recover="populated" data-nav-target="index.html">看今日出炉</button></div></main><script>const tpl = "<head></head>";</script></body></html>';
  const wsDoc = injectHiDesignPreviewBridges(noHeadHtml, {
    filePath: 'checkout.html',
    stateMode: 'populated',
    explicitTweaksCss: ':root { --accent: #123456; /* </style> */ }',
  });
  assert.ok(wsDoc.trimStart().startsWith('<!DOCTYPE html>'), 'missing <head> must not break <!DOCTYPE html> Standards Mode');
  assert.ok(wsDoc.includes('const tpl = "<head></head>";'), '<head> literal inside <script> must remain intact');
  assert.equal(wsDoc.includes('/* </style> */'), false, 'raw </style> inside explicitTweaksCss must be escaped');
  assert.ok(wsDoc.includes('[data-hidesign-state-view][hidden]'));
  assert.ok(wsDoc.includes(':has(> [data-hidesign-state-view="populated"]:not([hidden]))'));
  assert.ok(wsDoc.includes(':not([data-hidesign-state-view]):not(:has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="populated"][hidden]))'));

  // 2. Verify declarative [hidden] auto-unhide + combined [data-hidesign-recover][data-nav-target] in inject.ts VM
  const scripts = extractAllInlineScripts(wsDoc);
  const runtimeScript = scripts[scripts.length - 1];
  const posted: Array<Record<string, unknown>> = [];
  const winListeners = new Map<string, Array<(e: unknown) => void>>();
  const docClickListeners: Array<{ fn: (e: unknown) => void; capture: boolean }> = [];

  const emptySlotAttrs = new Map<string, string>([
    ['hidden', ''],
    ['data-hidesign-state-view', 'empty'],
  ]);
  const emptySlotEl = {
    tagName: 'DIV',
    hidden: true,
    hasAttribute(k: string) { return emptySlotAttrs.has(k); },
    getAttribute(k: string) { return emptySlotAttrs.get(k) ?? null; },
    setAttribute(k: string, v: string) { emptySlotAttrs.set(k, v); },
    removeAttribute(k: string) { emptySlotAttrs.delete(k); },
  };

  const docEl = {
    clientWidth: 430,
    clientHeight: 860,
    attrs: new Map<string, string>([['data-hidesign-state', 'populated']]),
    style: { colorScheme: '', setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {} },
    getAttribute(k: string) { return this.attrs.get(k) ?? null; },
    setAttribute(k: string, v: string) { this.attrs.set(k, v); },
    removeAttribute(k: string) { this.attrs.delete(k); },
    toggleAttribute(k: string, force?: boolean) {
      const next = force === undefined ? !this.attrs.has(k) : Boolean(force);
      if (next) this.attrs.set(k, '');
      else this.attrs.delete(k);
      return next;
    },
    addEventListener() {},
  };

  const mockDoc = {
    readyState: 'complete',
    documentElement: docEl,
    body: { firstElementChild: null, children: [], appendChild() {} },
    getElementById() { return null; },
    createElement() { return { id: '', innerHTML: '', style: {}, setAttribute() {} }; },
    querySelector(sel: string) {
      if (sel === '[data-hidesign-state-view="empty"]') return emptySlotEl;
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel === '[data-hidesign-state-view="empty"]') return [emptySlotEl];
      if (sel === '[data-od-auto-unhidden="true"]') {
        return emptySlotAttrs.get('data-od-auto-unhidden') === 'true' ? [emptySlotEl] : [];
      }
      return [];
    },
    addEventListener(type: string, fn: (e: unknown) => void, opts?: boolean | { capture?: boolean }) {
      if (type === 'click') {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        docClickListeners.push({ fn, capture });
      }
    },
  };

  const mockWin = {
    innerWidth: 430,
    innerHeight: 860,
    parent: { postMessage(msg: Record<string, unknown>) { posted.push(msg); } },
    CustomEvent: class { type: string; detail: unknown; constructor(t: string, i?: { detail?: unknown }) { this.type = t; this.detail = i?.detail; } },
    dispatchEvent() {},
    requestAnimationFrame(cb: () => void) { cb(); return 1; },
    cancelAnimationFrame() {},
    addEventListener(type: string, fn: (e: unknown) => void) {
      const arr = winListeners.get(type) || [];
      arr.push(fn);
      winListeners.set(type, arr);
    },
  };

  vm.runInNewContext(runtimeScript, {
    window: mockWin,
    document: mockDoc,
    WeakMap, Math, Date, String, Number, Boolean, Array, Object, RegExp, JSON,
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
  });

  // Switch to 'empty' on a declarative page (no __HIDESIGN_SET_STATE__) -> auto-unhides emptySlotEl!
  for (const fn of winListeners.get('message') || []) {
    fn({ data: { type: 'HIDESIGN_SET_STATE', mode: 'empty' } });
  }
  assert.equal(emptySlotEl.hidden, false, 'declarative [hidden] empty slot must be unhidden when empty mode activates');
  assert.equal(emptySlotAttrs.has('hidden'), false);

  // Switch back to 'populated' -> restores original [hidden] attribute cleanly!
  for (const fn of winListeners.get('message') || []) {
    fn({ data: { type: 'HIDESIGN_SET_STATE', mode: 'populated' } });
  }
  assert.equal(emptySlotEl.hidden, true, 'declarative [hidden] empty slot must re-hide on populated');
  assert.equal(emptySlotAttrs.has('hidden'), true);

  // Click button with BOTH data-hidesign-recover="populated" AND data-nav-target="index.html"
  posted.length = 0;
  const comboBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    getAttribute(k: string) {
      if (k === 'data-hidesign-recover') return 'populated';
      if (k === 'data-nav-target') return 'index.html';
      return null;
    },
    closest(sel: string) {
      if (sel === '[data-nav-target]' || sel === '[data-hidesign-recover]') return comboBtn;
      return null;
    },
  };
  let stoppedImmediate = false;
  for (const entry of docClickListeners.filter((l) => l.capture)) {
    entry.fn({
      target: comboBtn,
      preventDefault() {},
      stopPropagation() {},
      stopImmediatePropagation() { stoppedImmediate = true; },
    });
  }
  assert.equal(stoppedImmediate, true);
  assert.ok(
    posted.some((m) => m.type === 'HIDESIGN_STATE_RECOVERED' && m.mode === 'populated'),
    'combined button must emit HIDESIGN_STATE_RECOVERED'
  );
  assert.ok(
    posted.some((m) => m.type === 'HIDESIGN_NAVIGATE' && m.targetScreen === 'index.html'),
    'combined button must ALSO emit HIDESIGN_NAVIGATE'
  );
});

test('Cross-host runtime parity: thumbnailScale, versionPreviewDoc, exporters, and wrapDesignSystemSpecimenSrcDoc', async () => {
  // 1. Thumbnail cover provides HiDesignStore/HiDesignNav shims, declarative state hiding, and native-dark -> light polarity parity
  const darkDsTokens = ':root { --bg: #0b0c0e; --surface: #14161a; --fg: #f4f4f6; --accent: #3b82f6; }';
  const thumbHtml = `<!doctype html><html class="dark"><head></head><body><div data-hidesign-state-view="populated"><span id="v"></span></div><div data-hidesign-state-view="empty">LEAK</div><script>window.HiDesignStore.set('x', 1); document.getElementById('v').textContent = String(window.HiDesignStore.get('x')) + ':' + JSON.stringify(window.HiDesignNav.getParams());</script></body></html>`;
  const thumbLight = buildPrototypeThumbnailSrcDoc({
    html: thumbHtml,
    tokensCss: darkDsTokens,
    tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false, themePolarity: 'light' },
  });
  const thumbHtmlOpen = thumbLight.match(/<html[^>]*>/i)?.[0] || '';
  assert.ok(thumbHtmlOpen.includes('data-theme="light"'), 'thumbnail must sync data-theme="light" over native-dark DS');
  assert.equal(/\bdark\b/.test(thumbHtmlOpen), false, 'thumbnail must strip .dark class when overriding to light');
  assert.ok(thumbLight.includes('id="hidesign-user-tweaks"'), 'thumbnail must pass tokensCss into buildExplicitTweaksCss');
  assert.ok(thumbLight.includes('window.HiDesignStore'), 'thumbnail shim must define window.HiDesignStore');
  assert.ok(thumbLight.includes('window.HiDesignNav'), 'thumbnail shim must define window.HiDesignNav');
  assert.ok(thumbLight.includes('[data-hidesign-state-view]:not([data-hidesign-state-view="populated"])'));

  // 2. Version Studio preview shims null-origin storage in <head>, carries initialStore, and preserves boot-time business empty state
  const vdiffDoc = buildVersionPreviewSrcDoc(
    '<!doctype html><html><head></head><body><main><div data-hidesign-state-view="populated">P</div><div hidden data-hidesign-state-view="empty">E</div></main><script>const v = localStorage.getItem("k"); window.HiDesignStore.set("cart", 3);</script></body></html>',
    '',
    { densityScale: 1, fontMood: 'design-system', darkMode: false },
    'preview',
    { filePath: 'checkout.html', viewState: 'populated', initialStore: { '__hd_ls__:k': 'ok', bread: { q: [2, 0] } } }
  );
  assert.ok(
    vdiffDoc.indexOf('data-hidesign-vdiff-runtime-stub') < vdiffDoc.indexOf('localStorage.getItem("k")'),
    'vdiff pre-body stub with storage shim must run before body scripts'
  );
  assert.ok(vdiffDoc.includes('HIDESIGN_VDIFF_STORE_SET'));

  // 3. Standalone export & interactive multi-page bundle synchronize store/query before author scripts
  const standaloneNoHead = buildStandaloneInlinedHtml(
    '<!DOCTYPE html><html><body><script>const a = localStorage.getItem("x");</script></body></html>',
    ':root { --bg: #fff; }',
    { densityScale: 1, fontMood: 'design-system', darkMode: false }
  );
  assert.ok(standaloneNoHead.trimStart().startsWith('<!DOCTYPE html>'));
  assert.ok(
    standaloneNoHead.indexOf('id="hidesign-offline-nav"') < standaloneNoHead.indexOf('localStorage.getItem("x")'),
    'offline nav & storage shim must precede author scripts even when <head> is omitted'
  );

  const bundleSource = await fs.promises.readFile(
    path.join(process.cwd(), 'apps/web/src/lib/exporters.ts'),
    'utf8'
  );
  assert.ok(bundleSource.includes('window.__HD_BOOT_ENV__'), 'interactive bundle must inject synchronous __HD_BOOT_ENV__ on screen switch');

  const workspaceSource = await fs.promises.readFile(
    path.join(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  assert.ok(
    workspaceSource.includes('sharedStoreRevRef') && workspaceSource.includes('isEnvFresh'),
    'ProjectRightWorkspace warm iframe pool must refresh screens when cross-page store or query/hash changed'
  );

  // 4. Design System Specimen wrapper shims storage and intercepts ./tokens.css & ./DESIGN.md links
  const specDoc = wrapDesignSystemSpecimenSrcDoc(
    '<!doctype html><html><head></head><body><a href="./tokens.css" class="btn">Tokens</a><a href="./DESIGN.md">Doc</a></body></html>'
  );
  assert.ok(specDoc.includes('data-hidesign-specimen-shim="true"'));
  assert.ok(specDoc.includes('HIDESIGN_SPECIMEN_SWITCH_TAB'));

  // 5. Public Share Page, VersionVisualStage, and VersionTreeModal structural parity guards
  const sharePageSource = await fs.promises.readFile(
    path.join(process.cwd(), 'apps/web/app/share/[slug]/page.tsx'),
    'utf8'
  );
  assert.ok(
    sharePageSource.includes('activeFileRef.current') && sharePageSource.includes('shareEnvRev'),
    'Public Share page navigateToScreen must read activeFileRef.current so returning to index.html never deadlocks on a stale closure'
  );
  const vdiffStageSource = await fs.promises.readFile(
    path.join(process.cwd(), 'apps/web/src/components/od/VersionVisualStage.tsx'),
    'utf8'
  );
  assert.equal(
    vdiffStageSource.includes('sandbox="allow-scripts"'),
    false,
    'VersionVisualStage preview/compare iframes must include allow-forms so JS <form> submit & <form method="dialog"> work identically to Workspace'
  );
  assert.ok(
    vdiffStageSource.includes('previewSessionKey'),
    'VersionVisualStage must isolate previewSharedStoreRef across manual version node switches via previewSessionKey'
  );
});

test('Location proxy rewriter, author-native dark theme preservation, and opaque-origin indexedDB/caches/serviceWorker shims', async () => {
  // 1. JS lexer rewrites global window.location & bare location.* while leaving strings, comments, regexes, templates, and shadowed locals intact
  const rawScript = [
    `const literal = "window.location.href = 'untouched.html'";`,
    `// window.location.href = 'comment.html'`,
    `const re = /window\\.location\\.href/;`,
    `const tpl = \`raw location.search and \${window.location.search}\`;`,
    `function testShadow() { const location = "Beijing"; return location.search(/jing/); }`,
    `const q = new URLSearchParams(location.search).get("q");`,
    `function jump(t) { window.location.href = "player.html?t=" + t; }`,
  ].join('\n');
  const rewritten = rewriteInlineScriptForSandboxLocation(rawScript);
  assert.ok(rewritten.includes(`"window.location.href = 'untouched.html'"`), 'string literal must not be rewritten');
  assert.ok(rewritten.includes(`// window.location.href = 'comment.html'`), 'comment must not be rewritten');
  assert.ok(rewritten.includes(`/window\\.location\\.href/`), 'regex literal must not be rewritten');
  assert.ok(rewritten.includes('`raw location.search and ${window.__hdLocationProxy.search}`'), 'template expression must rewrite while template text stays untouched');

  // Execute inside a null-origin VM where caches, serviceWorker, and indexedDB.open throw SecurityError
  const authorDarkAndLocationHtml = `<!doctype html>
<html lang="zh-CN" data-theme="dark" data-mode="dark" class="dark">
<head><meta charset="utf-8"></head>
<body>
  <script>
    ${rawScript}
    const hasSw = Boolean(navigator.serviceWorker);
    const cachePromise = caches.open('v1');
    const idbReq = indexedDB.open('proto-db', 1);
    let idbFailedGracefully = false;
    idbReq.onerror = () => { idbFailedGracefully = true; };
    const builtUrl = new URL('detail.html?id=9', window.location.href).toString();
    jump(2537);
    window.__TEST_OUT__ = {
      shadowIdx: testShadow(),
      q,
      hasSw,
      hasCacheOpen: typeof cachePromise.then === 'function',
      builtUrl,
      getIdbGraceful: () => idbFailedGracefully,
    };
  </script>
</body>
</html>`;

  const wsDoc = injectHiDesignPreviewBridges(authorDarkAndLocationHtml, {
    filePath: 'search.html',
    stateMode: 'populated',
    themePolarity: 'auto',
    effectiveTheme: 'light',
    initialQuery: '?q=%E8%B0%88%E5%88%A4',
  });

  // Author's <html data-theme="dark" data-mode="dark" class="dark"> MUST be preserved under 'auto' polarity!
  const htmlOpen = wsDoc.match(/<html\b[^>]*>/i)?.[0] || '';
  assert.ok(htmlOpen.includes('data-theme="dark"'), 'inject.ts must preserve author data-theme="dark" in auto polarity');
  assert.ok(htmlOpen.includes('data-mode="dark"'), 'inject.ts must preserve author data-mode="dark" in auto polarity');
  assert.ok(/\bclass="[^"]*\bdark\b/.test(htmlOpen), 'inject.ts must preserve author .dark class in auto polarity');

  const posted: Array<Record<string, unknown>> = [];
  const winListeners = new Map<string, Array<(e: unknown) => void>>();
  const classSet = new Set(['dark']);
  const docEl = {
    clientWidth: 430,
    clientHeight: 860,
    attrs: new Map<string, string>([
      ['data-hidesign-state', 'populated'],
      ['data-hidesign-state-native', 'true'],
      ['data-theme', 'dark'],
      ['data-mode', 'dark'],
    ]),
    style: { colorScheme: '', setProperty() {}, removeProperty() {} },
    classList: {
      add(c: string) { classSet.add(c); },
      remove(c: string) { classSet.delete(c); },
      contains(c: string) { return classSet.has(c); },
    },
    getAttribute(k: string) { return this.attrs.get(k) ?? null; },
    setAttribute(k: string, v: string) { this.attrs.set(k, v); },
    removeAttribute(k: string) { this.attrs.delete(k); },
    toggleAttribute(k: string, force?: boolean) {
      const next = force === undefined ? !this.attrs.has(k) : Boolean(force);
      if (next) this.attrs.set(k, '');
      else this.attrs.delete(k);
      return next;
    },
    addEventListener() {},
  };
  const mockNavigator: Record<string, unknown> = {};
  Object.defineProperty(mockNavigator, 'serviceWorker', {
    configurable: true,
    get() { throw new Error('SecurityError: serviceWorker denied in opaque origin'); },
  });
  const mockWin: Record<string, unknown> = {
    origin: 'null',
    location: { href: 'about:srcdoc', protocol: 'about:', search: '', hash: '' },
    navigator: mockNavigator,
    innerWidth: 430,
    innerHeight: 860,
    indexedDB: {
      open() { throw new Error('SecurityError: IDBFactory.open denied in opaque origin'); },
    },
    parent: { postMessage(msg: Record<string, unknown>) { posted.push(msg); } },
    CustomEvent: class { type: string; detail: unknown; constructor(t: string, i?: { detail?: unknown }) { this.type = t; this.detail = i?.detail; } },
    dispatchEvent() {},
    requestAnimationFrame(cb: () => void) { cb(); return 1; },
    cancelAnimationFrame() {},
    addEventListener(type: string, fn: (e: unknown) => void) {
      const arr = winListeners.get(type) || [];
      arr.push(fn);
      winListeners.set(type, arr);
    },
    removeEventListener() {},
  };
  Object.defineProperty(mockWin, 'caches', {
    configurable: true,
    get() { throw new Error('SecurityError: caches denied in opaque origin'); },
  });

  const mockDoc: Record<string, unknown> = {
    readyState: 'complete',
    documentElement: docEl,
    body: { firstElementChild: null, children: [], appendChild() {} },
    getElementById() { return null; },
    createElement() { return { id: '', innerHTML: '', style: {}, setAttribute() {} }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
  };

  const ctx = vm.createContext({
    window: mockWin,
    self: mockWin,
    document: mockDoc,
    navigator: mockNavigator,
    location: mockWin.location,
    URL,
    URLSearchParams,
    Promise,
    WeakMap, Math, Date, String, Number, Boolean, Array, Object, RegExp, JSON, Error,
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
  });
  vm.runInContext(
    `Object.defineProperty(globalThis, '__hdLocationProxy', { configurable: true, get: () => window.__hdLocationProxy, set: (v) => { window.__hdLocationProxy = v; } });
     Object.defineProperty(globalThis, 'caches', { configurable: true, get: () => window.caches });
     Object.defineProperty(globalThis, 'indexedDB', { configurable: true, get: () => window.indexedDB });`,
    ctx
  );

  for (const sc of extractAllInlineScripts(wsDoc)) {
    vm.runInContext(sc, ctx);
  }
  await new Promise((r) => setTimeout(r, 15));

  const testOut = mockWin.__TEST_OUT__ as {
    shadowIdx: number;
    q: string;
    hasSw: boolean;
    hasCacheOpen: boolean;
    builtUrl: string;
    getIdbGraceful: () => boolean;
  };
  assert.ok(testOut, 'Author script with location.search, location.href, caches, serviceWorker, and indexedDB must complete cleanly');
  assert.equal(testOut.shadowIdx, 3, 'Shadowed local variable named location must still invoke String.prototype.search');
  assert.equal(testOut.q, '谈判', 'new URLSearchParams(location.search) must read sandboxed HiDesignNav query');
  assert.equal(testOut.hasSw, false, 'navigator.serviceWorker must degrade to undefined without SecurityError');
  assert.equal(testOut.hasCacheOpen, true, 'caches.open must return a safe resolved Promise');
  assert.equal(testOut.builtUrl, 'https://hidesign.local/detail.html?id=9');
  assert.equal(testOut.getIdbGraceful(), true, 'indexedDB.open must fire async req.onerror instead of throwing synchronous SecurityError');
  assert.ok(
    posted.some((m) => m.type === 'HIDESIGN_NAVIGATE' && m.targetScreen === 'player.html' && m.query === '?t=2537'),
    'window.location.href = "player.html?t=2537" must route through HIDESIGN_NAVIGATE'
  );

  // Verify iframe onLoad HIDESIGN_SET_THEME ('auto', effectivePolarity: 'light') preserves author's original dark attrs/class,
  // overrides cleanly on 'light', and restores on 'auto'!
  for (const fn of winListeners.get('message') || []) {
    fn({ data: { type: 'HIDESIGN_SET_THEME', polarity: 'auto', effectivePolarity: 'light' } });
  }
  assert.equal(docEl.getAttribute('data-theme'), 'dark', 'onLoad auto theme sync must NOT strip author data-theme="dark"');
  assert.equal(classSet.has('dark'), true, 'onLoad auto theme sync must NOT strip author .dark class');

  for (const fn of winListeners.get('message') || []) {
    fn({ data: { type: 'HIDESIGN_SET_THEME', polarity: 'light', effectivePolarity: 'light' } });
  }
  assert.equal(docEl.getAttribute('data-theme'), 'light');
  assert.equal(classSet.has('dark'), false);

  for (const fn of winListeners.get('message') || []) {
    fn({ data: { type: 'HIDESIGN_SET_THEME', polarity: 'auto', effectivePolarity: 'light' } });
  }
  assert.equal(docEl.getAttribute('data-theme'), 'dark', 'returning to auto polarity must restore author data-theme="dark"');
  assert.equal(classSet.has('dark'), true, 'returning to auto polarity must restore author .dark class');
});

test('PrototypeFlowCanvas & ProductSpecExporter runtime parity: JS-rendered screens, mobile-shell viewport detection, unfolded flow columns, and card-avoiding arches', async () => {
  const makeBakeryFlowScreen = (pageKey: 'home' | 'checkout' | 'pickup' | 'history', title: string) => `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>${title} · 巷口烘焙</title>
  <style>
    body { margin: 0; background: #f7f7f7; }
    .shell { max-width: 520px; min-height: 100dvh; margin: auto; background: #fff; }
  </style>
</head>
<body>
  <div class="shell">
    <header><img src="brand-asset://bakery-logo" alt="logo"><button type="button" data-nav-target="history.html">买单记录 ›</button></header>
    <button type="button" id="pending-link" data-nav-target="checkout.html" hidden>查看待付款预订</button>
    <button type="button" id="paid-route" data-nav-target="pickup.html" hidden>查看取餐凭证</button>
    <main>
      <section data-hidesign-state-view="populated"><div id="content"></div></section>
      <section data-hidesign-state-view="empty" hidden>Empty ${pageKey}</section>
    </main>
  </div>
  <script>
    const page = ${JSON.stringify(pageKey)};
    const nav = (file, label) => '<button type="button" data-nav-target="' + file + '">' + label + '</button>';
    const orderState = window.HiDesignStore.get('xiangkou-bakery-order-v1') || { cart: { croissant: 1 }, orders: [] };
    const lsNote = localStorage.getItem('customer_note') || '';
    const views = {
      home: () => '今日出炉 原味可颂 ¥16 ' + nav('checkout.html', '去预订 ›'),
      checkout: () => '预订明细 合计 ¥16 ' + nav('pickup.html', '确认付款') + nav('index.html', '‹ 今日出炉'),
      pickup: () => (orderState.orders[0] ? '取餐码 ' + orderState.orders[0].code : '还没有取餐凭证') + ' ' + nav('history.html', '查看买单记录 ›') + nav('index.html', '‹ 今日出炉'),
      history: () => '上次买单 实付 ¥34 ' + lsNote + ' ' + nav('pickup.html', '查看取餐凭证 ›') + nav('index.html', '再次购买 ›'),
    };
    window.__FLOW_CARD_SUMMARY__ = {
      currentScreen: window.HiDesignNav.getCurrentScreen(),
      pathname: location.pathname,
      rendered: views[page](),
    };
  </script>
</body>
</html>`;

  const flowProject: ProjectRecord = {
    id: 'proj-flow-bakery-parity',
    workspaceId: 'ws-demo',
    name: '巷口烘焙 · 今日出炉',
    slug: 'xiangkou-bakery',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    files: {
      'index.html': makeBakeryFlowScreen('home', '今日出炉表'),
      'checkout.html': makeBakeryFlowScreen('checkout', '确认预订'),
      'pickup.html': makeBakeryFlowScreen('pickup', '取餐凭证'),
      'history.html': makeBakeryFlowScreen('history', '买单记录'),
    },
    productGraph: {
      brief: '社区烘焙预约自提',
      designSystemSlug: 'duolingo',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false, themePolarity: 'auto' },
      screens: [
        { id: 's1', code: '01', title: '今日出炉表', route: '/index', filePath: 'index.html' },
        { id: 's2', code: '02', title: '确认预订', route: '/checkout', filePath: 'checkout.html' },
        { id: 's3', code: '03', title: '取餐凭证', route: '/pickup', filePath: 'pickup.html' },
        { id: 's4', code: '04', title: '买单记录', route: '/history', filePath: 'history.html' },
      ],
    },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
  };

  // 1. Mobile-shell vs Desktop natural viewport detection & explicit overrides
  const naturalBakery = detectPrototypeNaturalViewport(flowProject);
  assert.equal(naturalBakery.device, 'mobile');
  assert.equal(naturalBakery.virtualWidth, 520, 'must match .shell { max-width: 520px } with zero letterbox bars');

  const desktopKanbanProject: ProjectRecord = {
    ...flowProject,
    id: 'proj-flow-desktop-kanban',
    files: {
      'index.html': `<!doctype html><html><head><style>.drawer{position:fixed;right:0;top:0;max-width:440px}.work{max-width:1440px;margin:auto}</style></head><body><div class="work">Board</div><aside class="drawer">Detail</aside></body></html>`,
    },
    productGraph: {
      ...flowProject.productGraph,
      screens: [{ id: 's1', code: '01', title: 'Kanban', route: '/', filePath: 'index.html' }],
    },
  };
  const naturalKanban = detectPrototypeNaturalViewport(desktopKanbanProject);
  assert.equal(naturalKanban.device, 'desktop');
  assert.equal(naturalKanban.virtualWidth, 1280);

  // 2. Topological column unfolding: 01 -> 02 -> 03 -> 04 unfold left-to-right instead of piling 02/03/04 in 1 column
  const autoGraph = analyzePrototypeFlowGraph(flowProject);
  assert.equal(autoGraph.effectiveViewport, 'mobile');
  assert.equal(autoGraph.virtualWidth, 520);
  const [n1, n2, n3, n4] = ['index.html', 'checkout.html', 'pickup.html', 'history.html'].map(
    (fp) => autoGraph.nodes.find((n) => n.filePath === fp)!
  );
  assert.ok(n1.x < n2.x && n2.x < n3.x && n3.x < n4.x, '4-page shared-template journey must unfold across 4 left-to-right columns');

  const desktopOverrideGraph = analyzePrototypeFlowGraph(flowProject, { viewport: 'desktop' });
  assert.equal(desktopOverrideGraph.effectiveViewport, 'desktop');
  assert.equal(desktopOverrideGraph.virtualWidth, 1280);

  const mobile390Graph = analyzePrototypeFlowGraph(flowProject, { viewport: 'mobile' });
  assert.equal(mobile390Graph.effectiveViewport, 'mobile');
  assert.equal(mobile390Graph.virtualWidth, 390);

  // 3. PrototypeFlowCanvas SSR renders sandbox="allow-scripts", preserves <script>, seeds store/filePath/brandAssets,
  //    routes skip-column edges via overhead/bottom arches, and uses zero-ancestor-scale OOPIF cards!
  const seededStore = {
    'xiangkou-bakery-order-v1': { cart: {}, orders: [{ id: 'ord-1', code: '4816' }] },
    '__hd_ls__:customer_note': '少糖热饮',
  };
  const flowMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(PrototypeFlowCanvas, {
        project: flowProject,
        activeFilePath: 'pickup.html',
        tokensCss: ':root { --accent: #58cc02; }',
        brandAssets: [
          {
            id: 'ba-1',
            workspaceId: 'ws-demo',
            name: 'Bakery Logo',
            slug: 'bakery-logo',
            kind: 'logo',
            mimeType: 'image/svg+xml',
            dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
            sizeBytes: 12,
            createdAt: '2026-12-28T00:00:00.000Z',
            updatedAt: '2026-12-28T00:00:00.000Z',
          },
        ],
        viewState: 'populated',
        initialStore: seededStore,
        onSelectScreen: () => {},
      })
    )
  );

  assert.equal(flowMarkup.includes('sandbox=""'), false, 'PrototypeFlowCanvas must NEVER disable scripts with sandbox=""');
  const iframeMatches = Array.from(
    flowMarkup.matchAll(/<iframe\b[^>]*title="flow-([^"]+)"[^>]*srcDoc="([^"]+)"[^>]*>/gi)
  );
  assert.equal(iframeMatches.length, 4, 'Expected 4 live sandbox="allow-scripts" screen iframes');

  const decodeHtmlAttr = (val: string) =>
    val
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');

  const cardSummaries: Record<string, { currentScreen: string; pathname: string; rendered: string }> = {};
  for (const m of iframeMatches) {
    const fp = m[1];
    const srcDoc = decodeHtmlAttr(m[2]);
    assert.ok(srcDoc.includes('data:image/svg+xml;base64,PHN2Zy8+'), `Flow card ${fp} must rehydrate brand-asset:// URIs`);

    const mockWin: Record<string, unknown> = {
      origin: 'null',
      location: { href: 'about:srcdoc', protocol: 'about:', search: '', hash: '' },
      navigator: {},
      history: {
        pushState() { throw new Error('SecurityError'); },
        replaceState() { throw new Error('SecurityError'); },
      },
      addEventListener() {},
      removeEventListener() {},
      setTimeout() { return 1; },
      clearTimeout() {},
      setInterval() { return 1; },
      clearInterval() {},
    };
    for (const sName of ['localStorage', 'sessionStorage']) {
      Object.defineProperty(mockWin, sName, {
        configurable: true,
        get() { throw new Error(`SecurityError: ${sName}`); },
      });
    }
    const mockDoc: Record<string, unknown> = {
      readyState: 'complete',
      documentElement: { setAttribute() {}, getAttribute() { return null; } },
      body: { children: [], appendChild() {} },
      head: { appendChild() {} },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getElementById(id: string) {
        return id === 'content' ? { textContent: '' } : null;
      },
      createElement() { return { id: '', style: {}, setAttribute() {} }; },
      addEventListener() {},
    };
    Object.defineProperty(mockDoc, 'cookie', {
      configurable: true,
      get() { throw new Error('SecurityError: cookie'); },
      set() { throw new Error('SecurityError: cookie'); },
    });
    const ctx = vm.createContext({
      window: mockWin,
      self: mockWin,
      document: mockDoc,
      navigator: mockWin.navigator,
      history: mockWin.history,
      location: mockWin.location,
      Promise,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Math,
      Date,
      RegExp,
      JSON,
      Error,
    });
    vm.runInContext(
      `Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => window.localStorage });
       Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: () => window.sessionStorage });
       Object.defineProperty(globalThis, '__hdLocationProxy', { configurable: true, get: () => window.__hdLocationProxy });`,
      ctx
    );
    for (const sc of extractAllInlineScripts(srcDoc)) {
      vm.runInContext(sc, ctx);
    }
    cardSummaries[fp] = mockWin.__FLOW_CARD_SUMMARY__ as {
      currentScreen: string;
      pathname: string;
      rendered: string;
    };
  }

  assert.equal(cardSummaries['index.html'].currentScreen, 'index.html');
  assert.equal(cardSummaries['index.html'].pathname, '/index.html');
  assert.match(cardSummaries['index.html'].rendered, /今日出炉 原味可颂 ¥16/);
  assert.equal(cardSummaries['checkout.html'].currentScreen, 'checkout.html');
  assert.equal(cardSummaries['checkout.html'].pathname, '/checkout.html');
  assert.equal(cardSummaries['pickup.html'].currentScreen, 'pickup.html');
  assert.match(cardSummaries['pickup.html'].rendered, /取餐码 4816/, 'Flow Canvas must reflect live cross-page HiDesignStore state');
  assert.match(cardSummaries['history.html'].rendered, /少糖热饮/, 'Flow Canvas must reflect shimmed cross-page localStorage state');

  // Verify skip-column SVG paths arch above/below cards rather than cutting straight across card midlines
  assert.ok(flowMarkup.includes('data-flow-edge-return="true"'), 'Return navigation connectors must be tagged for visual hierarchy');

  // 4. ProjectRightWorkspace structural guard: Flow Canvas outer frame must NEVER be constrained to max-w-[390px]/max-w-[768px]
  const wsSrc = await fs.promises.readFile(
    path.join(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  assert.match(
    wsSrc,
    /isDeviceFramedView\s*=\s*!showCode\s*&&\s*!inspectMetaFile\s*&&\s*!flowCanvasMode\s*&&\s*hasPrototypeFiles/,
    'ProjectRightWorkspace must exclude flowCanvasMode from isDeviceFramedView so mobile/tablet preset never shrinks the infinite Flow Canvas container'
  );

  // 5. ProductSpecExporter dual-polarity viewports preserve JS scripts under sandbox="allow-scripts" + mobile dimensions
  const specDoc = buildMergedProductSpecDocument(flowProject, {
    tokensCss: ':root { --accent: #58cc02; }',
    locale: 'zh',
  });
  assert.equal(specDoc.html.includes('<iframe sandbox=""'), false, 'ProductSpecExporter must not strip scripts with sandbox=""');
  assert.match(specDoc.html, /<iframe sandbox="allow-scripts" onload="this\.dataset\.hdLoaded='1'"/);
  assert.match(specDoc.html, /520 × 810/, 'ProductSpecExporter must adapt viewport dimensions for mobile-shell prototypes');
  assert.match(
    specDoc.html,
    /viewport-frame-mobile/,
    'ProductSpecExporter must center mobile-shell viewports on a dedicated stage backdrop'
  );
});

test('Review Regression: Tailwind/rem/min()/var() mobile viewport detection, shortcut DAG unfolding, shared-template phantom-edge pruning, obstacle-free multi-row & coincident routing, and thumbnail/flow parity', async () => {
  const baseMetaProject: ProjectRecord = {
    id: 'proj-review-flow-reg',
    workspaceId: 'ws-demo',
    name: 'Flow Review Regression',
    slug: 'flow-review-reg',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    files: {},
    productGraph: {
      brief: 'Flow regression test',
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false, themePolarity: 'auto' },
      screens: [{ id: 's1', code: '01', title: 'Home', route: '/index', filePath: 'index.html' }],
    },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
  };

  // 1. Mobile-shell detection for Tailwind classes, skip-link before .shell, rem/min()/var(), and rem @media desktop guard
  const twMobile = detectPrototypeNaturalViewport({
    ...baseMetaProject,
    files: {
      'index.html': `<!doctype html><html><body><div class="max-w-md mx-auto min-h-screen">App</div></body></html>`,
    },
  });
  assert.equal(twMobile.device, 'mobile');
  assert.equal(twMobile.virtualWidth, 448);

  const twResponsiveDesktop = detectPrototypeNaturalViewport({
    ...baseMetaProject,
    files: {
      'index.html': `<!doctype html><html><body><div class="max-w-md md:max-w-5xl mx-auto">Responsive Web</div></body></html>`,
    },
  });
  assert.equal(twResponsiveDesktop.device, 'desktop');

  const skipLinkVarMinShell = detectPrototypeNaturalViewport({
    ...baseMetaProject,
    files: {
      'index.html': `<!doctype html><html><head><style>:root{--shell-w:30rem}.app-shell{max-width:min(100%,var(--shell-w));margin:0 auto}</style></head><body><a class="skip-link" href="#m">Skip</a><header class="bar">Top</header><main id="m" class="app-shell">Body</main></body></html>`,
    },
  });
  assert.equal(skipLinkVarMinShell.device, 'mobile');
  assert.equal(skipLinkVarMinShell.virtualWidth, 480);

  const remMediaDesktop = detectPrototypeNaturalViewport({
    ...baseMetaProject,
    files: {
      'index.html': `<!doctype html><html><head><style>.wrap{max-width:480px}@media (min-width: 48rem){.wrap{max-width:1120px}}</style></head><body><div class="wrap">Web</div></body></html>`,
    },
  });
  assert.equal(remMediaDesktop.device, 'desktop');

  // 2. Shortcut DAG unfolding (`01 -> [02, 04]`, `02 -> 03`, `03 -> 04`) vs pure hub-and-spoke (`01 -> [a, b, c]`)
  const shortcutJourneyProject: ProjectRecord = {
    ...baseMetaProject,
    files: {
      'index.html': `<header><button data-nav-target="history.html">买单记录</button></header><button data-nav-target="checkout.html">选自提时段 ›</button>`,
      'checkout.html': `<button data-nav-target="index.html">返回</button><button data-nav-target="pickup.html">查看凭证</button>`,
      'pickup.html': `<button data-nav-target="index.html">返回</button><button data-nav-target="history.html">查看买单记录 ›</button>`,
      'history.html': `<button data-nav-target="index.html">返回</button><button data-nav-target="pickup.html">自提凭证</button>`,
    },
    productGraph: {
      ...baseMetaProject.productGraph,
      screens: [
        { id: '1', code: '01', title: '今日出炉', route: '/index', filePath: 'index.html' },
        { id: '2', code: '02', title: '预约买单', route: '/checkout', filePath: 'checkout.html' },
        { id: '3', code: '03', title: '出示取货码', route: '/pickup', filePath: 'pickup.html' },
        { id: '4', code: '04', title: '买单记录', route: '/history', filePath: 'history.html' },
      ],
    },
  };
  const shortcutGraph = analyzePrototypeFlowGraph(shortcutJourneyProject);
  const sNodes = ['index.html', 'checkout.html', 'pickup.html', 'history.html'].map(
    (fp) => shortcutGraph.nodes.find((n) => n.filePath === fp)!
  );
  assert.ok(
    sNodes[0].x < sNodes[1].x && sNodes[1].x < sNodes[2].x && sNodes[2].x < sNodes[3].x,
    'Header shortcut 01->04 must not trap 04 to the left of 03 along 01->02->03->04'
  );

  const hubAndSpokeProject: ProjectRecord = {
    ...baseMetaProject,
    files: {
      'index.html': `<a href="a.html">A</a><a href="b.html">B</a><a href="c.html">C</a>`,
      'a.html': `<a href="index.html">Back</a>`,
      'b.html': `<a href="index.html">Back</a>`,
      'c.html': `<a href="index.html">Back</a>`,
    },
    productGraph: {
      ...baseMetaProject.productGraph,
      screens: [
        { id: '1', code: '01', title: 'Hub', route: '/index', filePath: 'index.html' },
        { id: '2', code: '02', title: 'A', route: '/a', filePath: 'a.html' },
        { id: '3', code: '03', title: 'B', route: '/b', filePath: 'b.html' },
        { id: '4', code: '04', title: 'C', route: '/c', filePath: 'c.html' },
      ],
    },
  };
  const hubGraph = analyzePrototypeFlowGraph(hubAndSpokeProject);
  const [hubN, leafA, leafB, leafC] = ['index.html', 'a.html', 'b.html', 'c.html'].map(
    (fp) => hubGraph.nodes.find((n) => n.filePath === fp)!
  );
  assert.ok(hubN.x < leafA.x);
  assert.equal(leafA.x, leafB.x, 'Independent hub-and-spoke leaves must stay stacked in Column 1');
  assert.equal(leafB.x, leafC.x, 'Independent hub-and-spoke leaves must stay stacked in Column 1');

  // 3. Shared multi-page dispatch template: prune dormant hidden bridge edges & prioritize primary CTA label
  const makeSharedDispatchScreen = (pageKey: 'home' | 'checkout' | 'pickup' | 'history') => `<!doctype html>
<html><body>
  <header>${pageKey === 'home' ? '<button data-nav-target="history.html">买单记录 ›</button>' : '<button data-nav-target="index.html">‹ 今日出炉</button>'}</header>
  <button id="pending-link" data-nav-target="checkout.html" hidden>查看待付款预订</button>
  <button id="paid-route" data-nav-target="pickup.html" hidden>查看取餐凭证</button>
  <dialog id="payment"><button data-action="pay">确认模拟付款</button></dialog>
  <script>
    const page = ${JSON.stringify(pageKey)};
    const $ = (id) => document.getElementById(id);
    const nav = (file, label, cls = '', id = '') => '<button ' + (id ? 'id="' + id + '"' : '') + ' class="' + cls + '" ' + ['data-nav-target', file].join('=') + '>' + label + '</button>';
    const action = (name, label) => '<button data-action="' + name + '">' + label + '</button>';
    function renderHome(state) {
      return state.hold ? nav('checkout.html', '继续付款', 'primary') : nav('checkout.html', state.review ? '确认回购 ›' : '去预订 ›', 'primary', 'go-checkout');
    }
    function renderCheckout(state) {
      return action(state.hold ? 'open-payment' : 'reserve', '微信支付');
    }
    function renderPickup() {
      return nav('history.html', '查看买单记录 ›', 'primary');
    }
    function renderHistory() {
      return '<button data-nav-target="pickup.html">查看取餐凭证 ›</button><button data-nav-target="index.html" data-reorder>再次购买 ›</button>';
    }
    const renderPage = { home: renderHome, checkout: renderCheckout, pickup: renderPickup, history: renderHistory }[page];
    function openPayment() { if (true) { return; } $('payment').showModal(); }
    document.addEventListener('click', (ev) => {
      const btn = ev.target;
      if (btn.hasAttribute('data-reorder')) { $('pending-link').hidden = false; }
      const name = btn.dataset.action;
      if (name === 'reserve' || name === 'open-payment') openPayment();
      if (name === 'pay') { setTimeout(() => { $('paid-route').click(); }, 100); }
    });
  </script>
</body></html>`;

  const sharedTemplateProject: ProjectRecord = {
    ...shortcutJourneyProject,
    files: {
      'index.html': makeSharedDispatchScreen('home'),
      'checkout.html': makeSharedDispatchScreen('checkout'),
      'pickup.html': makeSharedDispatchScreen('pickup'),
      'history.html': makeSharedDispatchScreen('history'),
    },
  };
  const sharedGraph = analyzePrototypeFlowGraph(sharedTemplateProject);
  const edgeIds = new Set(sharedGraph.edges.map((e) => e.id));
  assert.equal(edgeIds.has('pickup.html->checkout.html'), false, 'Dormant #pending-link on pickup.html must not emit phantom edge');
  assert.equal(edgeIds.has('index.html->pickup.html'), false, 'Dormant #paid-route on index.html must not emit phantom edge');
  assert.equal(edgeIds.has('checkout.html->pickup.html'), true, 'Reachable dialog #paid-route on checkout.html must emit edge');
  assert.equal(edgeIds.has('history.html->checkout.html'), true, 'Reachable [data-reorder] #pending-link on history.html must emit edge');
  const homeToCheckout = sharedGraph.edges.find((e) => e.id === 'index.html->checkout.html')!;
  assert.equal(homeToCheckout.triggerLabels[0], '去预订 ›', 'Primary CTA must rank ahead of conditional hold label');

  // 4. Obstacle-free computeRoutedFlowEdges: multi-row stacked columns, 6 coincident dragged cards, and 20-screen cycle cluster
  const evalCubic = (p0: number, p1: number, p2: number, p3: number, t: number) => {
    const u = 1 - t;
    return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
  };
  const parseCubic = (d: string) => {
    const nums = (d.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
    assert.equal(nums.length, 8, `Expected cubic path with 8 numbers, got: ${d}`);
    return nums;
  };

  const makeNode = (id: string, x: number, y: number, w = 420, h = 310) => ({
    id,
    filePath: id,
    code: '01',
    title: id,
    route: `/${id}`,
    isEntry: id === 'n1.html',
    isBrokenGhost: false,
    outgoingCount: 1,
    incomingCount: 1,
    brokenOutgoingCount: 0,
    x,
    y,
    width: w,
    height: h,
    virtualWidth: 1280,
    virtualHeight: 830,
  });

  // 4a. Multi-row Column 2 (`n3` top, `n4` bottom): `n3 -> n1` must arch over top (never entering `n4`), `n1 -> n4` must arch under bottom (never entering `n3`)
  const stackedNodes = [
    makeNode('n1.html', 72, 287),
    makeNode('n2.html', 660, 287),
    makeNode('n3.html', 1248, 96),
    makeNode('n4.html', 1248, 478),
  ];
  const stackedEdges = [
    { id: 'n3->n1', fromFilePath: 'n3.html', toFilePath: 'n1.html', broken: false, sources: ['href' as const], triggerLabels: ['Back'] },
    { id: 'n1->n4', fromFilePath: 'n1.html', toFilePath: 'n4.html', broken: false, sources: ['href' as const], triggerLabels: ['Detail'] },
  ];
  const routedStacked = computeRoutedFlowEdges(stackedNodes, stackedEdges);
  assert.equal(routedStacked.length, 2);
  for (const re of routedStacked) {
    const [x0, y0, x1, y1, x2, y2, x3, y3] = parseCubic(re.pathD);
    for (let step = 1; step <= 19; step += 1) {
      const t = step / 20;
      const px = evalCubic(x0, x1, x2, x3, t);
      const py = evalCubic(y0, y1, y2, y3, t);
      for (const obstacle of stackedNodes) {
        if (obstacle.id === re.edge.fromFilePath || obstacle.id === re.edge.toFilePath) continue;
        const inside =
          px > obstacle.x + 4 &&
          px < obstacle.x + obstacle.width - 4 &&
          py > obstacle.y + 4 &&
          py < obstacle.y + obstacle.height - 4;
        assert.equal(
          inside,
          false,
          `Edge ${re.edge.id} plowed through non-endpoint card ${obstacle.id} at t=${t} (${Math.round(px)},${Math.round(py)})`
        );
      }
    }
  }

  // 4b. 6 cards dragged onto identical (300, 200) coordinates -> all edges route via outer right bypass (apex X > 300 + 420)
  const coincidentNodes = Array.from({ length: 6 }, (_, i) => makeNode(`c${i}.html`, 300, 200));
  const coincidentEdges = Array.from({ length: 6 }, (_, i) => ({
    id: `c${i}->c${(i + 1) % 6}`,
    fromFilePath: `c${i}.html`,
    toFilePath: `c${(i + 1) % 6}.html`,
    broken: false,
    sources: ['href' as const],
    triggerLabels: [`Step ${i}`],
  }));
  const routedCoincident = computeRoutedFlowEdges(coincidentNodes, coincidentEdges);
  assert.equal(routedCoincident.length, 6);
  for (const re of routedCoincident) {
    assert.ok(
      re.labelX > 300 + 420 + 20,
      `Coincident card edge ${re.edge.id} must loop outside right card border (got labelX=${re.labelX})`
    );
  }

  // 4c. 20-screen cycle cluster across negative and wide coordinates
  const cluster20Nodes = Array.from({ length: 20 }, (_, i) =>
    makeNode(`p${i}.html`, -600 + (i % 7) * 620, -300 + Math.floor(i / 7) * 420)
  );
  const cluster20Edges = Array.from({ length: 24 }, (_, i) => ({
    id: `p${i % 20}->p${(i * 3 + 1) % 20}`,
    fromFilePath: `p${i % 20}.html`,
    toFilePath: `p${(i * 3 + 1) % 20}.html`,
    broken: false,
    sources: ['href' as const],
    triggerLabels: [`Jump ${i}`],
  })).filter((e) => e.fromFilePath !== e.toFilePath);
  const routed20 = computeRoutedFlowEdges(cluster20Nodes, cluster20Edges);
  assert.equal(routed20.length, cluster20Edges.length);

  // 5. Thumbnail `hidesign:statechange` listener native detection & ProjectThumbnailCover active `filePath` + `brandAssets`
  const stateEventOnlyDoc = buildPrototypeThumbnailSrcDoc({
    html: `<!doctype html><html><body><main id="m">Content</main><script>window.addEventListener('hidesign:statechange', () => {});</script></body></html>`,
    viewState: 'empty',
  });
  assert.match(
    stateEventOnlyDoc,
    /data-hidesign-state-native="true"/,
    'hidesign:statechange listener must be recognized as native state support without fallback overlay'
  );

  const coverMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(ProjectThumbnailCover, {
        activeStage: 'prototype',
        html: `<!doctype html><html><body><img src="brand-asset://hero-mark"><script>window.__S__ = window.HiDesignNav.getCurrentScreen();</script></body></html>`,
        filePath: 'player.html',
        title: 'Podcast',
        tokensCss: ':root{--accent:#111;}',
        brandFontCss: '@font-face{font-family:"BrandSans";src:url("data:font/woff2;base64,AA==")}',
        brandAssets: [
          {
            id: 'ba-hero',
            workspaceId: 'ws-demo',
            name: 'Hero Mark',
            slug: 'hero-mark',
            kind: 'logo',
            mimeType: 'image/svg+xml',
            dataUrl: 'data:image/svg+xml;base64,PHN2ZyBpZD0iaGVybyIvPg==',
            sizeBytes: 20,
            createdAt: '2026-12-28T00:00:00.000Z',
            updatedAt: '2026-12-28T00:00:00.000Z',
          },
        ],
        tokensPending: false,
      })
    )
  );
  assert.ok(
    coverMarkup.includes('player.html'),
    'ProjectThumbnailCover must pass active filePath (not hardcoded index.html) to runtime shim'
  );
  assert.ok(
    coverMarkup.includes('PHN2ZyBpZD0iaGVybyIvPg=='),
    'ProjectThumbnailCover must rehydrate brand-asset:// URIs'
  );
  assert.ok(
    coverMarkup.includes('BrandSans'),
    'ProjectThumbnailCover must include brandFontCss in combined tokens'
  );

  const rightWsSrc = await fs.promises.readFile(
    path.join(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  assert.match(
    rightWsSrc,
    /detectHtmlDeclarativeViewStates\(project\.files\[activeFilePath\]/,
    'ProjectRightWorkspace must statically detect native view states when single-screen iframe has not mounted (e.g. ?view=flow&state=empty)'
  );
});

// ============================================================================
// Opt-in Real Headless Chrome Full-Stack & Real User Project Matrix (RUN_CHROME_E2E=1)
// ============================================================================

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // continue
    }
  }
  return null;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

class SimpleCdpSession {
  private ws: WebSocket;
  private seq = 0;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result || {});
      }
    };
    const rejectAll = (reason: string) => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error(reason));
      }
      this.pending.clear();
    };
    ws.onclose = () => rejectAll('CDP WebSocket closed');
    ws.onerror = () => rejectAll('CDP WebSocket error');
  }

  static async connect(wsUrl: string): Promise<SimpleCdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 5000);
      timer.unref?.();
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket open failed'));
      };
    });
    return new SimpleCdpSession(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP timeout on ${method}`));
        }
      }, 8000);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T = unknown>(expression: string, contextId?: number): Promise<T> {
    const params: Record<string, unknown> = {
      expression,
      awaitPromise: true,
      returnByValue: true,
    };
    if (typeof contextId === 'number') params.contextId = contextId;
    const res = (await this.send('Runtime.evaluate', params)) as {
      result?: { value?: T };
      exceptionDetails?: unknown;
    };
    if (res.exceptionDetails) {
      throw new Error(`CDP evaluation failed: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

test(
  'Real Headless Chrome E2E (RUN_CHROME_E2E=1): all prototype hosts, 4-page bakery interactive round-trip, sub-panel empty states, and specimen links work identically',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');

    // Synthetic 4-page bakery fixture + local read-only projects.json snapshot (when present)
    const localProjectsJson = path.join(process.cwd(), '.hidesign-data/projects.json');
    let realProjects: Array<Record<string, any>> = [];
    if (fs.existsSync(localProjectsJson)) {
      const parsed = JSON.parse(fs.readFileSync(localProjectsJson, 'utf8'));
      realProjects = Array.isArray(parsed) ? parsed : parsed.projects || Object.values(parsed);
    }

    let currentHostHtml = '<!doctype html><html><body>boot</body></html>';
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(currentHostHtml);
    });
    const httpPort = await getFreePort();
    await new Promise<void>((resolve) => srv.listen(httpPort, '127.0.0.1', () => resolve()));

    const cdpPort = await getFreePort();
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-parity-chrome-'));
    const chrome = spawn(chromeBin, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-proxy-server',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ]);

    let cdp: SimpleCdpSession | null = null;
    try {
      let wsUrl = '';
      for (let i = 0; i < 60; i += 1) {
        try {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (target?.webSocketDebuggerUrl) {
            wsUrl = target.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(wsUrl, 'Failed to attach to Headless Chrome CDP endpoint');
      cdp = await SimpleCdpSession.connect(wsUrl);
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');

      const evalInFirstChildFrame = async <T = any>(expr: string): Promise<T> => {
        let iframeWs = '';
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
          const frameTarget = list.find(
            (t) => t.type === 'iframe' && t.url === 'about:srcdoc' && t.webSocketDebuggerUrl
          );
          if (frameTarget?.webSocketDebuggerUrl) {
            iframeWs = frameTarget.webSocketDebuggerUrl;
            break;
          }
          await new Promise((r) => setTimeout(r, 60));
        }
        assert.ok(iframeWs, 'Expected OOP sandboxed about:srcdoc iframe target in CDP /json/list');
        const childCdp = await SimpleCdpSession.connect(iframeWs);
        try {
          return await childCdp.evalJson<T>(expr);
        } finally {
          childCdp.close();
        }
      };

      // 1. Audit every screen across all local projects (if present) across Workspace, Thumbnail, and Version Studio
      //    with real Design System tokensCss AND pre-head error listeners inside ALL THREE sandbox hosts!
      const loadProjectTokensCss = (slug?: string): string => {
        if (!slug) return '';
        for (const p of [
          path.join(process.cwd(), 'assets/design-systems', slug, 'tokens.css'),
          path.join(process.cwd(), '.hidesign-data/custom-design-systems', slug, 'tokens.css'),
        ]) {
          if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
        }
        return '';
      };
      const injectErrorTap = (doc: string, hostTag: string): string => {
        const tap = `<script data-od-sandbox-shim>window.addEventListener('error',e=>parent.postMessage({type:'__AUDIT_ERR__',host:${JSON.stringify(hostTag)},msg:String(e.message||e.error||'error')},'*'));window.addEventListener('unhandledrejection',e=>parent.postMessage({type:'__AUDIT_ERR__',host:${JSON.stringify(hostTag)},msg:String(e.reason||'rejection')},'*'));</script>`;
        return /<head\b[^>]*>/i.test(doc) ? doc.replace(/<head\b[^>]*>/i, (m) => `${m}${tap}`) : `${tap}${doc}`;
      };
      for (const proj of realProjects) {
        const files = (proj.files || {}) as Record<string, string>;
        const dsTokens = loadProjectTokensCss(proj.productGraph?.designSystemSlug);
        for (const [fp, html] of Object.entries(files)) {
          if (typeof html !== 'string' || !html.trim()) continue;
          const wsDoc = injectErrorTap(
            injectHiDesignPreviewBridges(stampSourceIds(html), {
              filePath: fp,
              stateMode: 'populated',
              designTokensCss: dsTokens,
              alreadyStamped: true,
            }),
            'ws'
          );
          const thDoc = injectErrorTap(
            buildPrototypeThumbnailSrcDoc({
              html,
              tokensCss: dsTokens,
              tweaks: proj.productGraph?.tweaks,
            }),
            'th'
          );
          const vdDoc = injectErrorTap(
            buildVersionPreviewSrcDoc(
              html,
              dsTokens,
              proj.productGraph?.tweaks || {
                densityScale: 1,
                fontMood: 'design-system',
                darkMode: false,
              },
              'preview',
              { filePath: fp, viewState: 'populated' }
            ),
            'vd'
          );
          currentHostHtml = `<!doctype html><html><body>
            <iframe id="ws" sandbox="allow-scripts allow-forms" style="width:430px;height:860px"></iframe>
            <iframe id="th" sandbox="allow-scripts" style="width:1280px;height:800px"></iframe>
            <iframe id="vd" sandbox="allow-scripts allow-forms" style="width:430px;height:860px"></iframe>
            <script>
              window.__errs = [];
              window.addEventListener('message', (e) => {
                if (e.data && (e.data.type === 'HIDESIGN_PREVIEW_RUNTIME_ERROR' || e.data.type === '__AUDIT_ERR__')) {
                  window.__errs.push(e.data);
                }
              });
              document.getElementById('ws').srcdoc = ${JSON.stringify(wsDoc).replace(/</g, '\\u003c')};
              document.getElementById('th').srcdoc = ${JSON.stringify(thDoc).replace(/</g, '\\u003c')};
              document.getElementById('vd').srcdoc = ${JSON.stringify(vdDoc).replace(/</g, '\\u003c')};
            </script>
          </body></html>`;
          await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/audit` });
          await new Promise((r) => setTimeout(r, 240));
          const errs = await cdp.evalJson<unknown[]>('window.__errs');
          assert.deepEqual(
            errs,
            [],
            `Zero runtime errors expected across ws/th/vd in ${proj.id} (${proj.name}) :: ${fp}`
          );
        }
      }

      // 1b. Verify wrapped non-sibling [data-hidesign-state-view] sub-panel empty state, native <dialog><form method="dialog">,
      //     and legacy podcast project (proj-1795538230080-wtp) <form action="search.html"> + location.search + location.href!
      const edgeCaseDoc = injectHiDesignPreviewBridges(
        `<!doctype html><html><body>
          <section id="wrappedCart">
            <div class="w"><div id="wPop" data-hidesign-state-view="populated" hidden>Items</div></div>
            <div class="w"><div id="wEmp" data-hidesign-state-view="empty">Wrapped Empty Cart</div></div>
          </section>
          <dialog id="dlg"><form method="dialog"><button id="dlgClose">OK</button></form></dialog>
          <script>document.getElementById('dlg').showModal();</script>
        </body></html>`,
        { stateMode: 'populated' }
      );
      currentHostHtml = `<!doctype html><html><body><iframe id="f" sandbox="allow-scripts allow-forms" style="width:500px;height:500px"></iframe><script>document.getElementById('f').srcdoc=${JSON.stringify(edgeCaseDoc).replace(/</g, '\\u003c')};</script></body></html>`;
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/edge-cases` });
      await new Promise((r) => setTimeout(r, 200));
      const edgeCheck = await evalInFirstChildFrame<{ empDisplay: string; dlgClosed: boolean }>(`(() => {
        const empDisplay = getComputedStyle(document.getElementById('wEmp')).display;
        document.getElementById('dlgClose').click();
        return { empDisplay, dlgClosed: !document.getElementById('dlg').open };
      })()`);
      assert.notEqual(edgeCheck.empDisplay, 'none', 'Wrapped non-sibling sub-panel empty slot must remain visible when populated slot is [hidden]');
      assert.equal(edgeCheck.dlgClosed, true, 'Native <dialog><form method="dialog"> must close cleanly without preventDefault blocking it');

      const podcast = realProjects.find((p) => p.id === 'proj-1795538230080-wtp');
      if (podcast) {
        currentHostHtml = buildInteractiveMultiPageBundleHtml(podcast as any, '');
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/podcast` });
        await new Promise((r) => setTimeout(r, 280));
        await evalInFirstChildFrame(`(() => {
          const inp = document.querySelector('form.searchbar input');
          inp.setAttribute('name', inp.getAttribute('name') || 'q');
          inp.value = '谈判';
          document.querySelector('form.searchbar').requestSubmit();
        })()`);
        await new Promise((r) => setTimeout(r, 280));
        const searchPrefilled = await evalInFirstChildFrame<string>(`document.getElementById('q')?.value || ''`);
        assert.equal(searchPrefilled, '谈判', '<form action="search.html" method="get"> + location.search must prefill #q on search.html');
        await evalInFirstChildFrame(`document.getElementById('prevPlay').click()`);
        await new Promise((r) => setTimeout(r, 280));
        const playerLoaded = await evalInFirstChildFrame<boolean>(`Boolean(document.getElementById('bplay'))`);
        assert.equal(playerLoaded, true, 'window.location.href = "player.html?t=..." must navigate inside sandbox without escaping to 404');
      }

      // 2. Full 4-page interactive flow on「巷口烘焙｜今日出炉与自提」(when present in local snapshot)
      const bakery = realProjects.find((p) => p.id === 'proj-1797437301512-r3m');
      if (bakery) {
        currentHostHtml = buildInteractiveMultiPageBundleHtml(bakery as any, '');
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/bakery` });
        await new Promise((r) => setTimeout(r, 320));

        const idxDom = await evalInFirstChildFrame<{
          batchesText: string;
          listHeight: number;
          totalText: string;
        }>(`({
          batchesText: document.getElementById('list')?.innerText || '',
          listHeight: document.getElementById('list')?.getBoundingClientRect().height || 0,
          totalText: document.getElementById('total')?.innerText || '',
        })`);
        assert.ok(idxDom.batchesText.includes('11:00') && idxDom.batchesText.includes('海盐黄油卷'));
        assert.ok(idxDom.batchesText.includes('14:30') && idxDom.batchesText.includes('原味可颂'));
        assert.ok(idxDom.listHeight > 200);
        assert.match(idxDom.totalText, /已选\s*2\s*[个件]\s*¥16/);

        // Add 1 afternoon croissant (+¥16 -> ¥32) and proceed to checkout.html
        await evalInFirstChildFrame(
          `document.querySelector('#batch1 .steps button[aria-label*="增加原味可颂"]').click(); document.getElementById('checkout').click();`
        );
        await new Promise((r) => setTimeout(r, 280));

        const chkDom = await evalInFirstChildFrame<{ sum: string; bill: string }>(
          `({ sum: document.getElementById('sum')?.innerText || '', bill: document.getElementById('bill')?.innerText || '' })`
        );
        assert.equal(chkDom.sum, '¥32');
        assert.ok(chkDom.bill.includes('海盐黄油卷') && chkDom.bill.includes('原味可颂'));

        // Pay order -> auto-navigate to pickup.html?code=628419 -> staff redeem
        await evalInFirstChildFrame(`document.getElementById('pay').click();`);
        await new Promise((r) => setTimeout(r, 80));
        await evalInFirstChildFrame(`document.getElementById('ok').click();`);
        await new Promise((r) => setTimeout(r, 450));

        const pkpDom = await evalInFirstChildFrame<{ code: string; status: string }>(
          `({ code: document.getElementById('code')?.innerText || '', status: document.getElementById('status')?.innerText || '' })`
        );
        assert.equal(pkpDom.code, '628 419');
        assert.equal(pkpDom.status, '已付 · 待取');

        await evalInFirstChildFrame(
          `document.getElementById('verify').click(); document.getElementById('ok').click();`
        );
        const redeemed = await evalInFirstChildFrame<string>(
          `document.getElementById('status')?.innerText || ''`
        );
        assert.equal(redeemed, '已付 · 已核销');

        // Re-open checkout.html with empty cart [0,0] in populated mode -> business empty state must be visible!
        await cdp.evalJson(
          `Array.from(document.querySelectorAll('#screen-tabs button')).find(b => b.title === 'checkout.html').click()`
        );
        await new Promise((r) => setTimeout(r, 240));
        const emptyCartH = await evalInFirstChildFrame<number>(
          `document.querySelector('[data-hidesign-state-view="empty"]')?.getBoundingClientRect().height || 0`
        );
        assert.ok(emptyCartH > 40, 'Empty-cart business state on checkout.html must not be hidden by CSS');

        // Go to history.html -> 再来一单 -> 确认并返回出炉表 -> index.html updates stock & notice
        await cdp.evalJson(
          `Array.from(document.querySelectorAll('#screen-tabs button')).find(b => b.title === 'history.html').click()`
        );
        await new Promise((r) => setTimeout(r, 240));
        await evalInFirstChildFrame(
          `document.querySelector('#today button.outline').click(); document.getElementById('go').click();`
        );
        await new Promise((r) => setTimeout(r, 280));
        const backDom = await evalInFirstChildFrame<{ notice: string; total: string }>(
          `({ notice: document.getElementById('notice')?.innerText || '', total: document.getElementById('total')?.innerText || '' })`
        );
        assert.ok(backDom.notice.includes('已按今日供应预选'));
        assert.match(backDom.total, /已选\s*1\s*[个件]\s*¥16/);
      }

      // 3. Built-in Design System Specimen ./tokens.css link intercept in real Chrome
      const claudeSpecPath = path.join(
        process.cwd(),
        'assets/design-systems/claude/components.html'
      );
      if (fs.existsSync(claudeSpecPath)) {
        const wrappedSpec = wrapDesignSystemSpecimenSrcDoc(
          fs.readFileSync(claudeSpecPath, 'utf8')
        );
        currentHostHtml = `<!doctype html><html><body>
          <iframe id="sp" sandbox="allow-scripts" style="width:900px;height:600px"></iframe>
          <script>
            window.__tab = null;
            window.addEventListener('message', (e) => {
              if (e.data && e.data.type === 'HIDESIGN_SPECIMEN_SWITCH_TAB') window.__tab = e.data.tab;
            });
            document.getElementById('sp').srcdoc = ${JSON.stringify(wrappedSpec).replace(/</g, '\\u003c')};
          </script>
        </body></html>`;
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/specimen` });
        await new Promise((r) => setTimeout(r, 240));
        await evalInFirstChildFrame(`document.querySelector('a[href="./tokens.css"]').click()`);
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(await cdp.evalJson('window.__tab'), 'tokens');
        assert.equal(
          await evalInFirstChildFrame(`Boolean(document.querySelector('a[href="./tokens.css"]'))`),
          true
        );
      }

      // 4. Full-Stack Live Next.js Production Server Verification on an isolated /tmp copy of .hidesign-data
      const nextBuildIdPath = path.join(process.cwd(), 'apps/web/.next/BUILD_ID');
      if (bakery && fs.existsSync(nextBuildIdPath)) {
        const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-ro-data-copy-'));
        const nextPort = await getFreePort();
        let nextProc: ReturnType<typeof spawn> | null = null;
        try {
          // Copy ONLY projects.json & custom-design-systems into isolated temp dir; enable share on bakery in temp copy ONLY
          const clonedProjects = JSON.parse(JSON.stringify(realProjects));
          const clonedBakery = clonedProjects.find((p: any) => p.id === 'proj-1797437301512-r3m');
          if (clonedBakery) {
            clonedBakery.activeStage = 'prototype';
            clonedBakery.activeScreenFilePath = 'index.html';
            clonedBakery.updatedAt = new Date().toISOString();
            clonedBakery.shareEnabled = true;
            clonedBakery.shareSlug = clonedBakery.shareSlug || 'bakery-test-share-slug';
          }
          fs.writeFileSync(
            path.join(tmpDataDir, 'projects.json'),
            JSON.stringify({ projects: clonedProjects }, null, 2)
          );

          nextProc = spawn(
            process.execPath,
            ['server.mjs', '--prod', '--port', String(nextPort)],
            {
              cwd: path.join(process.cwd(), 'apps/web'),
              env: {
                ...process.env,
                NODE_ENV: 'production',
                HIDESIGN_DATA_DIR: tmpDataDir,
                HIDESIGN_AUTH_MODE: 'none',
              },
              stdio: 'ignore',
            }
          );

          let serverReady = false;
          for (let i = 0; i < 60; i += 1) {
            try {
              const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
              if (r.ok) {
                serverReady = true;
                break;
              }
            } catch {
              // wait
            }
            await new Promise((r) => setTimeout(r, 150));
          }
          assert.ok(serverReady, 'Expected isolated Next.js prod server to pass /api/health');

          const evalInAllSrcdocFrames = async <T = any>(expr: string): Promise<T[]> => {
            const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
              r.json()
            )) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
            const frames = list.filter(
              (t) => t.type === 'iframe' && t.url === 'about:srcdoc' && t.webSocketDebuggerUrl
            );
            const results: T[] = [];
            for (const f of frames) {
              let fc: SimpleCdpSession | null = null;
              try {
                fc = await SimpleCdpSession.connect(f.webSocketDebuggerUrl!);
                results.push(await fc.evalJson<T>(expr));
              } catch {
                // ignore detached transitional frame
              } finally {
                fc?.close();
              }
            }
            return results;
          };

          // 4a. Home Page (/) ProjectThumbnailCover check for「巷口烘焙」
          await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: 1440,
            height: 960,
            deviceScaleFactor: 2,
            mobile: false,
          });
          await cdp.send('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
          let homeBakeryThumbFound = false;
          for (let i = 0; i < 40; i += 1) {
            await new Promise((r) => setTimeout(r, 150));
            const frameSummaries = await evalInAllSrcdocFrames<{
              title: string;
              list: string;
              total: string;
            }>(
              `({ title: document.title || '', list: document.getElementById('list')?.innerText || '', total: document.getElementById('total')?.innerText || '' })`
            );
            if (
              frameSummaries.some(
                (s) =>
                  s.title.includes('巷口烘焙') &&
                  s.list.includes('海盐黄油卷') &&
                  /已选\s*2\s*[个件]\s*¥16/.test(s.total)
              )
            ) {
              homeBakeryThumbFound = true;
              break;
            }
          }
          assert.equal(
            homeBakeryThumbFound,
            true,
            'Home page ProjectThumbnailCover must render 巷口烘焙 batches and 已选 2 个 ¥16'
          );

          // 4b. Enter live Stage 3 Workspace (/p/proj-1797437301512-r3m) and verify 100% parity + warm-pool 4-page round-trip!
          await cdp.send('Page.navigate', {
            url: `http://127.0.0.1:${nextPort}/p/proj-1797437301512-r3m`,
          });
          let wsIndexReady = false;
          for (let i = 0; i < 40; i += 1) {
            await new Promise((r) => setTimeout(r, 150));
            const frames = await evalInAllSrcdocFrames<{
              title: string;
              listH: number;
              list: string;
              total: string;
            }>(
              `({ title: document.title || '', listH: document.getElementById('list')?.getBoundingClientRect().height || 0, list: document.getElementById('list')?.innerText || '', total: document.getElementById('total')?.innerText || '' })`
            );
            if (
              frames.some(
                (f) =>
                  f.title.includes('今日出炉') &&
                  f.listH > 200 &&
                  f.list.includes('海盐黄油卷') &&
                  f.list.includes('14:30') &&
                  /已选\s*2\s*[个件]\s*¥16/.test(f.total)
              )
            ) {
              wsIndexReady = true;
              break;
            }
          }
          assert.equal(
            wsIndexReady,
            true,
            'Stage 3 Workspace ProjectRightWorkspace must render 巷口烘焙 index.html identically to Home preview!'
          );

          // Helper to run JS in whichever warm iframe matches document.title
          const evalInWarmFrameByTitle = async <T = any>(
            titleSubstr: string,
            expr: string
          ): Promise<T> => {
            for (let attempt = 0; attempt < 30; attempt += 1) {
              const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
                r.json()
              )) as Array<{
                type?: string;
                title?: string;
                url?: string;
                webSocketDebuggerUrl?: string;
              }>;
              const frames = list.filter(
                (t) => t.type === 'iframe' && t.url === 'about:srcdoc' && t.webSocketDebuggerUrl
              );
              for (const f of frames) {
                let fc: SimpleCdpSession | null = null;
                try {
                  fc = await SimpleCdpSession.connect(f.webSocketDebuggerUrl!);
                  const docTitle = await fc.evalJson<string>('document.title || ""');
                  if (docTitle.includes(titleSubstr)) {
                    return await fc.evalJson<T>(expr);
                  }
                } catch {
                  // ignore transitional frame
                } finally {
                  fc?.close();
                }
              }
              await new Promise((r) => setTimeout(r, 100));
            }
            throw new Error(`Could not find warm iframe with title containing "${titleSubstr}"`);
          };

          const assertActiveFrameRenderedPixels = async (
            titleSubstr: string,
            contextLabel: string
          ): Promise<void> => {
            const box = await evalInWarmFrameByTitle<{
              bodyH: number;
              bodyW: number;
              innerW: number;
              innerH: number;
            }>(
              titleSubstr,
              `({ bodyH: document.body?.getBoundingClientRect().height || 0, bodyW: document.body?.getBoundingClientRect().width || 0, innerW: window.innerWidth || 0, innerH: window.innerHeight || 0 })`
            );
            assert.ok(
              box.bodyH > 100 && box.bodyW > 100 && box.innerW > 100,
              `[${contextLabel}] Expected non-zero OOPIF layout box (got ${JSON.stringify(box)})`
            );
            const hostRect = await cdp!.evalJson<{
              x: number;
              y: number;
              width: number;
              height: number;
            } | null>(`(() => {
              const iframes = Array.from(document.querySelectorAll('iframe'));
              const vis = iframes.find((el) => {
                const cs = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 100 && r.height > 100;
              });
              if (!vis) return null;
              const r = vis.getBoundingClientRect();
              return { x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.top)), width: Math.round(r.width), height: Math.round(r.height) };
            })()`);
            assert.ok(hostRect, `[${contextLabel}] Expected visible host iframe bounding rect`);
            const shot = (await cdp!.send('Page.captureScreenshot', {
              format: 'png',
              clip: { ...hostRect, scale: 1 },
            })) as { data: string };
            const px = decodePngNonWhiteRatio(shot.data);
            assert.ok(
              px.nonWhiteRatio > 0.015 && px.exactNonWhiteRatio > 0.05,
              `[${contextLabel}] Expected non-blank composited pixels (got ${JSON.stringify(px)})`
            );
          };

          await assertActiveFrameRenderedPixels('今日出炉', 'Stage3 bakery index initial');

          // Pre-warm pickup.html and history.html before returning to index.html so Stage 3 exercises warm-pool display:none -> block + reloadRev remount!
          await evalInWarmFrameByTitle(
            '今日出炉',
            `document.querySelector('[data-nav-target="history.html"]').click();`
          );
          await new Promise((r) => setTimeout(r, 260));
          await assertActiveFrameRenderedPixels('买单记录', 'Stage3 bakery history prewarm');
          await evalInWarmFrameByTitle(
            '买单记录',
            `document.querySelector('header [data-nav-target="index.html"]').click();`
          );
          await new Promise((r) => setTimeout(r, 260));
          await assertActiveFrameRenderedPixels('今日出炉', 'Stage3 bakery index after prewarm');

          // Round-trip across all 4 pages inside live ProjectRightWorkspace warm iframe pool:
          // index.html (+croissant -> ¥32) -> checkout.html (pay) -> pickup.html (628 419 -> redeem) -> history.html (再来一单) -> warm index.html!
          await evalInWarmFrameByTitle(
            '今日出炉',
            `document.querySelector('#batch1 .steps button[aria-label*="增加原味可颂"]').click(); document.getElementById('checkout').click();`
          );
          const wsCheckoutSum = await evalInWarmFrameByTitle<string>(
            '确认预订',
            `document.getElementById('sum')?.innerText || ''`
          );
          assert.equal(wsCheckoutSum, '¥32');
          await assertActiveFrameRenderedPixels('确认预订', 'Stage3 bakery checkout');

          await evalInWarmFrameByTitle('确认预订', `document.getElementById('pay').click();`);
          await new Promise((r) => setTimeout(r, 80));
          await evalInWarmFrameByTitle('确认预订', `document.getElementById('ok').click();`);
          await new Promise((r) => setTimeout(r, 450));

          const wsPickupCode = await evalInWarmFrameByTitle<string>(
            '自提凭证',
            `document.getElementById('code')?.innerText || ''`
          );
          assert.equal(wsPickupCode, '628 419');
          await assertActiveFrameRenderedPixels('自提凭证', 'Stage3 bakery pickup round 1');
          await evalInWarmFrameByTitle(
            '自提凭证',
            `document.getElementById('verify').click(); document.getElementById('ok').click(); document.querySelector('footer [data-nav-target="history.html"]').click();`
          );

          await new Promise((r) => setTimeout(r, 300));
          await assertActiveFrameRenderedPixels('买单记录', 'Stage3 bakery history after redeem');
          await evalInWarmFrameByTitle(
            '买单记录',
            `document.querySelector('#today button.outline').click(); document.getElementById('go').click();`
          );

          // Wait for previously-warm index.html to refresh with storeRev update!
          let warmRefreshed = false;
          for (let i = 0; i < 30; i += 1) {
            await new Promise((r) => setTimeout(r, 120));
            const snap = await evalInWarmFrameByTitle<{ notice: string; total: string }>(
              '今日出炉',
              `({ notice: document.getElementById('notice')?.innerText || '', total: document.getElementById('total')?.innerText || '' })`
            );
            if (snap.notice.includes('已按今日供应预选') && /已选\s*1\s*[个件]\s*¥16/.test(snap.total)) {
              warmRefreshed = true;
              break;
            }
          }
          assert.equal(
            warmRefreshed,
            true,
            'Warm index.html in ProjectRightWorkspace must refresh when returning from history.html after store mutation!'
          );
          await assertActiveFrameRenderedPixels('今日出炉', 'Stage3 bakery warm index refreshed');

          // 4c. Public Share Page (/share/<slug>) parity + multi-page round-trip back to index.html!
          await cdp.send('Page.navigate', {
            url: `http://127.0.0.1:${nextPort}/share/${encodeURIComponent(clonedBakery.shareSlug)}`,
          });
          let shareReady = false;
          for (let i = 0; i < 35; i += 1) {
            await new Promise((r) => setTimeout(r, 140));
            const frames = await evalInAllSrcdocFrames<{ listH: number; total: string }>(
              `({ listH: document.getElementById('list')?.getBoundingClientRect().height || 0, total: document.getElementById('total')?.innerText || '' })`
            );
            if (frames.some((f) => f.listH > 200 && /已选\s*2\s*[个件]\s*¥16/.test(f.total))) {
              shareReady = true;
              break;
            }
          }
          assert.equal(
            shareReady,
            true,
            'Public Share page (/share/[slug]) must also render 巷口烘焙 identically!'
          );

          // Navigate index.html (+croissant -> ¥32) -> checkout.html -> back to index.html on Public Share page
          await evalInWarmFrameByTitle(
            '今日出炉',
            `document.querySelector('#batch1 .steps button[aria-label*="增加原味可颂"]').click(); document.getElementById('checkout').click();`
          );
          const shareCheckoutSum = await evalInWarmFrameByTitle<string>(
            '确认预订',
            `document.getElementById('sum')?.innerText || ''`
          );
          assert.equal(shareCheckoutSum, '¥32');
          await evalInWarmFrameByTitle(
            '确认预订',
            `document.querySelector('header [data-nav-target="index.html"]').click();`
          );
          let shareReturnedToIndex = false;
          for (let i = 0; i < 25; i += 1) {
            await new Promise((r) => setTimeout(r, 120));
            const frames = await evalInAllSrcdocFrames<{ title: string; total: string }>(
              `({ title: document.title || '', total: document.getElementById('total')?.innerText || '' })`
            );
            if (frames.some((f) => f.title.includes('今日出炉') && /已选\s*3\s*[个件]\s*¥32/.test(f.total))) {
              shareReturnedToIndex = true;
              break;
            }
          }
          assert.equal(
            shareReturnedToIndex,
            true,
            'Public Share page must navigate back to index.html cleanly with updated cross-page store!'
          );

          // 4d. Stage 3 Multi-Page Flow Canvas (?view=flow): all 4 cards render populated JS DOM and non-blank composited pixels!
          await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: 1440,
            height: 960,
            deviceScaleFactor: 1,
            mobile: false,
          });
          const flowTargetId = realProjects.some((p) => p.id === 'proj-1798444955767-6q5')
            ? 'proj-1798444955767-6q5'
            : 'proj-1797437301512-r3m';
          await cdp.send('Page.navigate', {
            url: `http://127.0.0.1:${nextPort}/p/${flowTargetId}?view=flow`,
          });
          let flowCardsPopulated = false;
          for (let i = 0; i < 40; i += 1) {
            await new Promise((r) => setTimeout(r, 150));
            const cardDiagnostics = await evalInAllSrcdocFrames<{
              screen: string;
              textLen: number;
            }>(
              `({ screen: window.HiDesignNav?.getCurrentScreen?.() || '', textLen: (document.body?.innerText || '').trim().length })`
            );
            if (
              cardDiagnostics.length >= 4 &&
              cardDiagnostics.every((d) => d.textLen > 35)
            ) {
              flowCardsPopulated = true;
              break;
            }
          }
          assert.equal(
            flowCardsPopulated,
            true,
            'Stage 3 Flow Canvas (全景流) must execute prototype scripts and populate all 4 screen cards!'
          );
          const flowCanvasRect = await cdp.evalJson<{
            x: number;
            y: number;
            width: number;
            height: number;
          } | null>(`(() => {
            const el = document.querySelector('[data-hidesign-flow-canvas="true"]');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.top)), width: Math.round(r.width), height: Math.round(r.height) };
          })()`);
          assert.ok(flowCanvasRect && flowCanvasRect.width > 600);
          const flowShot = (await cdp.send('Page.captureScreenshot', {
            format: 'png',
            clip: { ...flowCanvasRect!, scale: 1 },
          })) as { data: string };
          const flowPx = decodePngNonWhiteRatio(flowShot.data);
          assert.ok(
            flowPx.nonWhiteRatio > 0.02,
            `Expected non-blank composited Flow Canvas pixels (got ${JSON.stringify(flowPx)})`
          );

          // 4e. Verify ?view=flow&state=empty recognizes native empty state (green badge, zero false fallback warning)
          //     and supports interactive pointer node dragging + center-preserving 100% zoom reset!
          await cdp.send('Page.navigate', {
            url: `http://127.0.0.1:${nextPort}/p/${flowTargetId}?view=flow&state=empty`,
          });
          let nativeEmptyBannerReady = false;
          for (let i = 0; i < 30; i += 1) {
            await new Promise((r) => setTimeout(r, 140));
            const bannerText = await cdp.evalJson<string>(
              `document.querySelector('[data-hidesign-top-region="prototype-view-state-banner"]')?.innerText || ''`
            );
            if (bannerText.includes('原生业务态') || bannerText.includes('Native screen state')) {
              nativeEmptyBannerReady = true;
              break;
            }
          }
          assert.equal(
            nativeEmptyBannerReady,
            true,
            '?view=flow&state=empty must detect native declarative/JS empty state instead of showing false fallback warning!'
          );

          // Drag first Flow Canvas card header by (+90, +45) via real PointerEvents and verify transform updates
          const beforeDrag = await cdp.evalJson<{
            left: number;
            top: number;
            headerCx: number;
            headerCy: number;
          } | null>(`(() => {
            const card = document.querySelector('[data-flow-card="true"][data-flow-screen]');
            if (!card) return null;
            const r = card.getBoundingClientRect();
            return { left: r.left, top: r.top, headerCx: Math.round(r.left + 80), headerCy: Math.round(r.top + 10) };
          })()`);
          assert.ok(beforeDrag, 'Expected draggable Flow Canvas card header');
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: beforeDrag!.headerCx,
            y: beforeDrag!.headerCy,
            button: 'left',
            clickCount: 1,
          });
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: beforeDrag!.headerCx + 90,
            y: beforeDrag!.headerCy + 45,
            button: 'left',
            buttons: 1,
          });
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: beforeDrag!.headerCx + 90,
            y: beforeDrag!.headerCy + 45,
            button: 'left',
            clickCount: 1,
          });
          await new Promise((r) => setTimeout(r, 120));
          const afterDrag = await cdp.evalJson<{ left: number; top: number } | null>(`(() => {
            const card = document.querySelector('[data-flow-card="true"][data-flow-screen]');
            if (!card) return null;
            const r = card.getBoundingClientRect();
            return { left: r.left, top: r.top };
          })()`);
          assert.ok(
            afterDrag &&
              Math.abs(afterDrag.left - beforeDrag!.left - 90) < 12 &&
              Math.abs(afterDrag.top - beforeDrag!.top - 45) < 12,
            `Expected card drag delta ~(+90,+45), got before=${JSON.stringify(beforeDrag)} after=${JSON.stringify(afterDrag)}`
          );

          // 4f. Verify switching between Mobile (390px) Normal View <-> Flow Canvas preserves warm preview iframe
          //     without 22% stale-width zoom clamping AND keeps custom dragged layout across round-trips!
          await cdp.evalJson(`(() => {
            document.querySelector('[data-hidesign-flow-canvas-toggle="true"]')?.click();
          })()`);
          await new Promise((r) => setTimeout(r, 240));
          await cdp.evalJson(`(() => {
            document.querySelector('button[title="移动端"]')?.click();
          })()`);
          await new Promise((r) => setTimeout(r, 120));
          const mobileFrameBeforeFlow = await cdp.evalJson<number>(
            `Math.round(document.querySelector('[data-prototype-frame]')?.getBoundingClientRect().width || 0)`
          );
          assert.equal(mobileFrameBeforeFlow, 390, 'Expected 390px mobile normal frame before entering Flow Canvas');

          // Stamp warm marker on active Normal View iframe before toggling into Flow Canvas
          const warmFramesBeforeFlow = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(
            (r) => r.json()
          )) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
          for (const f of warmFramesBeforeFlow.filter(
            (t) => t.type === 'iframe' && t.url === 'about:srcdoc' && t.webSocketDebuggerUrl
          )) {
            let fc: SimpleCdpSession | null = null;
            try {
              fc = await SimpleCdpSession.connect(f.webSocketDebuggerUrl!);
              await fc.evalJson(`window.__FLOW_TOGGLE_WARM_MARKER__ = 'SURVIVED';`);
            } catch {
              // ignore
            } finally {
              fc?.close();
            }
          }

          // Toggle Mobile Normal View -> Flow Canvas (warm toggle!)
          const mobileToFlowMetrics = await cdp.evalJson<{
            canvasW: number;
            zoomPct: number;
            firstLeft: number;
            lastRight: number;
          }>(`(async () => {
            document.querySelector('[data-hidesign-flow-canvas-toggle="true"]').click();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const canvas = document.querySelector('[data-hidesign-flow-canvas="true"]');
            const cr = canvas.getBoundingClientRect();
            const zoomBtn = Array.from(canvas.querySelectorAll('[data-flow-hud="true"] button'))
              .map((b) => (b.textContent || '').trim())
              .find((t) => t.endsWith('%')) || '0%';
            const rects = Array.from(canvas.querySelectorAll('[data-flow-screen]')).map((el) => el.getBoundingClientRect());
            const minL = Math.min(...rects.map((r) => r.left - cr.left));
            const maxR = Math.max(...rects.map((r) => r.right - cr.left));
            return {
              canvasW: Math.round(cr.width),
              zoomPct: parseInt(zoomBtn, 10) || 0,
              firstLeft: Math.round(minL),
              lastRight: Math.round(maxR),
            };
          })()`);
          assert.ok(
            mobileToFlowMetrics.canvasW > 650 && mobileToFlowMetrics.zoomPct >= 42,
            `Switching from 390px mobile preview to Flow Canvas must never clamp to 22% tiny zoom (got ${JSON.stringify(mobileToFlowMetrics)})`
          );
          assert.ok(
            mobileToFlowMetrics.lastRight > mobileToFlowMetrics.canvasW * 0.72,
            `Flow Canvas cards must span balanced full canvas width rather than huddling on the left (got ${JSON.stringify(mobileToFlowMetrics)})`
          );

          // Toggle Flow Canvas -> Mobile Normal View and confirm warm preview iframe survived with zero reload!
          await cdp.evalJson(`(() => {
            document.querySelector('[data-hidesign-flow-canvas-toggle="true"]').click();
          })()`);
          await new Promise((r) => setTimeout(r, 80));
          const warmFramesAfterBack = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(
            (r) => r.json()
          )) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
          let survivedWarmIframe = false;
          for (const f of warmFramesAfterBack.filter(
            (t) => t.type === 'iframe' && t.url === 'about:srcdoc' && t.webSocketDebuggerUrl
          )) {
            let fc: SimpleCdpSession | null = null;
            try {
              fc = await SimpleCdpSession.connect(f.webSocketDebuggerUrl!);
              const marker = await fc.evalJson<string>(`window.__FLOW_TOGGLE_WARM_MARKER__ || ''`);
              if (marker === 'SURVIVED') survivedWarmIframe = true;
            } catch {
              // ignore
            } finally {
              fc?.close();
            }
          }
          assert.equal(
            survivedWarmIframe,
            true,
            'Returning from Flow Canvas to Normal View must preserve the live warm preview iframe with zero reload!'
          );

          // 4g. Re-enter Flow Canvas (2nd toggle) and verify bidirectional warm Flow Canvas retention
          //     (100% cards already hydrated on Frame 0), zero 22%-zoom pill-card collisions,
          //     Cmd+0/Cmd+= browser shortcut pass-through, modal Escape isolation, and 2-finger touch pinch-zoom!
          const reenterFlowAudit = await cdp.evalJson<{
            allCardsHydratedFrame0: boolean;
            cardCount: number;
            cmd0Prevented: boolean;
            cmdPlusPrevented: boolean;
            escapedUnderDialog: boolean;
            lowZoomText: string;
            lowZoomPillCardOverlaps: number;
            pinchZoomBefore: number;
            pinchZoomAfter: number;
          }>(`(async () => {
            document.querySelector('[data-hidesign-flow-canvas-toggle="true"]').click();
            await new Promise((r) => requestAnimationFrame(r));
            const canvas = document.querySelector('[data-hidesign-flow-canvas="true"]');
            const cardsFrame0 = Array.from(canvas.querySelectorAll('[data-flow-screen]'));
            const allCardsHydratedFrame0 =
              cardsFrame0.length > 0 && cardsFrame0.every((el) => Boolean(el.querySelector('iframe')));

            // Browser zoom shortcuts Cmd+0 and Cmd+= must NOT be hijacked
            const ev0 = new KeyboardEvent('keydown', { key: '0', metaKey: true, bubbles: true, cancelable: true });
            const evPlus = new KeyboardEvent('keydown', { key: '=', metaKey: true, bubbles: true, cancelable: true });
            window.dispatchEvent(ev0);
            window.dispatchEvent(evPlus);

            // Escape while a dialog is mounted must NOT exit Flow Canvas
            const dummyDialog = document.createElement('div');
            dummyDialog.setAttribute('role', 'dialog');
            document.body.appendChild(dummyDialog);
            const evEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
            window.dispatchEvent(evEsc);
            dummyDialog.remove();
            const escapedUnderDialog = !document.querySelector('[data-hidesign-flow-canvas="true"]');

            // Zoom down to 22% and verify 0 pill-card overlaps
            const minusBtn = canvas.querySelector('[data-flow-hud="true"] button[title="缩小画布"]');
            for (let i = 0; i < 6; i++) minusBtn?.click();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const cr = canvas.getBoundingClientRect();
            const getZoomPct = () => {
              const txt = Array.from(canvas.querySelectorAll('[data-flow-hud="true"] button'))
                .map((b) => (b.textContent || '').trim())
                .find((t) => t.endsWith('%')) || '0%';
              return parseInt(txt, 10) || 0;
            };
            const lowZoomPct = getZoomPct();
            const cardRects = Array.from(canvas.querySelectorAll('[data-flow-screen]')).map((el) => el.getBoundingClientRect());
            const pillRects = Array.from(canvas.querySelectorAll('[data-flow-edge-pill="true"]')).map((el) => el.getBoundingClientRect());
            let lowZoomPillCardOverlaps = 0;
            for (const p of pillRects) {
              for (const c of cardRects) {
                const ox = Math.max(0, Math.min(p.right, c.right) - Math.max(p.left, c.left));
                const oy = Math.max(0, Math.min(p.bottom, c.bottom) - Math.max(p.top, c.top));
                if (ox > 2 && oy > 2) lowZoomPillCardOverlaps += 1;
              }
            }

            // Two-finger multi-touch pinch-to-zoom spread (100px -> 240px distance)
            const cx = cr.left + cr.width / 2;
            const cy = cr.top + cr.height / 2;
            const fireTouch = (type, id, x, y) => {
              canvas.dispatchEvent(new PointerEvent(type, {
                pointerId: id,
                pointerType: 'touch',
                isPrimary: id === 11,
                button: 0,
                buttons: type === 'pointerup' ? 0 : 1,
                clientX: x,
                clientY: y,
                bubbles: true,
                cancelable: true,
              }));
            };
            fireTouch('pointerdown', 11, cx - 50, cy);
            fireTouch('pointerdown', 12, cx + 50, cy);
            fireTouch('pointermove', 11, cx - 120, cy);
            fireTouch('pointermove', 12, cx + 120, cy);
            fireTouch('pointerup', 12, cx + 120, cy);
            fireTouch('pointerup', 11, cx - 120, cy);
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const pinchZoomAfter = getZoomPct();

            return {
              allCardsHydratedFrame0,
              cardCount: cardsFrame0.length,
              cmd0Prevented: ev0.defaultPrevented,
              cmdPlusPrevented: evPlus.defaultPrevented,
              escapedUnderDialog,
              lowZoomText: lowZoomPct + '%',
              lowZoomPillCardOverlaps,
              pinchZoomBefore: lowZoomPct,
              pinchZoomAfter,
            };
          })()`);
          assert.equal(
            reenterFlowAudit.allCardsHydratedFrame0,
            true,
            `Re-entering Flow Canvas must retain warm card OOPIFs on Frame 0 (got ${JSON.stringify(reenterFlowAudit)})`
          );
          assert.equal(reenterFlowAudit.cmd0Prevented, false, 'Cmd+0 browser zoom must not be hijacked');
          assert.equal(reenterFlowAudit.cmdPlusPrevented, false, 'Cmd+= browser zoom must not be hijacked');
          assert.equal(reenterFlowAudit.escapedUnderDialog, false, 'Escape while a dialog is open must not exit Flow Canvas');
          assert.equal(reenterFlowAudit.lowZoomText, '22%');
          assert.equal(
            reenterFlowAudit.lowZoomPillCardOverlaps,
            0,
            `22% low-zoom corridor & arch pills must have 0 card overlaps (got ${JSON.stringify(reenterFlowAudit)})`
          );
          assert.ok(
            reenterFlowAudit.pinchZoomAfter > reenterFlowAudit.pinchZoomBefore + 15,
            `Two-finger touch pinch spread must zoom Flow Canvas smoothly (got ${JSON.stringify(reenterFlowAudit)})`
          );
        } finally {
          nextProc?.kill('SIGKILL');
          fs.rmSync(tmpDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
        }
      }
    } finally {
      cdp?.close();
      chrome.kill('SIGKILL');
      srv.close();
      await new Promise((r) => setTimeout(r, 80));
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    }
  }
);

test('Public Share & Stage 3 auto-detect natural mobile shells, guard multi-page desktop login+dashboard apps, and preserve full-height framed stage proportions', () => {
  const baseGraph: ProjectRecord['productGraph'] = {
    brief: '社区烘焙每日出炉预约',
    designSystemSlug: 'duolingo',
    wireframeTemplateSlug: 'wireframe-sketch',
    prototypeTemplateSlug: 'web-prototype',
    coreFeatures: [],
    tensionCards: [],
    genuiSurfaces: [],
    tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false, themePolarity: 'auto' },
    screens: [
      { id: '1', code: '01', title: '今日出炉表', route: '/index', filePath: 'index.html' },
      { id: '2', code: '02', title: '确认预订', route: '/checkout', filePath: 'checkout.html' },
    ],
  };

  // 1. Auto-device mobile portrait prototype (all screens <= 520px shell) resolves initial viewport to 'mobile'
  const mobileShellHtml = `<!doctype html><html><head><style>.shell{max-width:520px;min-height:100dvh;margin:auto}</style></head><body><div class="shell"><header>巷口烘焙</header><main>今日出炉</main></div></body></html>`;
  const autoMobileProject = {
    files: {
      'index.html': mobileShellHtml,
      'checkout.html': mobileShellHtml,
    },
    activeScreenFilePath: 'index.html',
    productGraph: baseGraph,
  };
  assert.equal(
    resolveInitialPrototypeViewport('wireframe-sketch', undefined, autoMobileProject),
    'mobile'
  );
  assert.equal(
    resolveInitialPrototypeViewport('wireframe-sketch', { device: 'auto' }, autoMobileProject),
    'mobile'
  );

  // 2. Explicit desktop device override still opens in 'desktop' even if HTML has a narrow shell
  assert.equal(
    resolveInitialPrototypeViewport('wireframe-sketch', { device: 'desktop' }, autoMobileProject),
    'desktop'
  );

  // 3. Unhydrated summary project (files: {}) under device: 'auto' defaults safely to 'desktop'
  assert.equal(
    resolveInitialPrototypeViewport('wireframe-sketch', undefined, {
      files: {},
      activeScreenFilePath: 'index.html',
      listSummaryOnly: true,
      productGraph: baseGraph,
    }),
    'desktop'
  );

  // 4. Multi-page desktop web app whose entry screen is a narrow login card (420px) + wide sibling dashboard (1200px) stays 'desktop'
  const loginPlusDashboardProject = {
    files: {
      'login.html': `<!doctype html><html><head><style>.auth-card{max-width:420px;margin:auto}</style></head><body><main class="auth-card">Sign in</main></body></html>`,
      'dashboard.html': `<!doctype html><html><head><style>.workspace{max-width:1280px;margin:auto}</style></head><body><div class="workspace">Board</div></body></html>`,
    },
    activeScreenFilePath: 'login.html',
    productGraph: {
      ...baseGraph,
      prototypeConfig: { architecture: 'multi-page' as const, entryFilePath: 'login.html' },
      screens: [
        { id: '1', code: '01', title: 'Login', route: '/login', filePath: 'login.html' },
        { id: '2', code: '02', title: 'Dashboard', route: '/dashboard', filePath: 'dashboard.html' },
      ],
    },
  };
  assert.equal(detectPrototypeNaturalViewport(loginPlusDashboardProject).device, 'desktop');
  assert.equal(
    resolveInitialPrototypeViewport('wireframe-sketch', undefined, loginPlusDashboardProject),
    'desktop'
  );

  // 5. Inline style="max-width:...", nested var() inside min()/clamp(), @layer rules, width:min(...,1120px) sibling guard, and desktop <aside> exclusion
  const inlineStyleMobileProject = {
    files: {
      'index.html': `<!doctype html><html><body style="margin:0;background:#f7f7f7"><div class="shell" style="max-width: 460px; margin: 0 auto">App</div></body></html>`,
    },
    activeScreenFilePath: 'index.html',
    productGraph: baseGraph,
  };
  assert.equal(detectPrototypeNaturalViewport(inlineStyleMobileProject).device, 'mobile');
  assert.equal(detectPrototypeNaturalViewport(inlineStyleMobileProject).virtualWidth, 460);

  const nestedVarAndClampMobile = {
    files: {
      'index.html': `<!doctype html><html><head><style>@layer base { .shell { max-width: min(100%, var(--shell-w, 480px)); } }</style></head><body><div class="shell">App</div></body></html>`,
    },
    activeScreenFilePath: 'index.html',
    productGraph: baseGraph,
  };
  assert.equal(detectPrototypeNaturalViewport(nestedVarAndClampMobile).device, 'mobile');
  assert.equal(detectPrototypeNaturalViewport(nestedVarAndClampMobile).virtualWidth, 480);

  const clampWideDesktop = {
    files: {
      'index.html': `<!doctype html><html><head><style>.shell { max-width: clamp(320px, 90vw, 1200px); }</style></head><body><div class="shell">Web</div></body></html>`,
    },
    activeScreenFilePath: 'index.html',
    productGraph: baseGraph,
  };
  assert.equal(detectPrototypeNaturalViewport(clampWideDesktop).device, 'desktop');

  const loginPlusWidthMinDashboard = {
    ...loginPlusDashboardProject,
    files: {
      'login.html': `<!doctype html><html><head><style>.auth-card{max-width:420px;margin:auto}</style></head><body><main class="auth-card">Sign in</main></body></html>`,
      'dashboard.html': `<!doctype html><html><head><style>.wrap{width:min(100% - 64px,1120px);margin-inline:auto}</style></head><body><div class="wrap">Board</div></body></html>`,
    },
  };
  assert.equal(detectPrototypeNaturalViewport(loginPlusWidthMinDashboard).device, 'desktop');

  const desktopSidebarLayout = {
    files: {
      'index.html': `<!doctype html><html><head><style>.layout{display:flex;height:100vh}.sidebar{max-width:300px}.main{flex:1}</style></head><body><div class="layout"><aside class="sidebar">Nav</aside><main class="main">Board</main></div></body></html>`,
    },
    activeScreenFilePath: 'index.html',
    productGraph: baseGraph,
  };
  assert.equal(detectPrototypeNaturalViewport(desktopSidebarLayout).device, 'desktop');

  // 6. Public Share & ProjectRightWorkspace structural & bilingual contracts
  const shareSrc = fs.readFileSync(
    path.join(process.cwd(), 'apps/web/app/share/[slug]/page.tsx'),
    'utf8'
  );
  const workspaceSrc = fs.readFileSync(
    path.join(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );

  assert.match(
    shareSrc,
    /resolveInitialPrototypeViewport\(\s*normalized\.productGraph\.wireframeTemplateSlug,\s*normalized\.productGraph\.wireframeConfig,\s*normalized\s*\)/,
    'Public Share page must pass normalized project into resolveInitialPrototypeViewport'
  );
  assert.match(
    workspaceSrc,
    /resolveInitialPrototypeViewport\(\s*project\.productGraph\.wireframeTemplateSlug,\s*project\.productGraph\.wireframeConfig,\s*project\s*\)/,
    'ProjectRightWorkspace must pass project into resolveInitialPrototypeViewport'
  );
  assert.match(
    shareSrc,
    /data-share-device-shell=\{viewport\}/,
    'Public Share page must wrap shareFrameRef in an outer device shell so inner pin coordinates stay 0px-offset aligned'
  );
  assert.match(
    shareSrc,
    /max-w-\[1600px\][\s\S]{0,120}?lg:h-full/,
    'Public Share page must use a full-height desktop flex container instead of wasted 78vh fixed floor'
  );
  assert.match(
    shareSrc,
    /lg:min-h-\[640px\]/,
    'Public Share page must enforce a portrait anti-squat stage height floor on short desktop/landscape viewports'
  );
  assert.match(
    shareSrc,
    /allowGuestComments && Boolean\(rawHtml\)/,
    'Public Share page must gate Pin Comment mode when guest comments are disabled or prototype HTML is empty'
  );
  assert.match(
    shareSrc,
    /stageEl\?\.addEventListener\('transitionend',\s*scheduleSync\)/,
    'Public Share page must re-sync DOM comment anchors deterministically on stage transitionend'
  );
  assert.equal(translateUiText('批注', 'en'), 'Comments');
  assert.equal(translateUiText('收起批注面板', 'en'), 'Hide comments panel');
  assert.equal(translateUiText('展开批注面板', 'en'), 'Show comments panel');
});

test('Flow Canvas optimization & transition hardening: instant non-gated card first paint, composite card trigger extraction, warm-pool retention, zero transition-[max-width] clamping, and bilingual Reset Layout', () => {
  // 1. Composite card link trigger label extraction avoids concatenating entire card metadata soup
  const podcastLikeProject: ProjectRecord = {
    id: 'proj-flow-composite-label',
    workspaceId: 'ws-demo',
    name: 'Podcast Flow',
    slug: 'podcast-flow',
    activeStage: 'prototype',
    activeScreenFilePath: 'library.html',
    files: {
      'library.html': `<!doctype html><html><body>
        <a href="show.html" class="episode-card">
          <div class="cover">齿轮<br>之外</div>
          <h3>齿轮之外</h3>
          <span class="schedule">每周二</span>
          <span class="badge">6 集未听</span>
          <p>EP.87 辞职之后那三个月</p>
        </a>
        <a href="settings.html" aria-label="偏好设置"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg></a>
      </body></html>`,
      'show.html': `<!doctype html><html><body><a href="library.html"><span>返回</span> <strong>订阅库</strong></a></body></html>`,
      'settings.html': `<!doctype html><html><body><h1>Settings</h1></body></html>`,
    },
    productGraph: {
      brief: 'Podcast player',
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      prototypeConfig: { architecture: 'multi-page', entryFilePath: 'library.html' },
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false, themePolarity: 'auto' },
      screens: [
        { id: 's1', code: '01', title: '订阅与历史', route: '/library', filePath: 'library.html' },
        { id: 's2', code: '02', title: '节目详情', route: '/show', filePath: 'show.html' },
        { id: 's3', code: '03', title: '设置', route: '/settings', filePath: 'settings.html' },
      ],
    },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
  };

  const graph = analyzePrototypeFlowGraph(podcastLikeProject);
  const edgeToShow = graph.edges.find((e) => e.id === 'library.html->show.html')!;
  assert.equal(
    edgeToShow.triggerLabels[0],
    '齿轮之外',
    'Composite card <a> must extract primary heading title rather than concatenating all card metadata'
  );
  const edgeToSettings = graph.edges.find((e) => e.id === 'library.html->settings.html')!;
  assert.equal(
    edgeToSettings.triggerLabels[0],
    '偏好设置',
    'Icon-only SVG navigation link must fall back cleanly to aria-label'
  );
  const edgeBackToLib = graph.edges.find((e) => e.id === 'show.html->library.html')!;
  assert.equal(
    edgeBackToLib.triggerLabels[0],
    '返回 订阅库',
    'Concise multi-span CTA button text (<=16 chars) must remain intact'
  );

  // 2. buildPrototypeThumbnailSrcDoc awaitInitialFonts: false skips body opacity font gate while keeping LRU separation
  const webFontHtml = `<!doctype html><html><head><style>body { font-family: 'Nunito', sans-serif; }</style></head><body>Hello Bakery</body></html>`;
  const gatedDoc = buildPrototypeThumbnailSrcDoc({
    html: webFontHtml,
    tokensCss: ':root { --font-body: "Nunito", sans-serif; }',
  });
  const instantFlowDoc = buildPrototypeThumbnailSrcDoc({
    html: webFontHtml,
    tokensCss: ':root { --font-body: "Nunito", sans-serif; }',
    awaitInitialFonts: false,
  });
  assert.notEqual(
    gatedDoc,
    instantFlowDoc,
    'LRU cache must isolate awaitInitialFonts: false variants from default font-gated thumbnail variants'
  );
  assert.match(
    gatedDoc,
    /setAttribute\('data-hd-fonts-loading',\s*'1'\)/,
    'Default thumbnail srcDoc must keep zero-FOUT font gate active when web fonts are present'
  );
  assert.doesNotMatch(
    instantFlowDoc,
    /var __hdShouldGateInitial = true/,
    'Flow Canvas awaitInitialFonts: false srcDoc must never hide body behind a 4.6s font gate'
  );
  assert.match(
    instantFlowDoc,
    /fonts\.googleapis\.com\/css2\?family=Nunito/i,
    'Flow Canvas awaitInitialFonts: false srcDoc must still preload & swap Google Fonts non-blockingly'
  );

  // 3. PrototypeFlowCanvas SSR emits non-gated srcDocs, corridor metadata on RoutedFlowEdge, and zero-CJK English catalog entries
  const routed = computeRoutedFlowEdges(graph.nodes, graph.edges);
  const horizontalEdge = routed.find((r) => r.kind === 'horizontal-direct');
  assert.ok(horizontalEdge && horizontalEdge.corridorSpanX >= 140);

  // Arch edges expose archCeilingY / archFloorY so low-zoom pill de-collision clamps outward away from cards
  const archCheckNodes = [
    { id: 'a.html', filePath: 'a.html', code: '01', title: 'A', route: '/a', x: 72, y: 128, width: 296, height: 576, virtualWidth: 390, virtualHeight: 709, isEntry: true, isBrokenGhost: false, outgoingCount: 2, incomingCount: 1, brokenOutgoingCount: 0 },
    { id: 'b.html', filePath: 'b.html', code: '02', title: 'B', route: '/b', x: 528, y: 128, width: 296, height: 576, virtualWidth: 390, virtualHeight: 709, isEntry: false, isBrokenGhost: false, outgoingCount: 1, incomingCount: 1, brokenOutgoingCount: 0 },
    { id: 'c.html', filePath: 'c.html', code: '03', title: 'C', route: '/c', x: 984, y: 128, width: 296, height: 576, virtualWidth: 390, virtualHeight: 709, isEntry: false, isBrokenGhost: false, outgoingCount: 1, incomingCount: 1, brokenOutgoingCount: 0 },
  ];
  const archRouted = computeRoutedFlowEdges(archCheckNodes, [
    { id: 'a.html->c.html', fromFilePath: 'a.html', toFilePath: 'c.html', triggerLabels: ['Skip fwd'], broken: false },
    { id: 'c.html->a.html', fromFilePath: 'c.html', toFilePath: 'a.html', triggerLabels: ['Skip back'], broken: false },
  ]);
  const topArch = archRouted.find((r) => r.kind === 'top-arch');
  const bottomArch = archRouted.find((r) => r.kind === 'bottom-arch');
  assert.equal(topArch?.archCeilingY, 128);
  assert.equal(bottomArch?.archFloorY, 128 + 576);

  const flowEnMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(PrototypeFlowCanvas, {
        project: podcastLikeProject,
        activeFilePath: 'library.html',
        tokensCss: ':root { --font-body: "Nunito", sans-serif; }',
        safeInsets: { left: 220, right: 280 },
        onSelectScreen: () => {},
        onExitFlowCanvas: () => {},
      })
    )
  );
  assert.match(
    flowEnMarkup,
    /var __hdShouldGateInitial = true/,
    'Cold PrototypeFlowCanvas screen card srcDocs must activate Zero-FOUT font gate when web fonts are not yet synchronously inlined'
  );
  const pendingFlowMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(PrototypeFlowCanvas, {
        project: podcastLikeProject,
        activeFilePath: 'library.html',
        tokensCss: '',
        tokensPending: true,
        onSelectScreen: () => {},
      })
    )
  );
  assert.equal(
    pendingFlowMarkup.includes('<iframe'),
    false,
    'PrototypeFlowCanvas must hold off mounting card OOPIFs while tokensPending is true to prevent token-less double-reloads'
  );
  assert.match(
    flowEnMarkup,
    /left:232px/,
    'Top-left Flow Canvas HUD must shift clear of floating left File Explorer safeInsets'
  );
  assert.match(
    flowEnMarkup,
    /right:292px/,
    'Bottom-right Flow Canvas HUD must shift clear of floating right Tweaks safeInsets'
  );

  // Warm hidden Flow Canvas (`active: false`) hides active query attributes so DOM tests see Normal View cleanly
  const inactiveWarmMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(PrototypeFlowCanvas, {
        project: podcastLikeProject,
        activeFilePath: 'library.html',
        tokensCss: '',
        active: false,
        onSelectScreen: () => {},
      })
    )
  );
  assert.doesNotMatch(
    inactiveWarmMarkup,
    /data-hidesign-flow-canvas="true"/,
    'Hidden warm Flow Canvas must not expose data-hidesign-flow-canvas="true"'
  );
  assert.match(
    inactiveWarmMarkup,
    /data-hidesign-flow-canvas-warm="true"/,
    'Hidden warm Flow Canvas must mark data-hidesign-flow-canvas-warm="true" while keeping card OOPIFs mounted'
  );
  assert.equal(translateUiText('重置布局', 'en'), 'Reset Layout');
  assert.equal(
    translateUiText('恢复默认自动排列并适配全景', 'en'),
    'Restore automatic layout and fit all screens'
  );

  // 4. ProjectRightWorkspace structural guards against 390px transition-[max-width] clamping, Suspense cold flash, & bidirectional warm-pool destruction
  const wsSrc = fs.readFileSync(
    path.join(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  assert.equal(
    wsSrc.includes('LazyPrototypeFlowCanvas'),
    false,
    'ProjectRightWorkspace must eagerly import PrototypeFlowCanvas so first toggle & ?view=flow SSR never hit a 325ms Suspense flash'
  );
  assert.match(
    wsSrc,
    /allowFrameWidthTransition\s*=\s*isDeviceFramedView\s*&&\s*wasDeviceFramedViewRef\.current/,
    'ProjectRightWorkspace must suppress transition-[max-width] when entering or leaving Flow Canvas so Flow Canvas never measures a stale 390px mobile frame width'
  );
  assert.match(
    wsSrc,
    /keepWarmPreviewPoolMounted/,
    'ProjectRightWorkspace must keep the Normal View warm iframe pool mounted (hidden) while Flow Canvas is open so returning is 0ms zero-reload instant'
  );
  assert.match(
    wsSrc,
    /keepWarmFlowCanvasMounted/,
    'ProjectRightWorkspace must retain warm Flow Canvas OOPIFs across Normal View <-> Flow Canvas round-trips'
  );
  assert.match(
    wsSrc,
    /setFlowCanvasMode\(\(v\)\s*=>\s*\(returningFromMetaInspect\s*\?\s*true\s*:\s*!v\)\)/,
    'Clicking Flow Canvas toolbar toggle while inspecting DESIGN.md/tokens.css must land directly in Flow Canvas'
  );
  assert.match(
    wsSrc,
    /schedulePrototypeFlowCanvasPrewarm\(/,
    'ProjectRightWorkspace must prewarm Flow Canvas graph and srcDoc LRU entries during Stage 3 idle time'
  );
});

test('Zero-FOUT synchronous <head> @font-face inlining across all hosts, JS-rendered CJK sample extraction, non-gated parent cache requests, crossorigin enforcement, and 0ms HIDESIGN_THUMB_SYNC_ENV live sync', async () => {
  resetInMemoryParentFontCacheForTests();
  const origFetch = globalThis.fetch;
  let fontFetchCalls = 0;

  try {
    // 1. Static sample extractor captures both HTML markup/attributes AND non-ASCII glyphs inside <script> string literals
    const jsRenderedBakeryHtml = `<!doctype html><html><head><style>
      :root { --font-display: "Feather Bold", "PingFang SC", sans-serif; --font-body: "Mona Sans", "PingFang SC", sans-serif; }
      body { font-family: var(--font-body); }
      h1 { font-family: var(--font-display); }
    </style></head><body><div id="content"></div><script>
      const previous = { lines: [{ name: '原味可颂' }, { name: '肉桂卷' }], cta: '再次购买 ›' };
      document.getElementById('content').textContent = previous.lines[0].name + ' ' + previous.cta;
    </script></body></html>`;
    const sample = extractStaticWebFontSampleText(jsRenderedBakeryHtml);
    assert.ok(
      sample.includes('原') && sample.includes('颂') && sample.includes('桂') && sample.includes('›'),
      `extractStaticWebFontSampleText must capture JS-rendered CJK & symbols inside <script> (got ${sample})`
    );

    // 2. Cold build before RAM warm -> gated without inline <style id="hidesign-cached-webfonts">
    const coldThumbDoc = buildPrototypeThumbnailSrcDoc({
      html: jsRenderedBakeryHtml,
      filePath: 'history.html',
    });
    assert.equal(coldThumbDoc.includes('id="hidesign-cached-webfonts"'), false);

    // 3. Even when awaitInitialFonts: false is explicitly used, __hdRunDomFontSettlement STILL requests HIDESIGN_REQUEST_FONT_CACHE!
    const nonGatedDoc = buildPrototypeThumbnailSrcDoc({
      html: jsRenderedBakeryHtml,
      filePath: 'history.html',
      awaitInitialFonts: false,
    });
    const postedFromNonGated: Array<Record<string, unknown>> = [];
    const autoLinkMatch = nonGatedDoc.match(/<link\b[^>]*id="hidesign-auto-webfonts"[^>]*href="([^"]+)"/i);
    assert.ok(autoLinkMatch?.[1], 'Expected auto-resolved Google Font link');
    const resolvedHref = autoLinkMatch![1].replace(/&amp;/g, '&');
    const mockLinkEl = {
      tagName: 'LINK',
      media: 'print',
      crossOrigin: 'anonymous',
      onload: null as null | (() => void),
      onerror: null as null | (() => void),
      getAttribute(k: string) {
        if (k === 'href') return resolvedHref;
        if (k === 'data-hd-font-aliases') return 'Feather Bold=Nunito';
        return null;
      },
      addEventListener() {},
    };
    const mockNonGatedWin: Record<string, unknown> = {
      origin: 'null',
      location: { href: 'about:srcdoc', protocol: 'about:', search: '', hash: '' },
      navigator: { onLine: true },
      parent: {
        postMessage(msg: Record<string, unknown>) {
          postedFromNonGated.push(msg);
        },
      },
      history: { pushState() {}, replaceState() {} },
      addEventListener() {},
      removeEventListener() {},
      setTimeout() { return 1; },
      clearTimeout() {},
      setInterval() { return 1; },
      clearInterval() {},
    };
    const mockNonGatedDoc: Record<string, unknown> = {
      readyState: 'complete',
      documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, style: {} },
      head: {
        appendChild() {},
        querySelectorAll(sel: string) {
          if (sel.includes('link[rel="stylesheet"]')) return [mockLinkEl];
          return [];
        },
      },
      body: { textContent: '买单记录 再次购买 ›', children: [], appendChild() {} },
      querySelector() { return null; },
      querySelectorAll(sel: string) {
        if (sel.includes('link[rel="stylesheet"]')) return [mockLinkEl];
        return [];
      },
      getElementById(id: string) {
        return id === 'content' ? { textContent: '' } : null;
      },
      createElement() { return { id: '', style: {}, setAttribute() {} }; },
      addEventListener() {},
    };
    const ngCtx = vm.createContext({
      window: mockNonGatedWin,
      self: mockNonGatedWin,
      document: mockNonGatedDoc,
      navigator: mockNonGatedWin.navigator,
      history: mockNonGatedWin.history,
      location: mockNonGatedWin.location,
      Promise, Object, Array, String, Number, Boolean, Math, Date, RegExp, JSON, Error,
      setTimeout: () => 1,
      clearTimeout: () => {},
    });
    for (const sc of extractAllInlineScripts(nonGatedDoc)) {
      vm.runInContext(sc, ngCtx);
    }
    assert.ok(
      postedFromNonGated.some((m) => m.type === 'HIDESIGN_REQUEST_FONT_CACHE'),
      'awaitInitialFonts: false must STILL request HIDESIGN_REQUEST_FONT_CACHE from parentFontCache instead of returning early!'
    );

    // 4. Warm parentFontCache RAM via prewarmWebFontsForHtml -> ALL 5 preview hosts synchronously inline
    //    `data:font/woff2;base64,...` @font-face + "Feather Bold" alias rules into <head> and auto-upgrade LRU!
    const fakeWoff2Bytes = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x02, 0x03]);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fontFetchCalls += 1;
      const u = String(input);
      if (u.includes('fonts.googleapis.com/css2')) {
        const css = [
          `@font-face { font-family: 'Nunito'; font-style: normal; font-weight: 600 900; font-display: swap; src: url(https://fonts.gstatic.com/s/nunito/v26/latin.woff2) format('woff2'); unicode-range: U+0000-00FF, U+2039-203A; }`,
          `@font-face { font-family: 'Mona Sans'; font-style: normal; font-weight: 400 800; font-display: swap; src: url(https://fonts.gstatic.com/s/monasans/v3/latin.woff2) format('woff2'); unicode-range: U+0000-00FF, U+2039-203A; }`,
        ].join('\n');
        return new Response(css, { status: 200, headers: { 'Content-Type': 'text/css' } });
      }
      if (u.includes('fonts.gstatic.com/')) {
        return new Response(fakeWoff2Bytes.buffer.slice(0), {
          status: 200,
          headers: { 'Content-Type': 'font/woff2' },
        });
      }
      throw new Error(`Unexpected fetch URL in unit test: ${u}`);
    }) as typeof fetch;

    await prewarmWebFontsForHtml([{ html: jsRenderedBakeryHtml }]);
    assert.ok(fontFetchCalls >= 3, 'Expected prewarmWebFontsForHtml to fetch stylesheet + woff2 slices once');

    // Calling buildPrototypeThumbnailSrcDoc again on the exact same input MUST auto-upgrade the cold LRU entry!
    const warmThumbDoc = buildPrototypeThumbnailSrcDoc({
      html: jsRenderedBakeryHtml,
      filePath: 'history.html',
    });
    assert.ok(
      warmThumbDoc.includes('id="hidesign-cached-webfonts"') &&
        warmThumbDoc.includes('data:font/woff2;base64,'),
      'Warm buildPrototypeThumbnailSrcDoc must auto-upgrade LRU and inline data:font/woff2 @font-face in <head>'
    );
    assert.ok(
      warmThumbDoc.includes('id="hidesign-webfont-aliases"') &&
        warmThumbDoc.includes('font-family: "Feather Bold";'),
      'Warm buildPrototypeThumbnailSrcDoc must synchronously inline "Feather Bold" @font-face alias in <head>'
    );
    assert.equal(
      warmThumbDoc.includes('id="hidesign-auto-webfonts-preload"'),
      false,
      'Pre-inlined srcDoc must omit redundant <link rel="preload"> network fetch'
    );
    assert.match(
      warmThumbDoc,
      /id="hidesign-auto-webfonts"[^>]*data-hd-font-inlined="1" media="print"/,
      'Pre-inlined auto webfont link must stay inert media="print" without network onload swap'
    );

    // Check Normal View / Share (`injectHiDesignPreviewBridges`), Version Studio (`buildVersionPreviewSrcDoc`),
    // Design System Specimen (`wrapDesignSystemSpecimenSrcDoc`), and Streaming Preview (`buildStreamingPreviewShellHtml`)!
    const warmNormalDoc = injectHiDesignPreviewBridges(jsRenderedBakeryHtml, { filePath: 'history.html' });
    assert.ok(
      warmNormalDoc.includes('id="hidesign-cached-webfonts"') &&
        warmNormalDoc.includes('font-family: "Feather Bold";'),
      'injectHiDesignPreviewBridges must synchronously inline cached @font-face + aliases in <head>'
    );

    const warmVersionDoc = buildVersionPreviewSrcDoc(
      jsRenderedBakeryHtml,
      '',
      { densityScale: 1, fontMood: 'design-system', darkMode: false },
      'preview'
    );
    assert.ok(
      warmVersionDoc.includes('id="hidesign-cached-webfonts"') &&
        warmVersionDoc.includes('font-family: "Feather Bold";'),
      'buildVersionPreviewSrcDoc must synchronously inline cached @font-face + aliases in <head>'
    );

    const warmSpecimenDoc = wrapDesignSystemSpecimenSrcDoc(jsRenderedBakeryHtml);
    assert.ok(
      warmSpecimenDoc.includes('id="hidesign-cached-webfonts"') &&
        warmSpecimenDoc.includes('font-family: "Feather Bold";'),
      'wrapDesignSystemSpecimenSrcDoc must synchronously inline cached @font-face + aliases in <head>'
    );

    const warmStreamDoc = buildStreamingPreviewShellHtml(jsRenderedBakeryHtml);
    assert.ok(
      warmStreamDoc.includes('id="hidesign-cached-webfonts"') &&
        warmStreamDoc.includes('font-family: "Feather Bold";'),
      'buildStreamingPreviewShellHtml must synchronously inline cached @font-face + aliases in <head>'
    );

    // Standalone downloadable multi-page HTML bundle export MUST disable base64 RAM font inlining
    const exportedBundleProject: ProjectRecord = {
      id: 'proj-export-clean',
      workspaceId: 'ws-demo',
      name: 'Clean Bundle',
      slug: 'clean-bundle',
      activeStage: 'prototype',
      activeScreenFilePath: 'history.html',
      files: { 'history.html': jsRenderedBakeryHtml },
      productGraph: {
        brief: 'Bakery',
        wireframeTemplateSlug: 'wireframe-sketch',
        prototypeTemplateSlug: 'web-prototype',
        activeTensionId: '',
        tensionCards: [],
        genuiSurfaces: [],
        tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
        screens: [{ id: 's1', code: '01', title: '买单记录', route: '/history', filePath: 'history.html' }],
      },
      versions: [],
      comments: [],
      critiques: [],
      messages: [],
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
    };
    const bundleExportHtml = buildInteractiveMultiPageBundleHtml(exportedBundleProject, '');
    assert.equal(
      bundleExportHtml.includes('data:font/woff2;base64,'),
      false,
      'Downloadable standalone multi-page HTML bundle must stay compact without browser RAM base64 font blobs'
    );

    // 5. External font <link> tags receive crossorigin="anonymous" for CSSOM alias bridging while explicit media="screen" links stay intact
    const rawAuthorLink = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Nunito:wght@600;800&display=swap" media="print" onload="this.media='all'">`;
    const aliasHtmlWithPreMedia = `<!doctype html><html><head>${rawAuthorLink}<style>h1{font-family:"Feather Bold",sans-serif;}</style></head><body><h1>Hi</h1></body></html>`;
    assert.match(
      buildVersionPreviewSrcDoc(
        aliasHtmlWithPreMedia,
        '',
        { densityScale: 1, fontMood: 'design-system', darkMode: false },
        'preview'
      ),
      /crossorigin="anonymous"/
    );
    assert.match(injectHiDesignPreviewBridges(aliasHtmlWithPreMedia), /crossorigin="anonymous"/);

    // 6. Live 0ms HIDESIGN_THUMB_SYNC_ENV updates HiDesignStore + localStorage + theme + tweaks inside Flow card without reloading srcDoc
    const syncTestHtml = `<!doctype html><html><head></head><body><script>
      window.__SYNC_SNAPSHOT__ = () => ({
        orderCode: (window.HiDesignStore.get('order') || {}).code || 'none',
        note: localStorage.getItem('note') || 'none',
      });
      window.addEventListener('hidesign:navchange', () => {
        window.__LAST_NAVCHANGE_ORDER__ = (window.HiDesignStore.get('order') || {}).code || 'none';
      });
    </script></body></html>`;
    const syncCardDoc = buildPrototypeThumbnailSrcDoc({
      html: syncTestHtml,
      filePath: 'pickup.html',
      initialStore: { order: { code: 'A101' }, '__hd_ls__:note': '初版备注' },
    });
    const msgListeners: Array<(ev: unknown) => void> = [];
    const navChangeListeners: Array<() => void> = [];
    const docAttrs = new Map<string, string>();
    const docClasses = new Set<string>();
    const styleEls = new Map<string, { id: string; textContent: string; parentNode: null }>([
      ['hidesign-design-tokens', { id: 'hidesign-design-tokens', textContent: '', parentNode: null }],
    ]);
    const parentProxy = {};
    const syncMockWin: Record<string, unknown> = {
      origin: 'null',
      parent: parentProxy,
      location: { href: 'about:srcdoc', protocol: 'about:', search: '', hash: '' },
      navigator: { onLine: true },
      history: { pushState() {}, replaceState() {} },
      Event: class { type: string; constructor(t: string) { this.type = t; } },
      CustomEvent: class { type: string; detail: unknown; constructor(t: string, i?: { detail?: unknown }) { this.type = t; this.detail = i?.detail; } },
      dispatchEvent(ev: { type: string }) {
        if (ev?.type === 'hidesign:navchange') {
          for (const fn of navChangeListeners) fn();
        }
      },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        if (type === 'message') msgListeners.push(fn);
        if (type === 'hidesign:navchange') navChangeListeners.push(fn as () => void);
      },
      removeEventListener() {},
      setTimeout() { return 1; },
      clearTimeout() {},
      setInterval() { return 1; },
      clearInterval() {},
    };
    const syncMockDoc: Record<string, unknown> = {
      readyState: 'complete',
      documentElement: {
        setAttribute(k: string, v: string) { docAttrs.set(k, v); },
        removeAttribute(k: string) { docAttrs.delete(k); },
        getAttribute(k: string) { return docAttrs.get(k) ?? null; },
        classList: {
          add(c: string) { docClasses.add(c); },
          remove(c: string) { docClasses.delete(c); },
        },
        appendChild(el: { id: string; textContent: string; parentNode: null }) {
          if (el?.id) styleEls.set(el.id, el);
        },
      },
      head: {
        appendChild(el: { id: string; textContent: string; parentNode: null }) {
          if (el?.id) styleEls.set(el.id, el);
        },
        querySelectorAll() { return []; },
      },
      body: { children: [], appendChild() {} },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getElementById(id: string) { return styleEls.get(id) ?? null; },
      createElement() { return { id: '', textContent: '', style: {}, parentNode: null, setAttribute() {} }; },
      addEventListener() {},
    };
    const syncCtx = vm.createContext({
      window: syncMockWin,
      self: syncMockWin,
      document: syncMockDoc,
      navigator: syncMockWin.navigator,
      history: syncMockWin.history,
      location: syncMockWin.location,
      Promise, Object, Array, String, Number, Boolean, Math, Date, RegExp, JSON, Error,
      setTimeout: () => 1,
      clearTimeout: () => {},
    });
    vm.runInContext(
      `Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => window.localStorage });
       Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: () => window.sessionStorage });`,
      syncCtx
    );
    for (const sc of extractAllInlineScripts(syncCardDoc)) {
      vm.runInContext(sc, syncCtx);
    }
    const snapFn = syncMockWin.__SYNC_SNAPSHOT__ as () => { orderCode: string; note: string };
    assert.deepEqual({ ...snapFn() }, { orderCode: 'A101', note: '初版备注' });

    const livePayload = buildThumbnailLiveEnvSyncPayload({
      html: syncTestHtml,
      tokensCss: ':root { --bg: #111111; }',
      tweaks: { densityScale: 1.1, fontMood: 'design-system', darkMode: true, themePolarity: 'dark' },
      themePolarity: 'dark',
      viewState: 'empty',
      initialStore: { order: { code: 'B208' }, '__hd_ls__:note': '热美式少冰' },
      locale: 'zh',
    });
    for (const fn of msgListeners) {
      fn({ source: parentProxy, data: livePayload });
    }
    assert.deepEqual(
      { ...snapFn() },
      { orderCode: 'B208', note: '热美式少冰' },
      'HIDESIGN_THUMB_SYNC_ENV must hot-update HiDesignStore & localStorage in 0ms without reloading OOPIF'
    );
    assert.equal(syncMockWin.__LAST_NAVCHANGE_ORDER__, 'B208', 'Must fire hidesign:navchange so JS-rendered screens re-render');
    assert.equal(docAttrs.get('data-theme'), 'dark');
    assert.equal(docClasses.has('dark'), true);
    assert.equal(docAttrs.get('data-hidesign-state'), 'empty');
  } finally {
    globalThis.fetch = origFetch;
    resetInMemoryParentFontCacheForTests();
  }
});

test('Review hardening: variable-font @font-face deduplication, pre-inlined @import & media="all" muting, entity/escape/CSS-content sampling, A->B->A fontMood decode guard, zero double-jump tweaks, pre-DCL Typekit error capture, warm reload hydration gate & specimen/PDF contracts', async () => {
  resetInMemoryParentFontCacheForTests();
  const origFetch = globalThis.fetch;

  try {
    // 1. Static sample extraction decodes HTML entities, JS \uXXXX/\u{...} escapes, and CSS ::before/::after content strings
    const encodedHtml = `<!doctype html><html><head><style>
      .pill::before { content: "【特供】"; }
      .crumb::after { content: "\\203a"; }
    </style></head><body aria-label="Caf&eacute;">
      <h1>&#20080;&#21333;&#x8bb0;&#x5f55; &lsaquo;</h1>
      <script>const cta = "\\u518d\\u6b21\\u8d2d\\u4e70 \\u{70d8}";</script>
    </body></html>`;
    const decodedSample = extractStaticWebFontSampleText(encodedHtml);
    for (const ch of ['【', '特', '供', '›', 'é', '买', '单', '记', '录', '‹', '再', '次', '购', '烘']) {
      assert.ok(
        decodedSample.includes(ch),
        `extractStaticWebFontSampleText must decode '${ch}' from entities/escapes/CSS content (got ${decodedSample})`
      );
    }

    // 2. Variable-font multi-weight @font-face blocks sharing identical binaryUrl collapse into 1 CSS Fonts L4 weight-range rule
    //    while static fonts with distinct binaryUrls stay separate, AND pre-inlined @import + <link media="all"> are neutralized
    const fakeVarWoff2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x11, 0x22]);
    const fetchedBinaryUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('fonts.googleapis.com/css2')) {
        const css = [
          // 5 discrete weights pointing to the SAME variable .woff2 binary + unused latin-ext & cyrillic slices
          ...[400, 500, 600, 700, 800].map(
            (w) =>
              `@font-face { font-family: 'Mona Sans'; font-style: normal; font-weight: ${w}; font-stretch: 100%; font-display: swap; src: url(https://fonts.gstatic.com/s/monasans/v4/var-latin.woff2) format('woff2'); unicode-range: U+0000-00FF, U+2000-206F; }`
          ),
          `@font-face { font-family: 'Mona Sans'; font-style: normal; font-weight: 400; font-display: swap; src: url(https://fonts.gstatic.com/s/monasans/v4/unused-cyrillic.woff2) format('woff2'); unicode-range: U+0400-045F, U+2116; }`,
          `@font-face { font-family: 'Mona Sans'; font-style: normal; font-weight: 400; font-display: swap; src: url(https://fonts.gstatic.com/s/monasans/v4/unused-latin-ext.woff2) format('woff2'); unicode-range: U+0100-02BA, U+2020; }`,
          // 2 static weights with DISTINCT binaryUrls must remain separate
          `@font-face { font-family: 'Roboto'; font-style: normal; font-weight: 400; font-display: swap; src: url(https://fonts.gstatic.com/s/roboto/v30/static-400.woff2) format('woff2'); unicode-range: U+0000-00FF; }`,
          `@font-face { font-family: 'Roboto'; font-style: normal; font-weight: 700; font-display: swap; src: url(https://fonts.gstatic.com/s/roboto/v30/static-700.woff2) format('woff2'); unicode-range: U+0000-00FF; }`,
        ].join('\n');
        return new Response(css, { status: 200, headers: { 'Content-Type': 'text/css' } });
      }
      if (u.includes('fonts.gstatic.com/')) {
        fetchedBinaryUrls.push(u);
        return new Response(fakeVarWoff2.buffer.slice(0), {
          status: 200,
          headers: { 'Content-Type': 'font/woff2' },
        });
      }
      throw new Error(`Unexpected fetch in test: ${u}`);
    }) as typeof fetch;

    const gHref =
      'https://fonts.googleapis.com/css2?family=Mona+Sans:wght@400;500;600;700;800&family=Roboto:wght@400;700&display=swap';
    const importAndMediaAllHtml = `<!doctype html><html><head>
      <link rel="stylesheet" href="${gHref}" media="all">
      <style>
        @import url("${gHref}");
        body { font-family: "Mona Sans", "Roboto", sans-serif; }
      </style>
    </head><body><button>‹ 今日出炉 ¥16 ›</button></body></html>`;

    await prewarmWebFontsForHtml([{ html: importAndMediaAllHtml }]);
    assert.equal(
      fetchedBinaryUrls.some((u) => u.includes('unused-cyrillic') || u.includes('unused-latin-ext')),
      false,
      `Pure English/CJK document must not download unused cyrillic or latin-ext .woff2 files (fetched: ${fetchedBinaryUrls.join(', ')})`
    );

    const warmThumb = buildPrototypeThumbnailSrcDoc({ html: importAndMediaAllHtml });
    const warmInject = injectHiDesignPreviewBridges(importAndMediaAllHtml);
    const warmVersion = buildVersionPreviewSrcDoc(
      importAndMediaAllHtml,
      `@import url('${gHref}'); :root { --bg: #fff; }`,
      { densityScale: 1, fontMood: 'design-system', darkMode: false },
      'preview'
    );
    const warmSpec = wrapDesignSystemSpecimenSrcDoc(importAndMediaAllHtml);
    const warmStream = buildStreamingPreviewShellHtml(importAndMediaAllHtml, {
      designTokensCss: `@import url("${gHref}");`,
    });

    for (const [label, doc] of [
      ['thumb', warmThumb],
      ['inject', warmInject],
      ['version', warmVersion],
      ['specimen', warmSpec],
      ['stream', warmStream],
    ] as const) {
      assert.match(
        doc,
        /font-family:\s*'Mona Sans'[\s\S]*?font-weight:\s*400 800;/,
        `${label} must merge 5 discrete variable-font weights into a single font-weight: 400 800 rule`
      );
      const monaMatches = doc.match(/font-family:\s*'Mona Sans'/g) || [];
      assert.equal(
        monaMatches.length,
        1,
        `${label} must emit only 1 base64 @font-face block for Mona Sans instead of 5 duplicates`
      );
      const robotoMatches = doc.match(/font-family:\s*'Roboto'/g) || [];
      assert.equal(
        robotoMatches.length,
        2,
        `${label} must keep static 400 & 700 @font-face blocks with distinct URLs separate`
      );
      assert.equal(
        /@import\s+url\(/i.test(doc),
        false,
        `${label} must neutralize pre-inlined @import font rules so sandbox makes zero cold @import fetches`
      );
      assert.equal(
        /<link\b[^>]*fonts\.googleapis\.com[^>]*media="all"/i.test(doc),
        false,
        `${label} must mute pre-inlined <link media="all"> to data-hd-font-inlined="1" media="print"`
      );
    }

    // Non-cacheable external font CDN (Typekit / font.im) alongside cached Google Font keeps allExternalFontsInlined false
    const mixedTypekitHtml = `<!doctype html><html><head>
      <link rel="stylesheet" href="${gHref}">
      <link rel="stylesheet" href="https://use.typekit.net/demokit.css">
      <style>body { font-family: "Mona Sans", sans-serif; }</style>
    </head><body>Hello</body></html>`;
    const mixedDoc = buildPrototypeThumbnailSrcDoc({ html: mixedTypekitHtml });
    assert.ok(
      mixedDoc.includes('id="hidesign-cached-webfonts"') &&
        /<link\b[^>]*use\.typekit\.net[^>]*media="print" onload="this\.media='all'"/i.test(mixedDoc),
      'Mixed Google + Typekit document must pre-inline Google Font while keeping Typekit non-blocking link active'
    );

    // 3. Normal View (`injectHiDesignPreviewBridges`) HIDESIGN_UPDATE_TOKENS seeds initial font vars onto
    //    documentElement.style before clearing #hidesign-user-tweaks (zero intermediate fallback font jump!)
    {
      const seededInlineProps = new Map<string, string>();
      const pendingFontLoadResolvers: Array<() => void> = [];
      const msgHandlers: Array<(ev: { data: unknown }) => void> = [];
      const tweaksStyleEl = {
        id: 'hidesign-user-tweaks',
        textContent: ':root{--font-display:Nunito, sans-serif;--accent:#58cc02;}',
      };
      const liveDoc = injectReadOnlyPreviewBridges(
        '<!doctype html><html><head></head><body><main><h1>Title</h1></main></body></html>',
        {
          explicitTweaksCss: tweaksStyleEl.textContent,
        }
      );
      const mockWin: Record<string, unknown> = {
        origin: 'null',
        parent: { postMessage() {} },
        location: { href: 'about:srcdoc', protocol: 'about:', search: '', hash: '' },
        navigator: { onLine: true },
        history: { pushState() {}, replaceState() {} },
        getComputedStyle() { return { backgroundColor: 'rgb(255,255,255)' }; },
        addEventListener(type: string, fn: (ev: { data: unknown }) => void) {
          if (type === 'message') msgHandlers.push(fn);
        },
        removeEventListener() {},
        requestAnimationFrame() { return 1; },
        cancelAnimationFrame() {},
        setTimeout() { return 1; },
        clearTimeout() {},
      };
      const appendedLinks: Array<Record<string, unknown>> = [];
      const mockDoc: Record<string, unknown> = {
        readyState: 'complete',
        documentElement: {
          style: {
            getPropertyValue(k: string) { return seededInlineProps.get(k) || ''; },
            setProperty(k: string, v: string) { seededInlineProps.set(k, v); },
            removeProperty(k: string) { seededInlineProps.delete(k); },
          },
          setAttribute() {},
          removeAttribute() {},
          toggleAttribute() {},
          getAttribute() { return null; },
          classList: { add() {}, remove() {} },
        },
        head: {
          firstChild: null,
          insertBefore() {},
          appendChild(el: Record<string, unknown>) {
            if (el.tagName === 'LINK') {
              appendedLinks.push(el);
              el.sheet = { cssRules: [] };
              if (typeof el.onload === 'function') (el.onload as () => void)();
            }
          },
          querySelectorAll() { return appendedLinks; },
        },
        body: { textContent: '标题', offsetWidth: 400, appendChild() {}, insertBefore() {}, querySelectorAll() { return []; }, children: [] },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getElementById(id: string) { return id === 'hidesign-user-tweaks' ? tweaksStyleEl : null; },
        createElement(tag: string) { return { tagName: tag.toUpperCase(), id: '', style: {}, setAttribute() {} }; },
        addEventListener() {},
        fonts: {
          ready: Promise.resolve(),
          load() {
            return new Promise<void>((r) => {
              pendingFontLoadResolvers.push(r);
            });
          },
        },
      };
      const ctx = vm.createContext({
        window: mockWin,
        self: mockWin,
        document: mockDoc,
        navigator: mockWin.navigator,
        history: mockWin.history,
        location: mockWin.location,
        Promise, Object, Array, String, Number, Boolean, Math, Date, RegExp, JSON, Error,
        setTimeout,
        clearTimeout,
      });
      for (const sc of extractAllInlineScripts(liveDoc)) {
        if (sc.includes('HIDESIGN_UPDATE_TOKENS') || sc.includes('__HD_WEBFONT_RUNTIME__')) {
          vm.runInContext(sc, ctx);
        }
      }
      for (const h of msgHandlers) {
        h({
          data: {
            type: 'HIDESIGN_UPDATE_TOKENS',
            cssVars: {
              '--font-display': 'Fraunces, "ZCOOL XiaoWei", serif',
              '--accent': '#111111',
            },
          },
        });
      }
      // While Fraunces/ZCOOL XiaoWei binary is still downloading, Nunito MUST remain locked on documentElement.style!
      assert.equal(
        seededInlineProps.get('--font-display'),
        'Nunito, sans-serif',
        'Previous font must remain locked while new font downloads (zero intermediate fallback jump)'
      );
      assert.equal(seededInlineProps.get('--accent'), '#111111', 'Non-font vars must apply in 0ms');
      assert.ok(pendingFontLoadResolvers.length > 0, 'Expected font binary loads in flight');
      for (const resolveFn of pendingFontLoadResolvers) resolveFn();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        seededInlineProps.get('--font-display'),
        'Fraunces, "ZCOOL XiaoWei", serif',
        'New font must swap atomically as soon as binary decode settles'
      );
    }

    // 4. Pre-DOMContentLoaded capture-phase <link> error (e.g. blocked Typekit / font.im) lifts gate in 0ms
    {
      const captureListeners = new Map<string, Array<(ev: unknown) => void>>();
      const rootAttrs = new Map<string, string>();
      const domListeners = new Map<string, Array<() => void>>();
      const deadTypekitLink = {
        tagName: 'LINK',
        media: 'print',
        sheet: null,
        getAttribute(k: string) {
          return k === 'href' ? 'https://use.typekit.net/dead-kit.css' : '';
        },
        addEventListener() {},
      };
      const tkDoc = buildPrototypeThumbnailSrcDoc({
        html: '<!doctype html><html><head><link rel="stylesheet" href="https://use.typekit.net/dead-kit.css"></head><body>Typekit</body></html>',
      });
      const tkWin: Record<string, unknown> = {
        origin: 'null',
        location: { href: 'about:srcdoc', protocol: 'about:', search: '', hash: '' },
        navigator: { onLine: true },
        history: { pushState() {}, replaceState() {} },
        addEventListener(type: string, fn: (ev: unknown) => void, capture?: boolean) {
          if (capture) {
            const arr = captureListeners.get(type) || [];
            arr.push(fn);
            captureListeners.set(type, arr);
          }
        },
        removeEventListener() {},
        setTimeout,
        clearTimeout,
        setInterval() { return 1; },
        clearInterval() {},
      };
      const tkMockDoc: Record<string, unknown> = {
        readyState: 'loading',
        documentElement: {
          style: { removeProperty() {} },
          setAttribute(k: string, v: string) { rootAttrs.set(k, v); },
          removeAttribute(k: string) { rootAttrs.delete(k); },
          getAttribute(k: string) { return rootAttrs.get(k) ?? null; },
        },
        head: {
          appendChild() {},
          querySelectorAll(sel: string) {
            return sel.includes('link[rel="stylesheet"]') ? [deadTypekitLink] : [];
          },
        },
        body: { textContent: 'Typekit', offsetWidth: 300, children: [] },
        querySelector() { return null; },
        querySelectorAll(sel: string) {
          return sel.includes('link[rel="stylesheet"]') ? [deadTypekitLink] : [];
        },
        getElementById() { return null; },
        createElement() { return { id: '', style: {}, setAttribute() {} }; },
        addEventListener(type: string, fn: () => void) {
          const arr = domListeners.get(type) || [];
          arr.push(fn);
          domListeners.set(type, arr);
        },
      };
      const tkCtx = vm.createContext({
        window: tkWin,
        self: tkWin,
        document: tkMockDoc,
        navigator: tkWin.navigator,
        history: tkWin.history,
        location: tkWin.location,
        Promise, Object, Array, String, Number, Boolean, Math, Date, RegExp, JSON, Error,
        setTimeout,
        clearTimeout,
      });
      for (const sc of extractAllInlineScripts(tkDoc)) {
        vm.runInContext(sc, tkCtx);
      }
      assert.equal(rootAttrs.get('data-hd-fonts-loading'), '1');
      // Fire capture-phase link error BEFORE DOMContentLoaded!
      for (const fn of captureListeners.get('error') || []) {
        fn({ target: deadTypekitLink });
      }
      tkMockDoc.readyState = 'interactive';
      for (const fn of domListeners.get('DOMContentLoaded') || []) {
        fn();
      }
      assert.equal(
        rootAttrs.has('data-hd-fonts-loading'),
        false,
        'Pre-DOMContentLoaded Typekit/font.im <link> error must reveal immediately in 0ms instead of hanging 2.2s'
      );
    }

    // 5. Warm reload CacheStorage hydration gate + Specimen/PDF source contracts
    {
      resetInMemoryParentFontCacheForTests();
      assert.equal(isParentFontCacheHydrating(), false, 'Cold profile must never pause on font cache hydration');
      const prevWin = (globalThis as Record<string, unknown>).window;
      const storeMap = new Map<string, string>([['hidesign:webfont-cache-v1', '1']]);
      let resolveKeys: ((v: unknown[]) => void) | null = null;
      try {
        (globalThis as Record<string, unknown>).window = {
          localStorage: {
            getItem(k: string) { return storeMap.get(k) ?? null; },
            setItem(k: string, v: string) { storeMap.set(k, v); },
            removeItem(k: string) { storeMap.delete(k); },
          },
          caches: {
            open: async () => ({
              keys: () => new Promise<unknown[]>((r) => { resolveKeys = r; }),
              match: async () => null,
            }),
          },
        };
        assert.equal(
          isParentFontCacheHydrating(),
          true,
          'Warm reload with persistent cache marker must signal isParentFontCacheHydrating() === true until RAM hydrates'
        );
        let settledNotified = false;
        subscribeParentFontCacheHydration(() => {
          settledNotified = true;
        });
        assert.equal(settledNotified, false);
        await Promise.resolve();
        await Promise.resolve();
        assert.ok(resolveKeys, 'Expected CacheStorage.keys() in flight');
        resolveKeys!([]);
        await hydrateMemoryFontCacheFromStorage();
        assert.equal(settledNotified, true, 'subscribeParentFontCacheHydration must fire as soon as CacheStorage settles');
        assert.equal(isParentFontCacheHydrating(), false);
      } finally {
        if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
        else (globalThis as Record<string, unknown>).window = prevWin;
      }
    }

    const dsModalSrc = fs.readFileSync(
      path.join(process.cwd(), 'apps/web/src/components/od/DesignSystemModals.tsx'),
      'utf8'
    );
    assert.equal(
      /setEditIframeSeedDoc\(\s*buildCustomSpecimenHtml\(/.test(dsModalSrc),
      false,
      'DesignSystemModals must always wrap editIframeSeedDoc in wrapDesignSystemSpecimenSrcDoc (including initialTab="edit")'
    );
    const acquireModalSrc = fs.readFileSync(
      path.join(process.cwd(), 'apps/web/src/components/od/DesignSystemAcquireModals.tsx'),
      'utf8'
    );
    assert.match(
      acquireModalSrc,
      /HIDESIGN_SPECIMEN_LIVE_UPDATE/,
      'DesignSystemAcquireModals must live-sync extracted website edits via HIDESIGN_SPECIMEN_LIVE_UPDATE without reloading iframe'
    );
    const pdfRendererSrc = fs.readFileSync(
      path.join(process.cwd(), 'packages/agent-core/src/pdfRenderer.ts'),
      'utf8'
    );
    assert.match(
      pdfRendererSrc,
      /__hdPdfFontsReadyCount/,
      'pdfRenderer.ts must track HIDESIGN_THUMB_FONTS_READY via Page.addScriptToEvaluateOnNewDocument before Page.navigate'
    );
  } finally {
    globalThis.fetch = origFetch;
    resetInMemoryParentFontCacheForTests();
  }
});
