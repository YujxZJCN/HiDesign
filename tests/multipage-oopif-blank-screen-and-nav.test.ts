import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import {
  injectHiDesignPreviewBridges,
  rewriteHtmlScriptsForSandboxLocation,
  rewriteInlineScriptForSandboxLocation,
  stampSourceIds,
} from '../packages/open-design-kit/src/edit-mode/inject.ts';
import { buildVersionPreviewSrcDoc } from '../apps/web/src/lib/versionPreviewDoc.ts';
import {
  buildInteractiveMultiPageBundleHtml,
  buildReactAppRouter,
  buildStandaloneInlinedHtml,
} from '../apps/web/src/lib/exporters.ts';
import { auditPrototypeHtml } from '../packages/agent-core/src/orchestrator.ts';
import {
  extractHtmlNavTargets,
  mergeAgentResultIntoLatestProject,
  resolveVersionPreviewTargetSnapshot,
  rewriteHtmlScreenLinks,
  scanPrototypeScreenLinks,
  type ArtifactVersionRecord,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';

function extractInlineScripts(html: string): string[] {
  return Array.from(html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)).map((m) => m[1]);
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Failed to allocate port')));
      }
    });
  });
}

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

class SimpleCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result);
      }
    });
    ws.addEventListener('close', () => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error('CDP WebSocket closed mid-command'));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP connect timeout')), 3000);
      const onOpen = () => {
        clearTimeout(t);
        ws.removeEventListener('error', onErr);
        resolve();
      };
      const onErr = () => {
        clearTimeout(t);
        ws.removeEventListener('open', onOpen);
        reject(new Error(`Failed to connect CDP WebSocket: ${wsUrl}`));
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onErr, { once: true });
    });
    return new SimpleCdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP timeout on ${method}`));
        }
      }, 4500);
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
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: unknown };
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

function decodePngPixels(base64Png: string): {
  width: number;
  height: number;
  nonWhiteRatio: number;
  exactNonWhiteRatio: number;
} {
  const buf = Buffer.from(base64Png, 'base64');
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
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

test('P0 Stage 3 warm iframe pool source invariants: reloadRev in <iframe key>, warmFilePaths convergence, Deck dirty-store guard, and active-only navParams sync', () => {
  const wsPath = path.join(
    process.cwd(),
    'apps/web/src/components/od/ProjectRightWorkspace.tsx'
  );
  const wsSrc = fs.readFileSync(wsPath, 'utf8');

  // 1a. warmSrcDocs exposes reloadRev and Stage 3 warm pool <iframe key> includes entry.reloadRev
  assert.ok(
    wsSrc.includes('const out: Record<string, { srcDoc: string; hash: string; reloadRev: number }> = {};'),
    'warmSrcDocs must expose reloadRev on every screen entry'
  );
  assert.ok(
    wsSrc.includes('key={`${project.id}::${fp}::${popstateEpoch}::${entry.reloadRev}`}'),
    'Stage 3 warm pool <iframe key> must include entry.reloadRev to prevent OOPIF 0x0 display:none->block layout deadlock'
  );

  // 1b & 1c. warmFilePaths convergence on stage/showCode/inspectMetaFile/deckMode/agentBusy/popstateEpoch + Deck dirty-store trap prevention
  assert.ok(
    wsSrc.includes("stage !== 'prototype' ||") &&
      wsSrc.includes('showCode ||') &&
      wsSrc.includes('Boolean(inspectMetaFile) ||') &&
      wsSrc.includes('agentBusy ||') &&
      wsSrc.includes('popstateChanged'),
    'warmFilePaths effect must converge to [activeFilePath] across stage/showCode/inspectMetaFile/agentBusy/popstateEpoch'
  );
  assert.ok(
    wsSrc.includes('if (deckMode) {\n        // Never mark a new Stage 3 cache entry as fresh while Deck is open\n        continue;\n      }'),
    'warmSrcDocs must never stamp a fresh storeRev cache entry while deckMode is open'
  );

  // 5a. syncIframeRuntime only sends HIDESIGN_NAV_PARAMS to the currently active screen
  assert.ok(
    wsSrc.includes('if (targetFp === s.activeFilePath) {\n      win.postMessage(\n        {\n          type: \'HIDESIGN_NAV_PARAMS\','),
    'syncIframeRuntime must guard HIDESIGN_NAV_PARAMS behind targetFp === s.activeFilePath'
  );

  // 5b. Same-page reload support in ProjectRightWorkspace and Public Share page
  assert.ok(
    wsSrc.includes('if (opts?.reload)') && wsSrc.includes('setNavEnvRev((r) => r + 1);'),
    'ProjectRightWorkspace requestSwitchScreenFile must increment reloadRev/navEnvRev on same-page reload'
  );
  const shareSrc = fs.readFileSync(
    path.join(process.cwd(), 'apps/web/app/share/[slug]/page.tsx'),
    'utf8'
  );
  assert.ok(
    shareSrc.includes('if (forceReload || query !== prevQuery)') &&
      shareSrc.includes('setShareEnvRev((r) => r + 1)'),
    'Public Share page must increment shareEnvRev on same-page reload'
  );
});

test('P1 [data-nav-target] inherits ?query and #hash from same-target <a href> across inject.ts, versionPreviewDoc.ts, and exporters.ts (with stopImmediatePropagation)', () => {
  // 1. inject.ts VM verification
  const html = `<!doctype html><html><body>
    <a id="sameTarget" href="rules.html?tier=2#faq" data-nav-target="rules.html">Rules</a>
    <a id="nestedWrap" href="subscription.html?lot=guji"><span id="nestedSpan" data-nav-target="subscription.html">Subscribe</span></a>
    <a id="explicitQuery" href="rules.html?tier=1#section2" data-nav-target="rules.html?tier=9">Override</a>
    <a id="diffTarget" href="other.html?leak=1"><button id="diffBtn" data-nav-target="checkout.html">Checkout</button></a>
  </body></html>`;
  const wsDoc = injectHiDesignPreviewBridges(html, { filePath: 'index.html' });
  const scripts = extractInlineScripts(wsDoc);

  const makeMockAnchorTree = () => {
    const sameTarget: Record<string, any> = {
      tagName: 'A',
      getAttribute(k: string) {
        if (k === 'href') return 'rules.html?tier=2#faq';
        if (k === 'data-nav-target') return 'rules.html';
        return null;
      },
      closest(sel: string) {
        if (sel === '[data-nav-target]' || sel === 'a[href]') return sameTarget;
        return null;
      },
    };
    const nestedWrap: Record<string, any> = {
      tagName: 'A',
      getAttribute(k: string) {
        if (k === 'href') return 'subscription.html?lot=guji';
        return null;
      },
      closest(sel: string) {
        if (sel === 'a[href]') return nestedWrap;
        return null;
      },
    };
    const nestedSpan: Record<string, any> = {
      tagName: 'SPAN',
      getAttribute(k: string) {
        if (k === 'data-nav-target') return 'subscription.html';
        return null;
      },
      closest(sel: string) {
        if (sel === '[data-nav-target]') return nestedSpan;
        if (sel === 'a[href]') return nestedWrap;
        return null;
      },
    };
    const explicitQuery: Record<string, any> = {
      tagName: 'A',
      getAttribute(k: string) {
        if (k === 'href') return 'rules.html?tier=1#section2';
        if (k === 'data-nav-target') return 'rules.html?tier=9';
        return null;
      },
      closest(sel: string) {
        if (sel === '[data-nav-target]' || sel === 'a[href]') return explicitQuery;
        return null;
      },
    };
    const diffOuter: Record<string, any> = {
      tagName: 'A',
      getAttribute(k: string) {
        if (k === 'href') return 'other.html?leak=1';
        return null;
      },
      closest(sel: string) {
        if (sel === 'a[href]') return diffOuter;
        return null;
      },
    };
    const diffBtn: Record<string, any> = {
      tagName: 'BUTTON',
      getAttribute(k: string) {
        if (k === 'data-nav-target') return 'checkout.html';
        return null;
      },
      closest(sel: string) {
        if (sel === '[data-nav-target]') return diffBtn;
        if (sel === 'a[href]') return diffOuter;
        return null;
      },
    };
    return { sameTarget, nestedSpan, explicitQuery, diffBtn };
  };

  // Run inject.ts runtime
  const postedWs: Array<Record<string, any>> = [];
  const wsClickCaptures: Array<(e: any) => void> = [];
  const docEl = {
    clientWidth: 430,
    clientHeight: 860,
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, contains() { return false; } },
    getAttribute(k: string) { return k === 'data-hidesign-state' ? 'populated' : null; },
    setAttribute() {},
    removeAttribute() {},
    toggleAttribute() {},
    addEventListener() {},
  };
  const mockWinWs: Record<string, any> = {
    innerWidth: 430,
    innerHeight: 860,
    history: { pushState() {}, replaceState() {} },
    parent: { postMessage(msg: Record<string, any>) { postedWs.push(msg); } },
    CustomEvent: class { type: string; detail: unknown; constructor(t: string, i?: { detail?: unknown }) { this.type = t; this.detail = i?.detail; } },
    dispatchEvent() {},
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    addEventListener() {},
    removeEventListener() {},
  };
  const mockDocWs: Record<string, any> = {
    readyState: 'complete',
    documentElement: docEl,
    body: { firstElementChild: null, children: [], appendChild() {} },
    getElementById() { return null; },
    createElement() { return { style: {}, setAttribute() {} }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type: string, fn: (e: any) => void, opts?: any) {
      if (type === 'click' && (opts === true || opts?.capture)) wsClickCaptures.push(fn);
    },
    removeEventListener() {},
  };
  const wsCtx = vm.createContext({
    window: mockWinWs,
    document: mockDocWs,
    history: mockWinWs.history,
    WeakMap, Math, Date, String, Number, Boolean, Array, Object, RegExp, JSON, Error,
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
  });
  for (const sc of scripts) vm.runInContext(sc, wsCtx);

  const nodes = makeMockAnchorTree();
  const fireClick = (listeners: Array<(e: any) => void>, target: any) => {
    let stoppedImmediate = false;
    const ev = {
      target,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      stopImmediatePropagation() { stoppedImmediate = true; },
    };
    for (const fn of listeners) {
      if (stoppedImmediate) break;
      fn(ev);
    }
    return { stoppedImmediate, defaultPrevented: ev.defaultPrevented };
  };

  fireClick(wsClickCaptures, nodes.sameTarget);
  fireClick(wsClickCaptures, nodes.nestedSpan);
  fireClick(wsClickCaptures, nodes.explicitQuery);
  fireClick(wsClickCaptures, nodes.diffBtn);

  const navMsgs = postedWs.filter((m) => m.type === 'HIDESIGN_NAVIGATE');
  assert.equal(navMsgs.length, 4);
  assert.deepEqual(
    { s: navMsgs[0].targetScreen, q: navMsgs[0].query, h: navMsgs[0].hash },
    { s: 'rules.html', q: '?tier=2', h: '#faq' }
  );
  assert.deepEqual(
    { s: navMsgs[1].targetScreen, q: navMsgs[1].query, h: navMsgs[1].hash },
    { s: 'subscription.html', q: '?lot=guji', h: '' }
  );
  assert.deepEqual(
    { s: navMsgs[2].targetScreen, q: navMsgs[2].query, h: navMsgs[2].hash },
    { s: 'rules.html', q: '?tier=9', h: '#section2' }
  );
  assert.deepEqual(
    { s: navMsgs[3].targetScreen, q: navMsgs[3].query, h: navMsgs[3].hash },
    { s: 'checkout.html', q: '', h: '' }
  );

  // 2. versionPreviewDoc.ts VM verification
  const vdDoc = buildVersionPreviewSrcDoc(
    html,
    '',
    { densityScale: 1, fontMood: 'design-system', darkMode: false },
    'preview',
    { filePath: 'index.html' }
  );
  const postedVd: Array<Record<string, any>> = [];
  const vdClickCaptures: Array<(e: any) => void> = [];
  const mockWinVd: Record<string, any> = {
    history: { pushState() {}, replaceState() {} },
    parent: { postMessage(msg: Record<string, any>) { postedVd.push(msg); } },
    getComputedStyle() { return {}; },
    addEventListener() {},
  };
  const mockDocVd: Record<string, any> = {
    readyState: 'complete',
    documentElement: docEl,
    body: { firstElementChild: null, children: [], appendChild() {} },
    getElementById() { return null; },
    createElement() { return { style: {}, setAttribute() {} }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type: string, fn: (e: any) => void, opts?: any) {
      if (type === 'click' && (opts === true || opts?.capture)) vdClickCaptures.push(fn);
    },
  };
  const vdCtx = vm.createContext({
    window: mockWinVd,
    document: mockDocVd,
    history: mockWinVd.history,
    Math, Date, String, Number, Boolean, Array, Object, RegExp, JSON, Error,
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
  });
  for (const sc of extractInlineScripts(vdDoc)) vm.runInContext(sc, vdCtx);

  fireClick(vdClickCaptures, nodes.sameTarget);
  fireClick(vdClickCaptures, nodes.nestedSpan);
  const vdNavs = postedVd.filter((m) => m.type === 'HIDESIGN_VDIFF_NAVIGATE');
  assert.equal(vdNavs.length, 2);
  assert.equal(vdNavs[0].query, '?tier=2');
  assert.equal(vdNavs[0].hash, '#faq');
  assert.equal(vdNavs[1].query, '?lot=guji');

  // 3. exporters.ts standalone offline nav VM verification (+ stopImmediatePropagation + static asset filter + HiDesignStore.remove/set undefined)
  const standaloneDoc = buildStandaloneInlinedHtml(html, '', {
    densityScale: 1,
    fontMood: 'design-system',
    darkMode: false,
  });
  const expClicks: Array<(e: any) => void> = [];
  const mockWinExp: Record<string, any> = {
    location: { href: 'index.html', pathname: '/index.html', search: '', hash: '' },
    history: { pushState() {}, replaceState() {}, back() {}, forward() {} },
  };
  const mockDocExp: Record<string, any> = {
    addEventListener(type: string, fn: (e: any) => void, capture?: boolean) {
      if (type === 'click' && capture) expClicks.push(fn);
    },
  };
  const expCtx = vm.createContext({
    window: mockWinExp,
    document: mockDocExp,
    history: mockWinExp.history,
    URLSearchParams,
    Math, Date, String, Number, Boolean, Array, Object, RegExp, JSON, Error,
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
  });
  for (const sc of extractInlineScripts(standaloneDoc)) vm.runInContext(sc, expCtx);

  let bubbleRan = false;
  expClicks.push(() => {
    bubbleRan = true;
  });
  const resExp = fireClick(expClicks, nodes.sameTarget);
  assert.equal(resExp.stoppedImmediate, true, 'exporters.ts must call stopImmediatePropagation() on [data-nav-target]');
  assert.equal(bubbleRan, false);
  assert.equal(mockWinExp.location.href, './rules.html?tier=2#faq');

  // Static asset suffix filter & HiDesignStore.remove / set(k, undefined) in exporters.ts
  assert.equal(mockWinExp.HiDesignNav.go('./tokens.css'), false, 'static .css asset must not become ./tokens.css.html');
  assert.equal(mockWinExp.HiDesignNav.go('manual.pdf'), false, 'static .pdf asset must not become ./manual.pdf.html');
  mockWinExp.HiDesignStore.set('cart', { count: 2 });
  assert.deepEqual(mockWinExp.HiDesignStore.get('cart'), { count: 2 });
  mockWinExp.HiDesignStore.remove('cart');
  assert.equal(mockWinExp.HiDesignStore.get('cart', 'EMPTY'), 'EMPTY');
  mockWinExp.HiDesignStore.set('coupon', 'SAVE10');
  mockWinExp.HiDesignStore.set('coupon', undefined);
  assert.equal(mockWinExp.HiDesignStore.get('coupon', 'NONE'), 'NONE');
});

test('P1 location sandbox proxy rewriter & auditPrototypeHtml cover document.location, optional chaining, bare location =, origin/host/protocol/port/toString, and inline on* attributes without false positives', () => {
  // 1. Rewriter coverage & local binding/property preservation
  const complexJs = [
    `const order = { location: "A1自提柜" };`,
    `order.location = "B2自提柜";`,
    `let a = 1, location = "门店";`,
    `location = "街口";`,
    `function withDefault(location = "默认") { location = "修改"; return location; }`,
    `const arrowDef = (location = "箭头默认") => { location = "箭头内"; return location; };`,
    `const { location: locAlias = "解构" } = order;`,
    `class Locker { location = "C3"; }`,
  ].join('\n');
  const untouchedLocals = rewriteInlineScriptForSandboxLocation(complexJs);
  assert.equal(
    untouchedLocals.includes('__hdLocationProxy'),
    false,
    'Local declarations, parameter defaults, local reassignments, class fields, and object properties must never be rewritten'
  );

  const globalNavJs = [
    `const x = 42`,
    `location = "pickup.html?code=628419"`,
    `document.location.href = "checkout.html";`,
    `window?.location?.assign("history.html");`,
    `document?.location?.replace("index.html");`,
    `const u = new URL("detail.html", location.origin).toString();`,
    `const info = [location.protocol, location.host, location.hostname, location.port, location.toString()];`,
  ].join('\n');
  const rewrittenGlobals = rewriteInlineScriptForSandboxLocation(globalNavJs);
  assert.ok(rewrittenGlobals.includes('window.__hdLocationProxy = "pickup.html?code=628419"'));
  assert.ok(rewrittenGlobals.includes('window.__hdLocationProxy.href = "checkout.html"'));
  assert.ok(rewrittenGlobals.includes('window.__hdLocationProxy?.assign("history.html")'));
  assert.ok(rewrittenGlobals.includes('window.__hdLocationProxy?.replace("index.html")'));
  assert.ok(rewrittenGlobals.includes('location===window.location?window.__hdLocationProxy:location).origin'));
  assert.ok(rewrittenGlobals.includes('location===window.location?window.__hdLocationProxy:location).toString()'));

  // Inline on* HTML attributes with entities
  const htmlWithInlineHandlers = `<!doctype html><html><body>
    <button id="b1" onclick="location.href='checkout.html?a=1&amp;b=2'">A</button>
    <button id="b2" onclick="location='pickup.html'">B</button>
    <button id="b3" onclick="const order={}; order.location='A1'">C</button>
  </body></html>`;
  const rewrittenHtml = rewriteHtmlScriptsForSandboxLocation(htmlWithInlineHandlers);
  assert.ok(
    rewrittenHtml.includes('__hdLocationProxy') && rewrittenHtml.includes('checkout.html?a=1&amp;b=2'),
    'HTML onclick location.href must be rewritten with preserved HTML attribute entities'
  );
  assert.ok(
    rewrittenHtml.includes(`onclick="window.__hdLocationProxy='pickup.html'"`),
    'HTML onclick bare location = must rewrite to window.__hdLocationProxy'
  );
  assert.ok(
    rewrittenHtml.includes(`onclick="const order={}; order.location='A1'"`),
    'HTML onclick order.location property assignment must stay untouched'
  );

  // 2. auditPrototypeHtml: zero false-positives on business properties / local variables, strict detection on real escapes & inline on*
  const safeBusinessHtml = `<!doctype html><html><body>
    <button type="button" onclick="const o = {}; o.location = 'A1自提柜';">取件</button>
    <script>
      const order = { location: "A1自提柜" };
      order.location = "B2自提柜";
      let location = "三里屯门店";
      location = "国贸门店";
      function formatPickup(location = "总店") {
        location = location.trim();
        return location;
      }
      const { location: pickupSpot = "默认点" } = order;
      const hashOnly = () => { window.location.hash = "#step2"; };
    </script>
  </body></html>`;
  const safeAudit = auditPrototypeHtml(safeBusinessHtml, ['index.html']);
  assert.equal(
    safeAudit.syntaxError,
    undefined,
    `Safe business order.location / local let location must not trigger auditPrototypeHtml false positive (got ${safeAudit.syntaxError})`
  );

  const forbiddenCases = [
    `<script>location = "checkout.html";</script>`,
    `<script>location.search = "?tab=2";</script>`,
    `<script>document.location.href = "checkout.html";</script>`,
    `<script>window?.location?.replace("checkout.html");</script>`,
    `<button onclick="location.href='checkout.html'">Go</button>`,
    `<select onchange="location.search='?sort='+this.value"></select>`,
    `<button onclick="document.location='pickup.html'">Pickup</button>`,
  ];
  for (const snippet of forbiddenCases) {
    const res = auditPrototypeHtml(`<!doctype html><html><body>${snippet}</body></html>`, ['index.html']);
    assert.ok(
      res.syntaxError && /forbidden location navigation/i.test(res.syntaxError),
      `Expected auditPrototypeHtml to block forbidden location navigation in: ${snippet}`
    );
  }
});

test('P1/P2 sandbox history.back/forward/go shim, hidesign:navchange + navparams dual event, location.reload(), link scan/rename, and Version Studio branch fallback', () => {
  const doc = injectHiDesignPreviewBridges('<!doctype html><html><body></body></html>', {
    filePath: 'pickup.html',
    initialQuery: '?code=628419',
  });
  const posted: Array<Record<string, any>> = [];
  const dispatchedEvents: Array<{ type: string; detail: any }> = [];
  const winMsgListeners: Array<(ev: any) => void> = [];

  const mockWin: Record<string, any> = {
    innerWidth: 430,
    innerHeight: 860,
    history: {
      pushState() {},
      replaceState() {},
      back() { throw new Error('HOST_HISTORY_BACK_POLLUTED'); },
      forward() { throw new Error('HOST_HISTORY_FORWARD_POLLUTED'); },
      go() { throw new Error('HOST_HISTORY_GO_POLLUTED'); },
    },
    parent: { postMessage(msg: Record<string, any>) { posted.push(msg); } },
    CustomEvent: class {
      type: string;
      detail: any;
      constructor(t: string, init?: { detail?: any }) {
        this.type = t;
        this.detail = init?.detail;
      }
    },
    dispatchEvent(ev: { type: string; detail: any }) {
      dispatchedEvents.push(ev);
    },
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    addEventListener(type: string, fn: (ev: any) => void) {
      if (type === 'message') winMsgListeners.push(fn);
    },
    removeEventListener() {},
  };
  const mockDoc: Record<string, any> = {
    readyState: 'complete',
    documentElement: {
      clientWidth: 430,
      clientHeight: 860,
      style: { setProperty() {}, removeProperty() {} },
      classList: { add() {}, remove() {}, contains() { return false; } },
      getAttribute(k: string) { return k === 'data-hidesign-state' ? 'populated' : null; },
      setAttribute() {},
      removeAttribute() {},
      toggleAttribute() {},
      addEventListener() {},
    },
    body: { firstElementChild: null, children: [], appendChild() {} },
    getElementById() { return null; },
    createElement() { return { style: {}, setAttribute() {} }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
  };
  const ctx = vm.createContext({
    window: mockWin,
    document: mockDoc,
    history: mockWin.history,
    WeakMap, Math, Date, String, Number, Boolean, Array, Object, RegExp, JSON, Error,
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
  });
  for (const sc of extractInlineScripts(doc)) vm.runInContext(sc, ctx);

  // history.back / forward / go(-1) / go(1) / go(0) never invoke native host session history!
  vm.runInContext(
    `window.history.back(); window.history.forward(); window.history.go(-2); window.history.go(1); window.history.go(0);`,
    ctx
  );
  const histMsgs = posted.filter((m) => m.type === 'HIDESIGN_HISTORY_NAV');
  assert.deepEqual(
    histMsgs.map((m) => m.direction),
    ['back', 'forward', 'back', 'forward']
  );
  const reloadMsgs = posted.filter((m) => m.type === 'HIDESIGN_NAVIGATE' && m.reload === true);
  assert.equal(reloadMsgs.length, 1);
  assert.equal(reloadMsgs[0].targetScreen, 'pickup.html');
  assert.equal(reloadMsgs[0].query, '?code=628419');

  // HIDESIGN_NAV_PARAMS dispatches BOTH hidesign:navchange and hidesign:navparams
  for (const fn of winMsgListeners) {
    fn({ data: { type: 'HIDESIGN_NAV_PARAMS', query: '?code=999111', hash: '#qr' } });
  }
  const navChangeEv = dispatchedEvents.find((e) => e.type === 'hidesign:navchange');
  const navParamsEv = dispatchedEvents.find((e) => e.type === 'hidesign:navparams');
  assert.ok(navChangeEv, 'HIDESIGN_NAV_PARAMS must dispatch hidesign:navchange');
  assert.ok(navParamsEv, 'HIDESIGN_NAV_PARAMS must dispatch hidesign:navparams');
  assert.equal(navChangeEv?.detail?.params?.code, '999111');
  assert.equal(navParamsEv?.detail?.hash, '#qr');

  // scanPrototypeScreenLinks & rewriteHtmlScreenLinks cover <form action>, formaction, and HiDesignNav.go
  const files = {
    'index.html': `<!doctype html><html><body>
      <form action="./search.html?src=top" method="get"><button formaction="checkout.html?fast=1">Fast</button></form>
      <script>
        window.HiDesignNav.go('pickup.html', { code: '628419' });
        window.HiDesignNav?.go?.(\`missing-page.html?id=\${1}\`);
      </script>
    </body></html>`,
    'search.html': '<!doctype html><html><body>Search</body></html>',
    'checkout.html': '<!doctype html><html><body>Checkout</body></html>',
    'pickup.html': '<!doctype html><html><body>Pickup</body></html>',
  };
  const scan = scanPrototypeScreenLinks(files);
  assert.deepEqual(
    scan.outgoingByFile['index.html'].sort(),
    ['checkout.html', 'missing-page.html', 'pickup.html', 'search.html']
  );
  assert.equal(scan.brokenLinks.length, 1);
  assert.equal(scan.brokenLinks[0].targetFilePath, 'missing-page.html');
  assert.equal(scan.brokenLinks[0].source, 'hidesign-nav-go');

  const auditMissing = auditPrototypeHtml(files['index.html'], ['index.html', 'search.html']);
  assert.ok(
    auditMissing.warnings.some(
      (w) =>
        w.includes('checkout.html') &&
        w.includes('pickup.html') &&
        w.includes('missing-page.html')
    ),
    'auditPrototypeHtml must report missing screens from form action, formaction, and HiDesignNav.go'
  );

  const renamedSearch = rewriteHtmlScreenLinks(files['index.html'], 'search.html', 'discover.html');
  assert.equal(renamedSearch.count, 1);
  assert.ok(renamedSearch.html.includes('action="./discover.html?src=top"'));

  const renamedPickup = rewriteHtmlScreenLinks(files['index.html'], 'pickup.html', 'voucher.html');
  assert.equal(renamedPickup.count, 1);
  assert.ok(renamedPickup.html.includes("HiDesignNav.go('voucher.html'"));

  const renamedMissing = rewriteHtmlScreenLinks(files['index.html'], 'missing-page.html', 'detail.html');
  assert.equal(renamedMissing.count, 1);
  assert.ok(renamedMissing.html.includes('HiDesignNav?.go?.(`detail.html?id=${1}`)'));

  // exporters.ts: React AppRouter static asset filter & interactive bundle source check + path normalization
  const dummyProj = {
    id: 'p1',
    slug: 'demo',
    name: 'Demo',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    files: { 'index.html': '<h1>Hi</h1>', 'pickup.html': '<h1>Pickup</h1>' },
    productGraph: {
      brief: '',
      tensions: [],
      genuiSurfaces: [],
      designSystemSlug: 'linear',
      screens: [],
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
    },
    sketchSceneJson: '',
    messages: [],
    critiques: [],
    comments: [],
    versions: [],
    createdAt: '',
    updatedAt: '',
  } as unknown as ProjectRecord;
  const appRouterCode = buildReactAppRouter(dummyProj);
  assert.ok(appRouterCode.includes('if (/\\.[a-z0-9]{1,8}$/i.test(cleaned)) return null;'));
  const bundleHtml = buildInteractiveMultiPageBundleHtml(dummyProj, '');
  assert.ok(bundleHtml.includes('if (frame.contentWindow && ev.source !== frame.contentWindow) return;'));
  assert.ok(bundleHtml.includes('function normalizeBundleTarget(raw)'));
  const bundleJsScripts = Array.from(
    bundleHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)
  )
    .filter((m) => !/\btype\s*=\s*["']application\/json["']/i.test(m[1]))
    .map((m) => m[2]);
  assert.ok(bundleJsScripts.length >= 1);
  for (const sc of bundleJsScripts) {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    assert.doesNotThrow(() => new Function(sc), 'Bundle shell inline JS script must parse cleanly');
  }

  // VersionTreeModal branch-aware fallback without groupId
  const mockVersions: Array<Pick<ArtifactVersionRecord, 'id' | 'kind' | 'filePath' | 'branchName' | 'groupId'>> = [
    { id: 'v1', kind: 'prototype_html', filePath: 'index.html', branchName: 'compact-barista' },
    { id: 'v2', kind: 'prototype_html', filePath: 'pickup.html', branchName: 'compact-barista' },
    { id: 'v3', kind: 'prototype_html', filePath: 'pickup.html', branchName: 'main' },
    { id: 'v4', kind: 'prototype_html', filePath: 'pickup.html', branchName: 'backup' },
  ];
  const resolvedBranch = resolveVersionPreviewTargetSnapshot(
    mockVersions,
    mockVersions[0],
    [],
    './pickup.html'
  );
  assert.equal(
    resolvedBranch.resolved?.id,
    'v2',
    'Without groupId, cross-page Version Studio navigation must prefer the snapshot on selectedVer.branchName'
  );

  // mergeAgentResultIntoLatestProject propagates end-of-run entry-screen focus shift even when all files were already emitted in earlier stream steps
  const stepBaseAfterHistory = {
    ...dummyProj,
    activeScreenFilePath: 'pickup.html',
  } as ProjectRecord;
  const finalEndOfRunResult = {
    ...dummyProj,
    activeScreenFilePath: 'index.html',
  } as ProjectRecord;
  const mergedLanded = mergeAgentResultIntoLatestProject(
    stepBaseAfterHistory,
    finalEndOfRunResult,
    'prototype',
    stepBaseAfterHistory
  );
  assert.equal(
    mergedLanded.activeScreenFilePath,
    'index.html',
    'End-of-run focusShifted to entry screen must propagate through mergeAgentResultIntoLatestProject'
  );
});

test('Review Round Hardening: ASI concise arrows, object/class arrow location=, nested & for-of destructuring, chained global location, tight/unquoted/entity on* handlers, dynamic template link guard, descendant <a href>, and Version Studio reload/history', () => {
  // 1. ASI concise arrow parameter `location` must NOT permanently shadow subsequent statements
  const asiConciseArrow = `const idLoc = location => location\nlocation = "detail.html"`;
  assert.equal(
    rewriteInlineScriptForSandboxLocation(asiConciseArrow),
    `const idLoc = location => location\nwindow.__hdLocationProxy = "detail.html"`
  );
  assert.ok(
    auditPrototypeHtml(`<!doctype html><html><body><script>${asiConciseArrow}</script></body></html>`, ['index.html', 'detail.html']).syntaxError,
    'auditPrototypeHtml must flag bare location = after ASI concise arrow'
  );

  // 2. Object literal concise arrow / value & class field arrow must be rewritten and audited, while preserving class field member `location = ...`
  const objAndClassJs = [
    `const actions = { go: () => location = "pickup.html", direct: ok && (location = "checkout.html") };`,
    `class CheckoutView { location = "A1自提柜"; handlePay = () => (location = "pickup.html"); }`,
  ].join('\n');
  const rewrittenObjClass = rewriteInlineScriptForSandboxLocation(objAndClassJs);
  assert.ok(rewrittenObjClass.includes('go: () => window.__hdLocationProxy = "pickup.html"'));
  assert.ok(rewrittenObjClass.includes('direct: ok && (window.__hdLocationProxy = "checkout.html")'));
  assert.ok(rewrittenObjClass.includes('class CheckoutView { location = "A1自提柜";'));
  assert.ok(rewrittenObjClass.includes('handlePay = () => (window.__hdLocationProxy = "pickup.html")'));
  assert.ok(
    auditPrototypeHtml(`<script>const actions = { go: () => location = "pickup.html" };</script>`, ['index.html']).syntaxError
  );
  assert.ok(
    auditPrototypeHtml(`<script>class CheckoutView { location = "A1"; pay = () => (location = "pickup.html"); }</script>`, ['index.html']).syntaxError
  );
  assert.equal(
    auditPrototypeHtml(`<script>class CheckoutView { a = 1\n location = "A1"\n b = 2 }</script>`, ['index.html']).syntaxError,
    undefined
  );

  // 3. Nested object & array destructuring + for-of destructuring must NOT corrupt targets, while default initializer expressions ARE rewritten
  const nestedDestructure = [
    `({ a: { location = "fallback" } } = obj);`,
    `let first; [first, [location = "home"]] = [[1, []]];`,
    `for ([location = "row-default"] of rows) {}`,
    `({ item = (location = "pickup.html") } = obj);`,
  ].join('\n');
  const rewrittenDestructure = rewriteInlineScriptForSandboxLocation(nestedDestructure);
  assert.ok(rewrittenDestructure.includes(`({ a: { location = "fallback" } } = obj);`));
  assert.ok(rewrittenDestructure.includes(`[first, [location = "home"]] = [[1, []]];`));
  assert.ok(rewrittenDestructure.includes(`for ([location = "row-default"] of rows) {}`));
  assert.ok(rewrittenDestructure.includes(`({ item = (window.__hdLocationProxy = "pickup.html") } = obj);`));
  assert.equal(
    auditPrototypeHtml(`<script>for ([location = "row-default"] of rows) {}</script>`, ['index.html']).syntaxError,
    undefined
  );

  // 4. Chained global qualifiers (window.document.location, globalThis.window?.document?.location, parent.location, top.location), ASI object + comma, and block close + regex with quote
  const trickyGlobals = [
    `window.document.location.href = "pickup.html";`,
    `globalThis.window?.document?.location?.assign("history.html");`,
    `parent.location = "checkout.html";`,
    `top.location.href = "index.html";`,
    `const cfg = { a: 1 }\nnoop(), location = "pickup.html"`,
    `if (ready) { boot(); }\n/a'b/.test(str); location = "history.html";`,
  ].join('\n');
  const rewrittenTricky = rewriteInlineScriptForSandboxLocation(trickyGlobals);
  assert.ok(!rewrittenTricky.includes('window.document.location'));
  assert.ok(rewrittenTricky.includes('noop(), window.__hdLocationProxy = "pickup.html"'));
  assert.ok(rewrittenTricky.includes(`/a'b/.test(str); window.__hdLocationProxy = "history.html";`));
  for (const line of [
    `window.document.location.href = "pickup.html";`,
    `const cfg = { a: 1 }\nnoop(), location = "pickup.html"`,
    `if (ready) { boot(); }\n/a'b/.test(str); location = "history.html";`,
  ]) {
    assert.ok(
      auditPrototypeHtml(`<script>${line}</script>`, ['index.html']).syntaxError,
      `Expected auditPrototypeHtml to block: ${line}`
    );
  }

  // 5. HTML inline on* attributes: tight zero-space attributes, unquoted HTML5 attributes, single-quoted nested double-quote entities, numeric entities, and non-event attribute isolation
  const trickyMarkup = `<!doctype html><html><body>
    <div id="doc" data-example='onclick="location.href=&quot;evil.html&quot;"'>Safe</div>
    <button class="cta"onclick='location.href="detail.html?x=1&amp;y=2"'>TightSingle</button>
    <button id="unq" onclick=location.reload()>Unquoted</button>
    <button id="num" onclick="location&#x3d;'pickup.html'">NumericEq</button>
  </body></html>`;
  const rewrittenMarkup = rewriteHtmlScriptsForSandboxLocation(trickyMarkup);
  assert.ok(
    rewrittenMarkup.includes(`data-example='onclick="location.href=&quot;evil.html&quot;"'`),
    'Non-event data-example attribute containing onclick=... text must never be mutated'
  );
  assert.ok(
    rewrittenMarkup.includes(`class="cta"onclick='(typeof __hdLocationProxy!=="undefined"&amp;&amp;location===window.location?window.__hdLocationProxy:location).href="detail.html?x=1&amp;y=2"'`),
    'Zero-whitespace single-quoted onclick with nested double quotes & &amp; must rewrite cleanly'
  );
  assert.ok(
    rewrittenMarkup.includes(`id="unq" onclick="(typeof __hdLocationProxy!==&quot;undefined&quot;&amp;&amp;location===window.location?window.__hdLocationProxy:location).reload()"`),
    'Unquoted HTML5 onclick=location.reload() must be rewritten and safely quoted'
  );
  assert.ok(
    rewrittenMarkup.includes(`id="num" onclick="window.__hdLocationProxy='pickup.html'"`),
    'Numeric HTML entity &#x3d; (=) inside onclick must decode and rewrite cleanly'
  );
  assert.equal(
    auditPrototypeHtml(`<!doctype html><html><body><div data-example='onclick="location.href=1"'></div></body></html>`, ['index.html']).syntaxError,
    undefined,
    'Non-event data-example attribute must not trigger false-positive audit error'
  );
  assert.ok(
    auditPrototypeHtml(`<!doctype html><html><body><button onclick=location.reload()>R</button></body></html>`, ['index.html']).syntaxError,
    'Unquoted onclick=location.reload() must be blocked by auditPrototypeHtml'
  );
  assert.ok(
    auditPrototypeHtml(`<!doctype html><html><body><button class="cta"onclick="location&#x3d;'pickup.html'">P</button></body></html>`, ['index.html']).syntaxError,
    'Zero-whitespace + numeric-entity onclick must be blocked by auditPrototypeHtml'
  );

  // 6. Dynamic filename template literal guard across scanPrototypeScreenLinks, rewriteHtmlScreenLinks, extractHtmlNavTargets, and auditPrototypeHtml
  const dynamicTplFiles = {
    'index.html': `<!doctype html><html><body>
      <form action="search.html?q=1"><button formaction="checkout.html">Buy</button></form>
      <script>
        HiDesignNav.go(\`step-\${n}.html\`);
        HiDesignNav.go(\`step\${n}.html\`);
        HiDesignNav?.go?.(\`step.html?idx=\${n}\`);
      </script>
    </body></html>`,
    'step.html': '<h1>Step</h1>',
    'search.html': '<h1>Search</h1>',
    'checkout.html': '<h1>Checkout</h1>',
  };
  const dynScan = scanPrototypeScreenLinks(dynamicTplFiles);
  assert.deepEqual(dynScan.brokenLinks, [], 'Dynamic filename template literals must not hallucinate broken links');
  assert.deepEqual(
    extractHtmlNavTargets(dynamicTplFiles['index.html']),
    ['checkout.html', 'search.html', 'step.html']
  );
  const dynAudit = auditPrototypeHtml(dynamicTplFiles['index.html'], Object.keys(dynamicTplFiles));
  assert.deepEqual(dynAudit.warnings, []);
  const dynRenamed = rewriteHtmlScreenLinks(dynamicTplFiles['index.html'], 'step.html', 'wizard.html');
  assert.equal(dynRenamed.count, 1, 'Only static filename template step.html?idx=${n} should rewrite, never step${n}.html');
  assert.ok(dynRenamed.html.includes('HiDesignNav.go(`step-${n}.html`)'));
  assert.ok(dynRenamed.html.includes('HiDesignNav.go(`step${n}.html`)'));
  assert.ok(dynRenamed.html.includes('HiDesignNav?.go?.(`wizard.html?idx=${n}`)'));

  // 7. Descendant <a href="rules.html?tier=2#vip"> inside outer <li data-nav-target="rules.html"> + Version Studio reload: true & history + Workspace hashFrag sync
  const descChildAnchor: Record<string, any> = {
    tagName: 'A',
    getAttribute(k: string) {
      return k === 'href' ? 'rules.html?tier=2#vip' : null;
    },
    closest(sel: string) {
      if (sel === '[data-nav-target]') return outerLi;
      if (sel === 'a[href]') return descChildAnchor;
      return null;
    },
  };
  const outerLi: Record<string, any> = {
    tagName: 'LI',
    getAttribute(k: string) {
      return k === 'data-nav-target' ? 'rules.html' : null;
    },
    closest(sel: string) {
      return sel === '[data-nav-target]' ? outerLi : null;
    },
    querySelector(sel: string) {
      return sel === 'a[href]' ? descChildAnchor : null;
    },
  };
  const vdReloadDoc = buildVersionPreviewSrcDoc(
    '<!doctype html><html><body></body></html>',
    '',
    { densityScale: 1, fontMood: 'design-system', darkMode: false },
    'preview',
    { filePath: 'pickup.html', query: '?code=628419' }
  );
  const vdMsgs: Array<Record<string, any>> = [];
  const vdCaptures: Array<(e: any) => void> = [];
  const vdWin: Record<string, any> = {
    history: { pushState() {}, replaceState() {} },
    parent: { postMessage(m: Record<string, any>) { vdMsgs.push(m); } },
    getComputedStyle() { return {}; },
    addEventListener() {},
  };
  const vdDocMock: Record<string, any> = {
    readyState: 'complete',
    documentElement: {
      clientWidth: 430,
      clientHeight: 860,
      style: { setProperty() {}, removeProperty() {} },
      classList: { add() {}, remove() {}, contains() { return false; } },
      getAttribute() { return 'populated'; },
      setAttribute() {},
      removeAttribute() {},
      toggleAttribute() {},
      addEventListener() {},
    },
    body: { firstElementChild: null, children: [], appendChild() {} },
    getElementById() { return null; },
    createElement() { return { style: {}, setAttribute() {} }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(t: string, fn: (e: any) => void, opts?: any) {
      if (t === 'click' && (opts === true || opts?.capture)) vdCaptures.push(fn);
    },
  };
  const vdVm = vm.createContext({
    window: vdWin,
    document: vdDocMock,
    history: vdWin.history,
    Math, Date, String, Number, Boolean, Array, Object, RegExp, JSON, Error,
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
  });
  for (const sc of extractInlineScripts(vdReloadDoc)) vm.runInContext(sc, vdVm);
  for (const fn of vdCaptures) {
    fn({
      target: outerLi,
      preventDefault() {},
      stopPropagation() {},
      stopImmediatePropagation() {},
    });
  }
  const liNav = vdMsgs.find((m) => m.type === 'HIDESIGN_VDIFF_NAVIGATE' && m.targetScreen === 'rules.html');
  assert.equal(liNav?.query, '?tier=2');
  assert.equal(liNav?.hash, '#vip');

  vm.runInContext('window.history.go(0); window.history.back();', vdVm);
  const vdReloadMsg = vdMsgs.find((m) => m.type === 'HIDESIGN_VDIFF_NAVIGATE' && m.reload === true);
  assert.ok(vdReloadMsg, 'Version Studio history.go(0) / location.reload() must post reload: true');
  assert.equal(vdReloadMsg?.targetScreen, 'pickup.html');
  assert.equal(vdReloadMsg?.query, '?code=628419');
  assert.ok(
    vdMsgs.some((m) => m.type === 'HIDESIGN_VDIFF_HISTORY_NAV' && m.direction === 'back'),
    'Version Studio history.back() must post HIDESIGN_VDIFF_HISTORY_NAV'
  );

  const vStageSrc = fs.readFileSync(
    path.join(process.cwd(), 'apps/web/src/components/od/VersionVisualStage.tsx'),
    'utf8'
  );
  const vModalSrc = fs.readFileSync(
    path.join(process.cwd(), 'apps/web/src/components/od/VersionTreeModal.tsx'),
    'utf8'
  );
  const wsSrc = fs.readFileSync(
    path.join(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  const expSrc = fs.readFileSync(
    path.join(process.cwd(), 'apps/web/src/lib/exporters.ts'),
    'utf8'
  );
  assert.ok(
    vStageSrc.includes("d.type === 'HIDESIGN_VDIFF_HISTORY_NAV'") &&
      vStageSrc.includes('setPreviewReloadRev((r) => r + 1)'),
    'VersionVisualStage must handle HIDESIGN_VDIFF_HISTORY_NAV and increment previewReloadRev on reload'
  );
  assert.ok(
    vModalSrc.includes('handlePreviewHistoryNavigate') &&
      vModalSrc.includes('onPreviewHistoryNavigate={handlePreviewHistoryNavigate}'),
    'VersionTreeModal must wire in-session back/forward preview history navigation'
  );
  assert.ok(
    wsSrc.includes('if (cached) cached.hashFrag = hash;') &&
      wsSrc.includes('if (inPl) inPl.hashFrag = hash;'),
    'ProjectRightWorkspace must sync hashFrag in cache/inPlace entries on 0ms same-screen hash navigation'
  );
  assert.ok(
    expSrc.includes('<!-- hd-bundle-seq:'),
    'buildInteractiveMultiPageBundleHtml must stamp incrementing sequence comments for deterministic same-screen reload'
  );
});

test(
  'Real Headless Chrome Pixel & Bounding-Rect E2E (RUN_CHROME_E2E=1): 巷口烘焙 streaming + multi-round warm-pool checkout/pickup/history + Deck exit + history.back(), 5-page Podcast, and 4-page Cafe all render >100px body height and non-white screenshots',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    const nextBuildIdPath = path.join(process.cwd(), 'apps/web/.next/BUILD_ID');
    assert.ok(
      fs.existsSync(nextBuildIdPath),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    const localProjectsJson = path.join(process.cwd(), '.hidesign-data/projects.json');
    assert.ok(fs.existsSync(localProjectsJson), 'Expected .hidesign-data/projects.json');
    const parsed = JSON.parse(fs.readFileSync(localProjectsJson, 'utf8'));
    const realProjects: Array<Record<string, any>> = Array.isArray(parsed)
      ? parsed
      : parsed.projects || Object.values(parsed);

    const bakery = realProjects.find((p) => p.id === 'proj-1797437301512-r3m');
    const podcast = realProjects.find((p) => p.id === 'proj-1795538230080-wtp');
    const cafe = realProjects.find((p) => p.id === 'proj-1795531338034-vza');
    assert.ok(bakery, 'Expected bakery project proj-1797437301512-r3m in snapshot');
    assert.ok(podcast, 'Expected 5-page podcast project proj-1795538230080-wtp in snapshot');
    assert.ok(cafe, 'Expected 4-page cafe project proj-1795531338034-vza in snapshot');

    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-oopif-e2e-data-'));
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-oopif-e2e-chrome-'));
    const nextPort = await getFreePort();
    const cdpPort = await getFreePort();
    let nextProc: ReturnType<typeof spawn> | null = null;
    let chromeProc: ReturnType<typeof spawn> | null = null;
    let cdp: SimpleCdpClient | null = null;

    try {
      const clonedProjects = JSON.parse(JSON.stringify(realProjects));
      for (const id of ['proj-1795538230080-wtp', 'proj-1795531338034-vza']) {
        const target = clonedProjects.find((p: any) => p.id === id);
        if (target) {
          target.activeStage = 'prototype';
          target.activeScreenFilePath = 'index.html';
        }
      }
      // Also add a blank-canvas clone of bakery to test live AI 4-page streaming -> auto-return to index.html!
      const streamBakery = JSON.parse(JSON.stringify(bakery));
      streamBakery.id = 'proj-bakery-stream-e2e';
      streamBakery.slug = 'bakery-stream-e2e';
      streamBakery.files = {};
      streamBakery.activeStage = 'prototype';
      streamBakery.activeScreenFilePath = 'index.html';
      streamBakery.productGraph.screens = [];
      clonedProjects.unshift(streamBakery);

      const srcCustomDs = path.join(process.cwd(), '.hidesign-data/custom-design-systems');
      if (fs.existsSync(srcCustomDs)) {
        fs.cpSync(srcCustomDs, path.join(tmpDataDir, 'custom-design-systems'), { recursive: true });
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
      assert.ok(serverReady, 'Isolated Next.js production server failed to become healthy');

      chromeProc = spawn(chromeBin, [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--no-proxy-server',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ]);

      let pageWs = '';
      for (let i = 0; i < 60; i += 1) {
        try {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const hit = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (hit?.webSocketDebuggerUrl) {
            pageWs = hit.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(pageWs, 'Failed to attach to Headless Chrome CDP');
      cdp = await SimpleCdpClient.connect(pageWs);
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 960,
        deviceScaleFactor: 1,
        mobile: false,
      });

      const listSrcdocTargets = async () => {
        const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
          r.json()
        )) as Array<{
          type?: string;
          title?: string;
          url?: string;
          webSocketDebuggerUrl?: string;
        }>;
        return list.filter(
          (t) => t.type === 'iframe' && t.url === 'about:srcdoc' && t.webSocketDebuggerUrl
        );
      };

      const waitForHostActiveIframe = async (
        expectedFilePath: string,
        label: string
      ): Promise<{ x: number; y: number; width: number; height: number; title: string }> => {
        for (let i = 0; i < 45; i += 1) {
          const rect = await cdp!.evalJson<{
            x: number;
            y: number;
            width: number;
            height: number;
            title: string;
          } | null>(`(() => {
            const all = Array.from(document.querySelectorAll('iframe'));
            const visible = all.filter((el) => {
              const cs = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 100 && r.height > 100;
            });
            const top = visible[visible.length - 1];
            if (!top || !String(top.title || '').endsWith(${JSON.stringify(`-${expectedFilePath}`)})) {
              return null;
            }
            const r = top.getBoundingClientRect();
            return {
              title: top.title,
              x: Math.max(0, Math.round(r.left + 2)),
              y: Math.max(0, Math.round(r.top + 2)),
              width: Math.max(60, Math.round(r.width - 4)),
              height: Math.max(60, Math.round(r.height - 4)),
            };
          })()`);
          if (rect) return rect;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`[${label}] Host active iframe never switched to -${expectedFilePath}`);
      };

      const evalInVisibleFrame = async <T = any>(
        predicateExpr: string,
        evalExpr: string,
        label: string
      ): Promise<T> => {
        for (let attempt = 0; attempt < 45; attempt += 1) {
          const frames = await listSrcdocTargets();
          // Reverse so topmost newly-mounted target (e.g. Deck modal iframe over frozen Stage 3 frame) wins
          for (const f of [...frames].reverse()) {
            let fc: SimpleCdpClient | null = null;
            let matched = false;
            try {
              fc = await SimpleCdpClient.connect(f.webSocketDebuggerUrl!);
              matched = await fc.evalJson<boolean>(
                `Boolean((document.body?.getBoundingClientRect().height || 0) > 0 && (${predicateExpr}))`
              );
            } catch {
              fc?.close();
              continue;
            }
            if (matched && fc) {
              try {
                return await fc.evalJson<T>(evalExpr);
              } finally {
                fc.close();
              }
            }
            fc?.close();
          }
          await new Promise((r) => setTimeout(r, 110));
        }
        throw new Error(`[${label}] Timed out waiting for laid-out OOPIF matching (${predicateExpr})`);
      };

      const assertVisibleScreenNotBlank = async (
        predicateExpr: string,
        label: string,
        expectedFilePath?: string
      ): Promise<{ bodyH: number; nonWhiteRatio: number }> => {
        if (expectedFilePath) {
          await waitForHostActiveIframe(expectedFilePath, label);
        }
        let lastObserved: Array<Record<string, unknown>> = [];
        let metrics: {
          title: string;
          bodyH: number;
          bodyW: number;
          docH: number;
          innerW: number;
          innerH: number;
        } | null = null;
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const frames = await listSrcdocTargets();
          lastObserved = [];
          for (const f of [...frames].reverse()) {
            let fc: SimpleCdpClient | null = null;
            try {
              fc = await SimpleCdpClient.connect(f.webSocketDebuggerUrl!);
              const snap = await fc.evalJson<{
                matched: boolean;
                screen: string;
                title: string;
                bodyH: number;
                bodyW: number;
                docH: number;
                innerW: number;
                innerH: number;
              }>(`(() => {
                const br = document.body ? document.body.getBoundingClientRect() : { width: 0, height: 0 };
                const dr = document.documentElement ? document.documentElement.getBoundingClientRect() : { width: 0, height: 0 };
                return {
                  matched: Boolean(${predicateExpr}),
                  screen: window.HiDesignNav?.getCurrentScreen?.() || '',
                  title: document.title || '',
                  bodyH: br.height || 0,
                  bodyW: br.width || 0,
                  docH: dr.height || 0,
                  innerW: window.innerWidth || 0,
                  innerH: window.innerHeight || 0,
                };
              })()`);
              lastObserved.push(snap);
              if (
                snap.matched &&
                (!expectedFilePath || snap.screen === expectedFilePath) &&
                snap.bodyH > 100 &&
                snap.bodyW > 100
              ) {
                metrics = snap;
                break;
              }
            } catch {
              // transitional detached target
            } finally {
              fc?.close();
            }
          }
          if (metrics) break;
          await new Promise((r) => setTimeout(r, 110));
        }
        assert.ok(
          metrics && metrics.bodyH > 100 && metrics.bodyW > 100 && metrics.innerW > 100,
          `[${label}] OOPIF body bounding box collapsed or failed predicate! Observed=${JSON.stringify(lastObserved)}`
        );

        // Give Viz compositor 1 frame to commit OOPIF surface before capturing top-level screenshot
        await new Promise((r) => setTimeout(r, 90));
        const hostIframeRect = await cdp!.evalJson<{
          x: number;
          y: number;
          width: number;
          height: number;
        } | null>(`(() => {
          const all = Array.from(document.querySelectorAll('iframe'));
          // Prefer topmost visible iframe (e.g. Deck modal iframe when Deck is open, else Stage 3 active iframe)
          const visible = all.filter((el) => {
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 100 && r.height > 100;
          });
          const pick = visible[visible.length - 1];
          if (!pick) return null;
          const r = pick.getBoundingClientRect();
          return {
            x: Math.max(0, Math.round(r.left + 2)),
            y: Math.max(0, Math.round(r.top + 2)),
            width: Math.max(60, Math.round(r.width - 4)),
            height: Math.max(60, Math.round(r.height - 4)),
          };
        })()`);
        assert.ok(hostIframeRect, `[${label}] Missing visible host <iframe> element`);

        const shot = (await cdp!.send('Page.captureScreenshot', {
          format: 'png',
          clip: { ...hostIframeRect, scale: 1 },
        })) as { data: string };
        const px = decodePngPixels(shot.data);
        assert.ok(
          px.nonWhiteRatio > 0.015 && px.exactNonWhiteRatio > 0.05,
          `[${label}] Pure white blank screen detected in real Chrome screenshot! ${JSON.stringify(px)}`
        );
        return { bodyH: metrics.bodyH, nonWhiteRatio: px.nonWhiteRatio };
      };

      // Seed dummy BYOK credentials inside isolated tmpDataDir so isLiveModel === true on /p/proj-bakery-stream-e2e
      const seedVaultRes = await fetch(`http://127.0.0.1:${nextPort}/api/settings/byok`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: `http://127.0.0.1:${nextPort}`,
        },
        body: JSON.stringify({
          provider: 'openai',
          apiKey: 'sk-e2e-isolated-dummy-key-1234567890',
          model: 'gpt-4o',
        }),
      });
      assert.equal(seedVaultRes.ok, true, 'Expected isolated BYOK vault seed to succeed');

      // =========================================================================
      // PART A: Live AI 4-page streaming on 巷口烘焙 -> auto-return to index.html
      //         + 2 full rounds of index -> checkout (微信支付) -> pickup -> history -> pickup
      //         + Deck store mutation -> exit Deck -> Stage 3 refresh + switch
      //         + Sandbox history.back() host route safety
      // =========================================================================
      await cdp.send('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/proj-bakery-stream-e2e`,
      });
      for (let i = 0; i < 45; i += 1) {
        const ready = await cdp.evalJson<boolean>(
          `Boolean(document.querySelector('[data-hidesign-prototype-empty-ctas="true"] button:not([disabled])'))`
        );
        if (ready) break;
        await new Promise((r) => setTimeout(r, 120));
      }

      // Install in-page SSE mock for /api/agent/stream that streams all 4 bakery screens and lands back on index.html
      const bakeryFilesJson = JSON.stringify(bakery.files);
      const bakeryScreensJson = JSON.stringify(bakery.productGraph.screens);
      await cdp.evalJson(`(() => {
        const filesMap = ${bakeryFilesJson};
        const finalScreens = ${bakeryScreensJson};
        const origFetch = window.fetch.bind(window);
        window.__maxWarmIframesDuringStream = 0;
        window.__streamVisitedScreens = [];
        window.__streamCompleted = false;
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.includes('/api/agent/stream')) {
            const curRes = await origFetch('/api/projects/proj-bakery-stream-e2e', { cache: 'no-store' });
            const curData = await curRes.json();
            const baseProj = curData.project;
            const order = ['index.html', 'checkout.html', 'pickup.html', 'history.html'];
            const encoder = new TextEncoder();
            const stream = new ReadableStream({
              async start(controller) {
                const pushEv = (obj) => controller.enqueue(encoder.encode('data: ' + JSON.stringify(obj) + '\\n\\n'));
                pushEv({ type: 'run_started', runId: 'run-e2e-stream', startedAt: Date.now() });
                const accFiles = {};
                const accScreens = [];
                for (const fp of order) {
                  accFiles[fp] = filesMap[fp];
                  const spec = finalScreens.find((s) => s.filePath === fp);
                  if (spec) accScreens.push(spec);
                  const stepProj = {
                    ...baseProj,
                    activeStage: 'prototype',
                    activeScreenFilePath: fp,
                    files: { ...accFiles },
                    productGraph: {
                      ...baseProj.productGraph,
                      screens: [...accScreens],
                      prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
                    },
                    updatedAt: new Date().toISOString(),
                  };
                  pushEv({ type: 'project_update', project: stepProj });
                  await new Promise((r) => setTimeout(r, 150));
                  window.__streamVisitedScreens.push(fp);
                  const cnt = document.querySelectorAll('iframe').length;
                  if (cnt > window.__maxWarmIframesDuringStream) {
                    window.__maxWarmIframesDuringStream = cnt;
                  }
                }
                const landedProj = {
                  ...baseProj,
                  activeStage: 'prototype',
                  activeScreenFilePath: 'index.html',
                  files: { ...accFiles },
                  productGraph: {
                    ...baseProj.productGraph,
                    screens: [...accScreens],
                    prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
                  },
                  updatedAt: new Date().toISOString(),
                };
                await origFetch('/api/projects/proj-bakery-stream-e2e', {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(landedProj),
                });
                pushEv({ type: 'project_update', project: landedProj });
                await new Promise((r) => setTimeout(r, 100));
                pushEv({ type: 'done', response: { project: landedProj, reply: '已生成巷口烘焙 4 个页面' } });
                controller.close();
                window.__streamCompleted = true;
              }
            });
            return new Response(stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            });
          }
          return origFetch(input, init);
        };
      })()`);

      // Trigger Stage 3 blank-canvas primary generation CTA to run the 4-page stream
      await cdp.evalJson(`(() => {
        const cta = document.querySelector('[data-hidesign-prototype-empty-ctas="true"] button:not([disabled])');
        if (!cta) throw new Error('Missing Stage 3 empty-state generation CTA button');
        cta.click();
      })()`);

      // Wait for all 4 streamed pages + end-of-run auto-land on index.html to settle completely
      let streamDone = false;
      for (let i = 0; i < 60; i += 1) {
        streamDone = await cdp.evalJson<boolean>(`Boolean(window.__streamCompleted)`);
        if (streamDone) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(streamDone, true, 'Expected 4-page bakery SSE stream to finish');
      await new Promise((r) => setTimeout(r, 250));
      const visitedScreens = await cdp.evalJson<string[]>(`window.__streamVisitedScreens || []`);
      assert.deepEqual(visitedScreens, ['index.html', 'checkout.html', 'pickup.html', 'history.html']);

      await assertVisibleScreenNotBlank(
        `document.title.includes('今日出炉') && (document.getElementById('list')?.getBoundingClientRect().height || 0) > 200`,
        'Bakery after 4-page AI stream auto-return to index.html'
      );
      const maxIframesDuringStream = await cdp.evalJson<number>(
        `window.__maxWarmIframesDuringStream || 0`
      );
      assert.equal(
        maxIframesDuringStream,
        1,
        `During agentBusy streaming, warmFilePaths must converge to 1 active iframe (got ${maxIframesDuringStream})`
      );

      // Pre-visit pickup.html and history.html via screen switcher / links so all 4 screens sit in warmFilePaths (display:none) BEFORE Round 1 payment!
      await evalInVisibleFrame(
        `document.title.includes('今日出炉')`,
        `document.querySelector('[data-nav-target="history.html"]').click()`,
        'Bakery pre-warm history'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('买单记录')`,
        'Bakery pre-warm history.html'
      );
      await evalInVisibleFrame(
        `document.title.includes('买单记录')`,
        `window.HiDesignNav.go('pickup.html')`,
        'Bakery pre-warm pickup'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('自提凭证')`,
        'Bakery pre-warm pickup.html'
      );
      await evalInVisibleFrame(
        `document.title.includes('自提凭证')`,
        `document.querySelector('header [data-nav-target="index.html"]').click()`,
        'Bakery return to index after pre-warming all pages'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('今日出炉')`,
        'Bakery index.html with pickup & history pre-warmed'
      );

      // ROUND 1: index (+1 croissant -> ¥32) -> checkout (微信支付) -> warm pickup.html -> warm history.html -> warm pickup.html
      await evalInVisibleFrame(
        `document.title.includes('今日出炉')`,
        `document.querySelector('#batch1 .steps button[aria-label*="增加原味可颂"]').click(); document.getElementById('checkout').click();`,
        'Bakery R1 index -> checkout'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('确认预订') && document.getElementById('sum')?.innerText === '¥32'`,
        'Bakery R1 checkout.html'
      );
      await evalInVisibleFrame(
        `document.title.includes('确认预订')`,
        `document.getElementById('pay').click()`,
        'Bakery R1 open WeChat pay sheet'
      );
      await new Promise((r) => setTimeout(r, 90));
      await evalInVisibleFrame(
        `document.title.includes('确认预订')`,
        `document.getElementById('ok').click()`,
        'Bakery R1 confirm WeChat pay'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('自提凭证') && (document.getElementById('code')?.innerText || '').trim().length >= 5`,
        'Bakery R1 pickup.html after WeChat pay (pre-warmed OOPIF!)'
      );

      // Navigate pickup.html -> history.html -> click order to jump back to pickup.html
      await evalInVisibleFrame(
        `document.title.includes('自提凭证')`,
        `document.querySelector('footer [data-nav-target="history.html"]').click()`,
        'Bakery R1 pickup -> history'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('买单记录') && (document.getElementById('today')?.innerText || '').includes('海盐黄油卷')`,
        'Bakery R1 history.html'
      );
      await evalInVisibleFrame(
        `document.title.includes('买单记录')`,
        `(() => {
          const btn = Array.from(document.querySelectorAll('#today button')).find((b) => !b.classList.contains('outline'));
          if (btn) btn.click();
          else window.HiDesignNav.go('pickup.html?code=628419');
        })()`,
        'Bakery R1 history -> pickup'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('自提凭证')`,
        'Bakery R1 history -> pickup.html revisit'
      );

      // Verify sandbox history.back() returns to history.html WITHOUT kicking top-level host out of /p/proj-bakery-stream-e2e!
      await evalInVisibleFrame(
        `document.title.includes('自提凭证')`,
        `window.history.back()`,
        'Bakery sandbox history.back()'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('买单记录')`,
        'Bakery after sandbox history.back() to history.html'
      );
      const hostPathAfterBack = await cdp.evalJson<string>(`window.location.pathname`);
      assert.equal(
        hostPathAfterBack,
        '/p/proj-bakery-stream-e2e',
        'Sandbox history.back() must NEVER pop the host Next.js route!'
      );

      // ROUND 2: history.html (再来一单) -> warm index.html -> warm checkout.html (微信支付 2nd order) -> warm pickup.html -> warm history.html -> warm pickup.html
      await evalInVisibleFrame(
        `document.title.includes('买单记录')`,
        `document.querySelector('button.outline').click(); document.getElementById('go').click();`,
        'Bakery R2 reorder from history -> index'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('今日出炉') && (document.getElementById('notice')?.innerText || '').includes('已按今日供应预选')`,
        'Bakery R2 warm index.html refreshed',
        'index.html'
      );
      await evalInVisibleFrame(
        `document.title.includes('今日出炉')`,
        `document.getElementById('checkout').click()`,
        'Bakery R2 index -> checkout'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('确认预订') && (document.getElementById('sum')?.innerText || '').startsWith('¥')`,
        'Bakery R2 checkout.html',
        'checkout.html'
      );
      await evalInVisibleFrame(
        `document.title.includes('确认预订')`,
        `document.getElementById('pay').click()`,
        'Bakery R2 open WeChat pay'
      );
      await new Promise((r) => setTimeout(r, 90));
      await evalInVisibleFrame(
        `document.title.includes('确认预订')`,
        `document.getElementById('ok').click()`,
        'Bakery R2 confirm WeChat pay'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('自提凭证') && (document.getElementById('status')?.innerText || '').includes('待取')`,
        'Bakery R2 pickup.html after 2nd WeChat pay'
      );
      await evalInVisibleFrame(
        `document.title.includes('自提凭证')`,
        `document.querySelector('footer [data-nav-target="history.html"]').click()`,
        'Bakery R2 pickup -> history'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('买单记录')`,
        'Bakery R2 history.html'
      );
      await evalInVisibleFrame(
        `document.title.includes('买单记录')`,
        `window.HiDesignNav.go('pickup.html')`,
        'Bakery R2 history -> pickup'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('自提凭证')`,
        'Bakery R2 final pickup.html'
      );

      // DECK MODE EXIT DIRTY-STORE TEST:
      // Open Fullscreen Deck while on pickup.html (status === '已付 · 待取'), redeem order INSIDE Deck ('已付 · 已核销'),
      // exit Deck back to Stage 3 -> Stage 3 pickup.html MUST refresh to '已付 · 已核销' with non-blank layout & pixels,
      // and subsequent Stage 3 switch to index.html / history.html MUST also render non-blank!
      await cdp.evalJson(`(() => {
        const deckBtn = document.querySelector('button[title*="全屏演示"], button[title*="Presentation"], button[title*="Fullscreen"]');
        if (!deckBtn) throw new Error('Missing Deck mode toggle button');
        deckBtn.click();
      })()`);
      await new Promise((r) => setTimeout(r, 260));
      await assertVisibleScreenNotBlank(
        `document.title.includes('自提凭证')`,
        'Bakery inside Fullscreen Deck pickup.html'
      );
      await evalInVisibleFrame(
        `document.title.includes('自提凭证')`,
        `document.getElementById('verify').click(); document.getElementById('ok').click();`,
        'Bakery redeem inside Deck'
      );
      const deckStatus = await evalInVisibleFrame<string>(
        `document.title.includes('自提凭证')`,
        `document.getElementById('status')?.innerText || ''`,
        'Bakery Deck redeemed status'
      );
      assert.equal(deckStatus, '已付 · 已核销');

      // Exit Fullscreen Deck
      await cdp.evalJson(`(() => {
        const closeBtn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || '').includes('退出') && (b.textContent || '').includes('ESC'));
        if (closeBtn) closeBtn.click();
        else window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 280));
      await assertVisibleScreenNotBlank(
        `document.title.includes('自提凭证') && (document.getElementById('status')?.innerText || '') === '已付 · 已核销'`,
        'Bakery Stage 3 pickup.html refreshed after Deck store mutation & exit'
      );
      await evalInVisibleFrame(
        `document.title.includes('自提凭证')`,
        `document.querySelector('header [data-nav-target="index.html"]').click()`,
        'Bakery Stage 3 post-Deck switch to index.html'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('今日出炉')`,
        'Bakery Stage 3 index.html after Deck exit'
      );

      // MANUAL EDIT MODE (inPlaceSyncedByFileRef) + CROSS-PAGE STORE MUTATION + RETURN REMOUNT TEST:
      // Enable Direct Edit (`直改`) on index.html, edit <h1> in-place to "今日出炉 · 店庆版" (populates inPlaceSyncedByFileRef & persists to project.files),
      // disable Direct Edit, jump to history.html and reorder (mutating HiDesignStore -> returns to index.html),
      // and verify BOTH the persisted manual edit ("店庆版") AND new HiDesignStore notice ("已按今日供应预选") render non-blank!
      await cdp.evalJson(`(() => {
        const editBtn = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.textContent || '').trim() === '直改' || (b.textContent || '').trim() === 'Direct Edit'
        );
        if (!editBtn) throw new Error('Missing Stage 3 Direct Edit toggle button');
        editBtn.click();
      })()`);
      await new Promise((r) => setTimeout(r, 220));
      await evalInVisibleFrame(
        `document.title.includes('今日出炉') && document.documentElement.hasAttribute('data-od-edit-mode')`,
        `(() => {
          // Clicking a [data-nav-target] button while Direct Edit is active (toggleAttribute sets data-od-edit-mode="")
          // must select it for editing and NEVER hijack navigation away from index.html!
          const navBtn = document.querySelector('[data-nav-target="history.html"]');
          if (navBtn) navBtn.click();
          const h1 = document.querySelector('h1');
          if (!h1) throw new Error('Missing <h1> on bakery index.html');
          h1.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
          const editing = document.querySelector('[data-od-editing="true"]') || h1;
          editing.textContent = '今日出炉 · 店庆版';
          editing.dispatchEvent(new InputEvent('input', { bubbles: true }));
          editing.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        })()`,
        'Bakery in-place manual edit on index.html h1 (+ [data-nav-target] edit-mode guard)'
      );
      await new Promise((r) => setTimeout(r, 600));
      await cdp.evalJson(`(() => {
        const editBtn = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.textContent || '').trim() === '直改' || (b.textContent || '').trim() === 'Direct Edit'
        );
        if (editBtn && editBtn.getAttribute('aria-pressed') !== 'false') editBtn.click();
      })()`);
      await new Promise((r) => setTimeout(r, 220));

      await evalInVisibleFrame(
        `document.title.includes('今日出炉')`,
        `document.querySelector('[data-nav-target="history.html"]').click()`,
        'Bakery post-manual-edit index -> history.html'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('买单记录')`,
        'Bakery history.html before store mutation back to in-place-edited index.html',
        'history.html'
      );
      await evalInVisibleFrame(
        `document.title.includes('买单记录')`,
        `document.querySelector('button.outline').click(); document.getElementById('go').click();`,
        'Bakery history reorder -> invalidate inPlaceSyncedByFileRef on index.html'
      );
      await assertVisibleScreenNotBlank(
        `document.title.includes('今日出炉') && (document.querySelector('h1')?.innerText || '').includes('店庆版') && (document.getElementById('notice')?.innerText || '').includes('已按今日供应预选')`,
        'Bakery index.html preserves manual edit AND refreshes storeRev cleanly without OOPIF blank screen',
        'index.html'
      );

      // =========================================================================
      // PART B: 5-page Podcast project (proj-1795538230080-wtp) in live Stage 3
      // =========================================================================
      await cdp.send('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/proj-1795538230080-wtp`,
      });
      await assertVisibleScreenNotBlank(
        `Boolean(document.querySelector('form.searchbar'))`,
        'Podcast 1/5 index.html initial'
      );

      // Pre-warm search.html & player.html then return to index.html
      await evalInVisibleFrame(
        `Boolean(document.querySelector('form.searchbar'))`,
        `document.querySelector('[data-nav-target="search.html"]').click()`,
        'Podcast pre-warm search.html'
      );
      await assertVisibleScreenNotBlank(
        `Boolean(document.getElementById('q'))`,
        'Podcast 2/5 search.html pre-warm'
      );
      await evalInVisibleFrame(
        `Boolean(document.getElementById('q'))`,
        `document.querySelector('[data-nav-target="player.html"]').click()`,
        'Podcast pre-warm player.html'
      );
      await assertVisibleScreenNotBlank(
        `Boolean(document.getElementById('bplay'))`,
        'Podcast 3/5 player.html pre-warm'
      );
      await evalInVisibleFrame(
        `Boolean(document.getElementById('bplay'))`,
        `document.querySelector('[data-nav-target="index.html"]').click()`,
        'Podcast back to index.html'
      );
      await assertVisibleScreenNotBlank(
        `Boolean(document.querySelector('form.searchbar'))`,
        'Podcast index.html after pre-warm'
      );

      // Submit <form action="search.html" method="get"> into already-warm search.html (?q=谈判)
      await evalInVisibleFrame(
        `Boolean(document.querySelector('form.searchbar'))`,
        `(() => {
          const inp = document.querySelector('form.searchbar input');
          inp.setAttribute('name', inp.getAttribute('name') || 'q');
          inp.value = '谈判';
          document.querySelector('form.searchbar').requestSubmit();
        })()`,
        'Podcast form submit -> warm search.html?q=谈判'
      );
      await assertVisibleScreenNotBlank(
        `document.getElementById('q')?.value === '谈判'`,
        'Podcast warm search.html?q=谈判 (reloadRev remount)'
      );

      // Click #prevPlay -> window.location.href = 'player.html?t=...' into already-warm player.html
      await evalInVisibleFrame(
        `document.getElementById('q')?.value === '谈判'`,
        `document.getElementById('prevPlay').click()`,
        'Podcast location.href -> warm player.html?t=...'
      );
      await assertVisibleScreenNotBlank(
        `Boolean(document.getElementById('bplay'))`,
        'Podcast warm player.html?t=... (reloadRev remount)'
      );

      // Navigate to library.html (4/5) -> show.html (5/5) -> index.html -> chip <a href="search.html?q=涨薪谈判">
      await evalInVisibleFrame(
        `Boolean(document.getElementById('bplay'))`,
        `window.HiDesignNav.go('library.html')`,
        'Podcast -> library.html'
      );
      await assertVisibleScreenNotBlank(
        `Boolean(document.querySelector('[data-nav-target="show.html"]'))`,
        'Podcast 4/5 library.html'
      );
      await evalInVisibleFrame(
        `Boolean(document.querySelector('[data-nav-target="show.html"]'))`,
        `document.querySelector('[data-nav-target="show.html"]').click()`,
        'Podcast library -> show.html'
      );
      await assertVisibleScreenNotBlank(
        `document.body.innerText.length > 50 && !document.querySelector('[data-nav-target="show.html"]')`,
        'Podcast 5/5 show.html'
      );
      await evalInVisibleFrame(
        `document.body.innerText.length > 50`,
        `document.querySelector('[data-nav-target="index.html"]').click()`,
        'Podcast show -> index.html'
      );
      await assertVisibleScreenNotBlank(
        `Boolean(document.querySelector('form.searchbar'))`,
        'Podcast index.html return'
      );
      await evalInVisibleFrame(
        `Boolean(document.querySelector('form.searchbar'))`,
        `document.querySelector('a.chip[href*="search.html?q="]').click()`,
        'Podcast chip href="search.html?q=..." -> warm search.html'
      );
      await assertVisibleScreenNotBlank(
        `Boolean(document.getElementById('q')?.value)`,
        'Podcast warm search.html via chip query link'
      );

      // =========================================================================
      // PART C: 4-page Cafe project (proj-1795531338034-vza) in live Stage 3
      // =========================================================================
      await cdp.send('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/proj-1795531338034-vza`,
      });
      await assertVisibleScreenNotBlank(
        `Boolean(document.querySelector('[data-nav-target="subscribe.html"]')) && (document.querySelector('[aria-current="page"]')?.textContent || '').includes('豆单')`,
        'Cafe 1/4 index.html'
      );
      await evalInVisibleFrame(
        `(document.querySelector('[aria-current="page"]')?.textContent || '').includes('豆单')`,
        `document.querySelector('[data-nav-target="subscribe.html"]').click()`,
        'Cafe -> subscribe.html'
      );
      await assertVisibleScreenNotBlank(
        `(document.querySelector('[aria-current="page"]')?.textContent || '').includes('配豆')`,
        'Cafe 2/4 subscribe.html'
      );
      await evalInVisibleFrame(
        `(document.querySelector('[aria-current="page"]')?.textContent || '').includes('配豆')`,
        `document.querySelector('[data-nav-target="journal.html"]').click()`,
        'Cafe -> journal.html'
      );
      await assertVisibleScreenNotBlank(
        `Boolean(document.getElementById('grind'))`,
        'Cafe 3/4 journal.html'
      );
      await evalInVisibleFrame(
        `Boolean(document.getElementById('grind'))`,
        `document.querySelector('[data-nav-target="operator.html"]').click()`,
        'Cafe -> operator.html'
      );
      await assertVisibleScreenNotBlank(
        `Boolean(document.getElementById('sortShort'))`,
        'Cafe 4/4 operator.html'
      );
      await evalInVisibleFrame(
        `Boolean(document.getElementById('sortShort'))`,
        `document.querySelector('[data-nav-target="index.html"]').click()`,
        'Cafe operator -> warm index.html'
      );
      await assertVisibleScreenNotBlank(
        `(document.querySelector('[aria-current="page"]')?.textContent || '').includes('豆单')`,
        'Cafe warm index.html revisit'
      );
    } finally {
      cdp?.close();
      if (chromeProc) {
        chromeProc.kill('SIGKILL');
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 400);
          if (chromeProc!.exitCode !== null || chromeProc!.signalCode !== null) {
            clearTimeout(t);
            resolve();
          } else {
            chromeProc!.once('exit', () => {
              clearTimeout(t);
              resolve();
            });
          }
        });
      }
      if (nextProc) {
        nextProc.kill('SIGKILL');
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 400);
          if (nextProc!.exitCode !== null || nextProc!.signalCode !== null) {
            clearTimeout(t);
            resolve();
          } else {
            nextProc!.once('exit', () => {
              clearTimeout(t);
              resolve();
            });
          }
        });
      }
      await new Promise((r) => setTimeout(r, 120));
      try {
        fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
      } catch {
        // ignore lingering crashpad lock in /tmp
      }
      fs.rmSync(tmpDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
    }
  }
);
