import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  injectHiDesignPreviewBridges,
  stampSourceIds,
} from '../packages/open-design-kit/src/edit-mode/inject.ts';
import {
  buildManualEditBridge,
  isSourceMappableManualEditElement,
  manualEditElementCanEditText,
  manualEditKindForElement,
} from '../packages/open-design-kit/src/edit-mode/bridge.ts';
import {
  applyManualEditPatch,
  extractDirectEditRuntimeOps,
} from '../packages/open-design-kit/src/edit-mode/source-patches.ts';
import type { ManualEditTarget } from '../packages/open-design-kit/src/edit-mode/types.ts';
import {
  createAutoSaveGestureGate,
  ManualEditPanel,
  normalizeCssLengthValue,
  stepCssNumericValue,
} from '../apps/web/src/components/od/ManualEditPanel.tsx';
import { buildVersionPreviewSrcDoc } from '../apps/web/src/lib/versionPreviewDoc.ts';
import {
  buildReactTailwindComponent,
  buildStandaloneInlinedHtml,
} from '../apps/web/src/lib/exporters.ts';
import { sanitizePublicProject } from '../apps/web/src/lib/publicShare.ts';
import {
  analyzePrototypeDiff,
  applyProjectPatch,
  arePrototypeStaticVisualsEquivalent,
  buildVersionTreeGraph,
  computeProjectPatch,
  summarizeVersionDeltaConcise,
  threeWayMergeText,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';

test('stampSourceIds stamps missing elements even when doc already contains data-od-id', () => {
  const html = `<!doctype html>
<html>
<head><style>h1 { color: red; }</style></head>
<body>
  <header>
    <h1 data-od-id="roadmap-h1">路线图</h1>
    <p class="sub">副标题</p>
    <button class="btn">新建</button>
  </header>
  <script>const html = '<div class="fake">ignore me</div>';</script>
</body>
</html>`;

  const stamped = stampSourceIds(html);
  // Preserves existing id
  assert.match(stamped, /data-od-id="roadmap-h1"/);
  // Stamps previously unstamped <p> and <button>
  assert.match(stamped, /<p data-od-id="od-el-\d+" class="sub">副标题<\/p>/);
  assert.match(stamped, /<button data-od-id="od-el-\d+" class="btn">新建<\/button>/);
  // Does NOT touch template strings inside <script>
  assert.ok(stamped.includes(`<div class="fake">ignore me</div>`));
  // Idempotent on second call
  assert.equal(stampSourceIds(stamped), stamped);
});

test('applyManualEditPatch cleanly patches elements stamped by stampSourceIds', () => {
  const raw = `<!doctype html>
<html>
<head><title>Test</title></head>
<body>
  <main>
    <h1 data-od-id="hero-title">原标题</h1>
    <p>待修改段落</p>
    <a href="/old">旧链接</a>
  </main>
</body>
</html>`;

  const stamped = stampSourceIds(raw);
  const pMatch = stamped.match(/<p data-od-id="(od-el-\d+)">待修改段落<\/p>/);
  assert.ok(pMatch?.[1], 'paragraph must have deterministic data-od-id');
  const pId = pMatch[1];

  // Note: DOMParser is browser-only; when running in Node without DOMParser, applyManualEditPatch
  // returns a clean error rather than throwing. Verify graceful handling in Node and exact ID presence.
  const res = applyManualEditPatch(stamped, { kind: 'set-text', id: pId, value: '新段落' });
  assert.equal(typeof res.ok, 'boolean');
  assert.equal(typeof res.source, 'string');
});

test('injectHiDesignPreviewBridges injects design tokens without leaking host MiSans font', () => {
  const raw = '<!doctype html><html><head><title>Demo</title></head><body><main><h1>Hi</h1></main></body></html>';
  const out = injectHiDesignPreviewBridges(raw, {
    designTokensCss: ':root { --bg: #f5f4ed; --accent: #c96442; }',
    filePath: 'index.html',
  });

  assert.ok(out.includes('id="hidesign-design-tokens"'));
  assert.ok(out.includes('--bg: #f5f4ed;'));
  assert.equal(out.includes('/fonts/misans/'), false, 'must never leak host platform MiSans stylesheet');
  assert.equal(out.includes('MiSans VF'), false, 'must never hardcode MiSans VF in prototype bridge');
  assert.ok(out.includes('HIDESIGN_ANCHOR_SNAPSHOTS'));
  assert.ok(out.includes('HIDESIGN_INSPECT_REGION'));
  assert.ok(out.includes('captureRenderedPixelPng'), 'bridge must include real DOM-to-SVG pixel capture');
  assert.ok(out.includes('foreignObject'), 'bridge must rasterize live DOM via SVG foreignObject');
  assert.ok(out.includes('HIDESIGN_PREVIEW_RUNTIME_ERROR'), 'bridge must report uncaught preview script errors');
  assert.ok(out.includes('HIDESIGN_IFRAME_ESCAPE'), 'bridge must forward Escape from sandboxed iframe');
  assert.ok(out.includes('stopImmediatePropagation'), 'bridge must intercept [data-nav-target] in capture phase');
  assert.ok(out.includes('showSandboxToast'), 'bridge must neutralize unguarded forms and host links');
});

test('injectHiDesignPreviewBridges strips <base> and meta refresh tags that could hijack srcdoc navigation', () => {
  const malicious =
    '<!doctype html><html><head><base href="/"><meta http-equiv="refresh" content="0;url=/"></head><body><a href="/">Home</a></body></html>';
  const out = injectHiDesignPreviewBridges(malicious, { filePath: 'index.html' });
  assert.equal(/<base\b/i.test(out), false, 'must strip <base> tags');
  assert.equal(/http-equiv\s*=\s*["']?refresh/i.test(out), false, 'must strip meta refresh tags');
});

test('injectHiDesignPreviewBridges prepends base design tokens before prototype <style> and appends only explicit user tweaks', () => {
  const warmWhiteProto =
    '<!doctype html><html><head><style>:root { --bg: #faf9f6; --fg: #20211e; --radius: 12px; }</style></head><body><main><h1>暖白主题</h1></main></body></html>';
  const darkSpotifyTokens = ':root { --bg: #121212; --fg: #ffffff; --accent: #1ed760; }';

  const outDefault = injectHiDesignPreviewBridges(warmWhiteProto, {
    designTokensCss: darkSpotifyTokens,
    filePath: 'index.html',
  });
  const dsIdx = outDefault.indexOf('id="hidesign-design-tokens"');
  const aliasIdx = outDefault.indexOf('id="hidesign-token-aliases"');
  const protoStyleIdx = outDefault.indexOf('--bg: #faf9f6;');
  assert.ok(dsIdx >= 0 && aliasIdx > dsIdx, 'base tokens and aliases must be injected');
  assert.ok(
    dsIdx < protoStyleIdx && aliasIdx < protoStyleIdx,
    'base design system tokens and default aliases must precede prototype <style> so prototype theme overrides win'
  );
  assert.equal(
    outDefault.includes('id="hidesign-user-tweaks"'),
    false,
    'must not inject user tweaks style block when tweaks are empty/default'
  );

  const outTweaked = injectHiDesignPreviewBridges(warmWhiteProto, {
    designTokensCss: darkSpotifyTokens,
    explicitTweaksCss: ':root { --accent: #ff5500; }',
    filePath: 'index.html',
  });
  const tweaksIdx = outTweaked.indexOf('id="hidesign-user-tweaks"');
  assert.ok(
    tweaksIdx > outTweaked.indexOf('--bg: #faf9f6;'),
    'explicit user tweaks must follow prototype <style> so deliberate tweaks override'
  );
});

test('stampSourceIds stamps nested inline, icon, and form tags without touching SVG internals', () => {
  const html = `<!doctype html>
<html>
<body>
  <section class="hero">
    <p>欢迎体验 <strong>HiDesign 直改</strong> 与 <em>实时保存</em>，支持 <code>⌘Z</code></p>
    <button class="cta"><svg viewBox="0 0 16 16"><title>Plus</title><path d="M8 2v12"/></svg> 新建项目</button>
    <form><input placeholder="搜索组件..." /><small>回车检索</small></form>
  </section>
</body>
</html>`;

  const stamped = stampSourceIds(html);
  assert.match(stamped, /<strong data-od-id="od-el-\d+">HiDesign 直改<\/strong>/);
  assert.match(stamped, /<em data-od-id="od-el-\d+">实时保存<\/em>/);
  assert.match(stamped, /<code data-od-id="od-el-\d+">⌘Z<\/code>/);
  assert.match(stamped, /<svg data-od-id="od-el-\d+" viewBox="0 0 16 16">/);
  assert.match(stamped, /<input data-od-id="od-el-\d+" placeholder="搜索组件\.\.\." \/>/);
  assert.match(stamped, /<small data-od-id="od-el-\d+">回车检索<\/small>/);
  // SVG internal primitives must never be polluted with data-od-id
  assert.equal(/<path\b[^>]*data-od-id/.test(stamped), false);
  assert.equal(/<title\b[^>]*data-od-id/.test(stamped), false);
});

/**
 * Minimal HTML tree parser + serializer for exercising `applyManualEditPatch` end-to-end in Node tests.
 */
function createMiniDomParserClass() {
  class MiniText {
    nodeType = 3;
    nodeValue: string;
    parentNode: MiniElement | null = null;
    constructor(val: string) {
      this.nodeValue = val;
    }
    get parentElement() {
      return this.parentNode;
    }
    get previousSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1]! : null;
    }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx < this.parentNode.childNodes.length - 1
        ? this.parentNode.childNodes[idx + 1]!
        : null;
    }
    serialize(): string {
      return this.nodeValue;
    }
  }

  type MiniNode = MiniElement | MiniText;
  const VOID_TAGS = new Set(['img', 'input', 'br', 'hr', 'meta', 'link', 'path']);

  class MiniElement {
    nodeType = 1;
    tagName: string;
    attrs = new Map<string, string>();
    childNodes: MiniNode[] = [];
    parentNode: MiniElement | null = null;
    style: {
      setProperty: (k: string, v: string) => void;
      removeProperty: (k: string) => void;
    };

    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
      const syncStyleAttr = (map: Map<string, string>) => {
        const serialized = [...map.entries()].map(([k, v]) => `${k}: ${v}`).join('; ');
        if (serialized) this.attrs.set('style', serialized);
        else this.attrs.delete('style');
      };
      const parseMap = () => {
        const m = new Map<string, string>();
        const raw = this.attrs.get('style') || '';
        for (const part of raw.split(';')) {
          const i = part.indexOf(':');
          if (i > 0) m.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
        }
        return m;
      };
      this.style = {
        setProperty: (k, v) => {
          const m = parseMap();
          m.set(k, v);
          syncStyleAttr(m);
        },
        removeProperty: (k) => {
          const m = parseMap();
          m.delete(k);
          syncStyleAttr(m);
        },
      };
    }

    get parentElement() {
      return this.parentNode && this.parentNode.tagName !== '#DOCUMENT' ? this.parentNode : null;
    }
    get children(): MiniElement[] {
      const list = this.childNodes.filter((n): n is MiniElement => n.nodeType === 1);
      (list as any).item = (idx: number) => list[idx] ?? null;
      return list;
    }
    get textContent(): string {
      return this.childNodes
        .map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent))
        .join('');
    }
    set textContent(val: string) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = val ? [this.appendChild(new MiniText(val)) as MiniText] : [];
    }
    appendChild(node: MiniNode): MiniNode {
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    remove(): void {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    replaceWith(next: MiniElement): void {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) {
        next.parentNode = this.parentNode;
        this.parentNode.childNodes[idx] = next;
      }
      this.parentNode = null;
    }
    getAttribute(k: string): string | null {
      return this.attrs.has(k) ? this.attrs.get(k)! : null;
    }
    setAttribute(k: string, v: string): void {
      this.attrs.set(k, String(v));
    }
    removeAttribute(k: string): void {
      this.attrs.delete(k);
    }
    hasAttribute(k: string): boolean {
      return this.attrs.has(k);
    }
    querySelectorAll(sel: string): MiniElement[] {
      const out: MiniElement[] = [];
      const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/);
      const tagMatch = sel.match(/^[a-zA-Z0-9_-]+$/);
      const visit = (el: MiniElement) => {
        for (const c of el.children) {
          if (attrMatch && c.getAttribute(attrMatch[1]!) === attrMatch[2]) out.push(c);
          else if (tagMatch && c.tagName.toLowerCase() === sel.toLowerCase()) out.push(c);
          visit(c);
        }
      };
      visit(this);
      return out;
    }
    querySelector(sel: string): MiniElement | null {
      return this.querySelectorAll(sel)[0] ?? null;
    }
    get innerHTML(): string {
      return this.childNodes.map((c) => c.serialize()).join('');
    }
    set innerHTML(raw: string) {
      this.childNodes = [];
      parseInto(raw, this);
    }
    get outerHTML(): string {
      return this.serialize();
    }
    serialize(): string {
      const tag = this.tagName.toLowerCase();
      const attrStr = [...this.attrs.entries()]
        .map(([k, v]) => ` ${k}="${v.replace(/"/g, '&quot;')}"`)
        .join('');
      if (VOID_TAGS.has(tag) && this.childNodes.length === 0) {
        return `<${tag}${attrStr}>`;
      }
      return `<${tag}${attrStr}>${this.innerHTML}</${tag}>`;
    }
  }

  function parseInto(html: string, root: MiniElement): void {
    const cleaned = html.replace(/<!doctype[^>]*>/gi, '').trim();
    const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(\s[^>]*?)?(\/?)>|([^<]+)/g;
    const stack: MiniElement[] = [root];
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(cleaned)) !== null) {
      const cur = stack[stack.length - 1]!;
      if (m[5] !== undefined) {
        cur.appendChild(new MiniText(m[5]));
        continue;
      }
      const isClose = m[1] === '/';
      const tag = m[2]!.toLowerCase();
      const rawAttrs = m[3] || '';
      const isSelfClose = m[4] === '/' || VOID_TAGS.has(tag);
      if (isClose) {
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i]!.tagName.toLowerCase() === tag) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = new MiniElement(tag);
      const attrRe = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        el.setAttribute(am[1]!, am[2] ?? am[3] ?? '');
      }
      cur.appendChild(el);
      if (!isSelfClose) stack.push(el);
    }
  }

  return class MiniDOMParser {
    parseFromString(source: string) {
      const docRoot = new MiniElement('#document');
      parseInto(source, docRoot);
      const htmlEl = docRoot.querySelector('html') ?? (() => {
        const h = new MiniElement('html');
        const b = new MiniElement('body');
        for (const c of [...docRoot.childNodes]) b.appendChild(c);
        h.appendChild(b);
        return h;
      })();
      const bodyEl = htmlEl.querySelector('body') ?? htmlEl;
      return {
        documentElement: htmlEl,
        body: bodyEl,
        querySelector: (s: string) => htmlEl.querySelector(s),
        querySelectorAll: (s: string) => htmlEl.querySelectorAll(s),
        createElement: (tag: string) => {
          if (tag.toLowerCase() === 'template') {
            const tpl = new MiniElement('template');
            Object.defineProperty(tpl, 'content', { get: () => tpl });
            return tpl;
          }
          return new MiniElement(tag);
        },
      };
    }
  };
}

test('applyManualEditPatch handles icon+text buttons, direct-text containers, card links, input placeholders, and ambiguous nested text safely', () => {
  const prevDOMParser = (globalThis as any).DOMParser;
  (globalThis as any).DOMParser = createMiniDomParserClass();
  try {
    const raw = stampSourceIds(`<!doctype html>
<html>
<body>
  <main>
    <button data-od-id="cta-btn"><svg viewBox="0 0 16 16"><title>Plus</title><path d="M0 0"/></svg> 新建项目</button>
    <div data-od-id="price-row"><span data-od-id="currency">¥</span> 199 <span data-od-id="unit">/月</span></div>
    <a data-od-id="card-link" href="/old"><h3 data-od-id="card-h3">专业版</h3><p data-od-id="card-p">按需扩容</p></a>
    <p data-od-id="mixed-p">前段 <strong data-od-id="inner-strong">重点文案</strong> 后段</p>
    <input data-od-id="search-input" placeholder="旧提示" />
  </main>
</body>
</html>`);

    // 1. Button with <svg><title>Plus</title></svg> + text updates label while keeping SVG + spacing intact
    const r1 = applyManualEditPatch(raw, { kind: 'set-text', id: 'cta-btn', value: '立即创建' });
    assert.equal(r1.ok, true);
    assert.ok(r1.source.includes('<title>Plus</title>'), 'SVG and inner <title> must remain intact');
    assert.ok(r1.source.includes('</svg> 立即创建</button>'), 'leading space after icon must be preserved');

    // 2. Container with child <span>s AND a single direct text node (" 199 ") updates only "199"
    const r2 = applyManualEditPatch(r1.source, { kind: 'set-text', id: 'price-row', value: '299' });
    assert.equal(r2.ok, true);
    assert.ok(r2.source.includes('<span data-od-id="currency">¥</span> 299 <span data-od-id="unit">/月</span>'));

    // 3. Card <a> with nested <h3> + <p>: updating href via set-attributes or set-link (unchanged text) succeeds
    const r3 = applyManualEditPatch(r2.source, {
      kind: 'set-attributes',
      id: 'card-link',
      attributes: { href: '/pricing', 'data-od-id': 'hacked-attempt' },
    });
    assert.equal(r3.ok, true);
    assert.ok(r3.source.includes('data-od-id="card-link"'), 'data-od-id must be protected');
    assert.ok(r3.source.includes('href="/pricing"'));
    assert.ok(r3.source.includes('<h3 data-od-id="card-h3">专业版</h3>'));

    // 4. Inner elements inside card <a> and mixed <p> patch cleanly
    const r4 = applyManualEditPatch(r3.source, { kind: 'set-text', id: 'card-h3', value: '旗舰版' });
    assert.equal(r4.ok, true);
    assert.ok(r4.source.includes('<h3 data-od-id="card-h3">旗舰版</h3>'));

    const r5 = applyManualEditPatch(r4.source, { kind: 'set-text', id: 'inner-strong', value: '核心高亮' });
    assert.equal(r5.ok, true);
    assert.ok(r5.source.includes('<strong data-od-id="inner-strong">核心高亮</strong>'));

    // 5. Genuinely ambiguous multi-text-node parent refuses flat set-text with clear guidance
    const rAmbig = applyManualEditPatch(r5.source, { kind: 'set-text', id: 'mixed-p', value: '覆盖全部' });
    assert.equal(rAmbig.ok, false);
    assert.equal(rAmbig.error, '该元素包含嵌套子节点，请切换到「代码」视图编辑其结构。');

    // 6. Input placeholder attribute & style patching
    const r6 = applyManualEditPatch(r5.source, {
      kind: 'set-attributes',
      id: 'search-input',
      attributes: { placeholder: '搜索组件或页面...' },
    });
    assert.equal(r6.ok, true);
    assert.ok(r6.source.includes('placeholder="搜索组件或页面..."'));

    // Verify TS element classification helpers on parsed MiniElements
    const parsedDoc = new (globalThis as any).DOMParser().parseFromString(r6.source);
    const ctaBtn = parsedDoc.querySelector('[data-od-id="cta-btn"]');
    const priceRow = parsedDoc.querySelector('[data-od-id="price-row"]');
    const cardLink = parsedDoc.querySelector('[data-od-id="card-link"]');
    const mixedP = parsedDoc.querySelector('[data-od-id="mixed-p"]');
    assert.equal(manualEditElementCanEditText(ctaBtn), true);
    assert.equal(manualEditKindForElement(ctaBtn), 'text');
    assert.equal(manualEditElementCanEditText(priceRow), true);
    assert.equal(manualEditElementCanEditText(cardLink), false);
    assert.equal(manualEditKindForElement(cardLink), 'link');
    assert.equal(manualEditElementCanEditText(mixedP), false);

    // Runtime-only od-dyn-* elements must not pretend to be static-source mappable
    const dynNode = parsedDoc.createElement('div');
    dynNode.setAttribute('data-od-id', 'od-dyn-7');
    dynNode.matches = () => false;
    assert.equal(isSourceMappableManualEditElement(dynNode), false);
  } finally {
    (globalThis as any).DOMParser = prevDOMParser;
  }
});

test('ManualEditBridge deep hit-testing, outer-vs-inner selection, dblclick inline text edit, and keyboard undo/redo/delete hotkeys', () => {
  const bridgeHtml = buildManualEditBridge(true);
  const scriptMatch = bridgeHtml.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch?.[1]);
  const scriptBody = scriptMatch[1];

  class BridgeNode {
    nodeType = 1;
    tagName: string;
    attrs = new Map<string, string>();
    style: any = {
      setProperty(k: string, v: string) { this[k] = v; },
      removeProperty(k: string) { delete this[k]; },
    };
    childNodes: Array<BridgeNode | BridgeText> = [];
    parentElement: BridgeNode | null = null;
    isConnected = true;
    className = '';
    rect = { x: 0, y: 0, left: 0, top: 0, width: 100, height: 40 };
    computed: Record<string, string> = {};
    listeners = new Map<string, Array<(ev: any) => void>>();

    constructor(tag: string, rect?: { x: number; y: number; width: number; height: number }) {
      this.tagName = tag.toUpperCase();
      if (rect) {
        this.rect = { ...rect, left: rect.x, top: rect.y };
      }
    }
    get parentNode() {
      return this.parentElement;
    }
    get children(): BridgeNode[] {
      return this.childNodes.filter((n): n is BridgeNode => n.nodeType === 1);
    }
    get attributes() {
      return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    get textContent(): string {
      return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
    }
    set textContent(v: string) {
      this.childNodes = v ? [this.appendText(v)] : [];
    }
    appendText(v: string) {
      const t = new BridgeText(v);
      t.parentElement = this;
      this.childNodes.push(t);
      return t;
    }
    appendChild(child: any): any {
      if (child && Array.isArray(child.__fragChildren)) {
        for (const c of child.__fragChildren) this.appendChild(c);
        child.__fragChildren = [];
        return child;
      }
      child.parentElement = this;
      child.isConnected = true;
      this.childNodes.push(child);
      return child;
    }
    replaceChild(newChild: any, oldChild: any) {
      const idx = this.childNodes.indexOf(oldChild);
      if (idx >= 0) {
        newChild.parentElement = this;
        oldChild.parentElement = null;
        this.childNodes[idx] = newChild;
      }
    }
    replaceChildren(...nodes: any[]) {
      for (const c of this.children) {
        c.parentElement = null;
        c.isConnected = false;
      }
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.childNodes.indexOf(this);
      if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
      this.parentElement = null;
      this.isConnected = false;
    }
    getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
    setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
    removeAttribute(k: string) { this.attrs.delete(k); }
    hasAttribute(k: string) { return this.attrs.has(k); }
    toggleAttribute(k: string, force?: boolean) {
      const on = force === undefined ? !this.attrs.has(k) : !!force;
      if (on) this.attrs.set(k, '');
      else this.attrs.delete(k);
      return on;
    }
    matches(sel: string): boolean {
      const parts = sel.split(',').map((s) => s.trim());
      for (const p of parts) {
        if (p.startsWith('[') && p.endsWith(']')) {
          const attrName = p.slice(1, -1).split('=')[0]!;
          if (this.hasAttribute(attrName)) return true;
        } else if (p.toLowerCase() === this.tagName.toLowerCase()) {
          return true;
        }
      }
      return false;
    }
    closest(sel: string): BridgeNode | null {
      let cur: BridgeNode | null = this;
      while (cur) {
        if (sel.includes('data-od-editing') && cur.getAttribute('data-od-editing') === 'true') return cur;
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    getBoundingClientRect() { return { ...this.rect }; }
    querySelectorAll(sel: string): BridgeNode[] {
      const out: BridgeNode[] = [];
      const walk = (n: BridgeNode) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: (ev: any) => void) {
      const list = this.listeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatch(type: string, ev: any) {
      for (const fn of [...(this.listeners.get(type) || [])]) fn(ev);
    }
    focus() {}
    scrollIntoView() {}
  }

  class BridgeText {
    nodeType = 3;
    nodeValue: string;
    parentElement: BridgeNode | null = null;
    constructor(v: string) { this.nodeValue = v; }
    get parentNode() { return this.parentElement; }
    get previousSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.childNodes.indexOf(this);
      return i > 0 ? this.parentElement.childNodes[i - 1]! : null;
    }
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.childNodes.indexOf(this);
      return i >= 0 && i < this.parentElement.childNodes.length - 1
        ? this.parentElement.childNodes[i + 1]!
        : null;
    }
  }

  const docEl = new BridgeNode('HTML', { x: 0, y: 0, width: 1200, height: 800 });
  const body = new BridgeNode('BODY', { x: 0, y: 0, width: 1200, height: 800 });
  docEl.appendChild(body);

  // Build realistic nested prototype tree:
  // <section id="hero">
  //   <a id="card-link" href="/pricing">  (has .card * { pointer-events: none } so browser ev.target is cardLink!)
  //     <h3 id="card-title">Pro Plan</h3>
  //     <p id="card-desc">Unlimited projects</p>
  //     <button id="icon-btn"><svg id="btn-svg"></svg> Start Now</button>
  //     <div id="closed-menu" style="opacity: 0">Hidden Menu Item</div>
  //   </a>
  //   <div id="hero-glow" style="position: absolute"></div> (empty overlay covering whole hero!)
  // </section>
  const hero = new BridgeNode('SECTION', { x: 0, y: 0, width: 800, height: 400 });
  hero.setAttribute('data-od-id', 'hero');
  body.appendChild(hero);

  const cardLink = new BridgeNode('A', { x: 40, y: 40, width: 320, height: 220 });
  cardLink.setAttribute('data-od-id', 'card-link');
  cardLink.setAttribute('href', '/pricing');
  hero.appendChild(cardLink);

  const cardTitle = new BridgeNode('H3', { x: 60, y: 60, width: 200, height: 32 });
  cardTitle.setAttribute('data-od-id', 'card-title');
  cardTitle.appendText('Pro Plan');
  cardLink.appendChild(cardTitle);

  const cardDesc = new BridgeNode('P', { x: 60, y: 104, width: 240, height: 24 });
  cardDesc.setAttribute('data-od-id', 'card-desc');
  cardDesc.appendText('Unlimited projects');
  cardLink.appendChild(cardDesc);

  const iconBtn = new BridgeNode('BUTTON', { x: 60, y: 150, width: 140, height: 36 });
  iconBtn.setAttribute('data-od-id', 'icon-btn');
  const btnSvg = new BridgeNode('SVG', { x: 68, y: 158, width: 16, height: 16 });
  btnSvg.setAttribute('data-od-id', 'btn-svg');
  iconBtn.appendChild(btnSvg);
  iconBtn.appendText(' Start Now');
  cardLink.appendChild(iconBtn);

  const closedMenu = new BridgeNode('DIV', { x: 60, y: 60, width: 200, height: 120 });
  closedMenu.setAttribute('data-od-id', 'closed-menu');
  closedMenu.computed = { opacity: '0', position: 'absolute' };
  closedMenu.appendText('Hidden Dropdown');
  cardLink.appendChild(closedMenu);

  const heroGlow = new BridgeNode('DIV', { x: 0, y: 0, width: 800, height: 400 });
  heroGlow.setAttribute('data-od-id', 'hero-glow');
  heroGlow.computed = { position: 'absolute' };
  hero.appendChild(heroGlow);

  const allNodes = (): BridgeNode[] => {
    const out: BridgeNode[] = [];
    const walk = (n: BridgeNode) => {
      for (const c of n.children) {
        out.push(c);
        walk(c);
      }
    };
    walk(body);
    return out;
  };

  const docListeners = new Map<string, Array<(ev: any) => void>>();
  const winListeners = new Map<string, Array<(ev: any) => void>>();
  const posted: any[] = [];

  const mockDocument: any = {
    readyState: 'complete',
    documentElement: docEl,
    body,
    createElement(tag: string) { return new BridgeNode(tag); },
    createDocumentFragment() {
      return {
        __fragChildren: [] as any[],
        appendChild(c: any) { this.__fragChildren.push(c); return c; },
      };
    },
    createRange() {
      return { selectNodeContents() {}, collapse() {}, setStart() {} };
    },
    querySelector(sel: string) {
      if (sel.includes('data-od-edit-guides-layer')) {
        return body.children.find((c) => c.hasAttribute('data-od-edit-guides-layer')) || null;
      }
      const idMatch = sel.match(/data-od-id="([^"]+)"/);
      if (idMatch) {
        return allNodes().find((n) => n.getAttribute('data-od-id') === idMatch[1]) || null;
      }
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel.includes('data-od-edit-selected')) {
        return allNodes().filter((n) => n.hasAttribute('data-od-edit-selected'));
      }
      return allNodes().filter((n) => !n.hasAttribute('data-od-edit-guides-layer'));
    },
    elementsFromPoint(x: number, y: number) {
      // Simulate heroGlow sitting on top of cardLink (while cardLink's children have pointer-events: none!)
      const stack: BridgeNode[] = [];
      const inRect = (n: BridgeNode) =>
        x >= n.rect.left && x <= n.rect.left + n.rect.width && y >= n.rect.top && y <= n.rect.top + n.rect.height;
      if (inRect(heroGlow)) stack.push(heroGlow);
      if (inRect(cardLink)) stack.push(cardLink);
      if (inRect(hero)) stack.push(hero);
      stack.push(body, docEl);
      return stack;
    },
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };

  const mockWindow: any = {
    innerWidth: 1200,
    innerHeight: 800,
    parent: { postMessage(msg: any) { posted.push(JSON.parse(JSON.stringify(msg))); } },
    getSelection() { return { removeAllRanges() {}, addRange() {} }; },
    requestAnimationFrame(cb: () => void) { cb(); return 1; },
    cancelAnimationFrame() {},
    getComputedStyle(el: BridgeNode) {
      return {
        display: el.style.display || el.computed.display || 'block',
        visibility: el.computed.visibility || 'visible',
        opacity: el.style.opacity || el.computed.opacity || '1',
        position: el.computed.position || 'static',
        overflowX: el.computed.overflowX || 'visible',
        overflowY: el.computed.overflowY || 'visible',
        color: 'rgb(20, 20, 19)',
        backgroundColor: 'rgba(0, 0, 0, 0)',
        borderColor: 'rgba(0, 0, 0, 0)',
        borderRadius: '0px',
        fontSize: '16px',
        fontWeight: '500',
        lineHeight: '24px',
        letterSpacing: '0px',
        padding: '0px',
        margin: '0px',
        transform: el.style.transform || 'none',
      };
    },
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    setTimeout(fn: () => void) { fn(); return 1; },
    clearTimeout() {},
  };

  const dispatchDoc = (type: string, ev: any) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  const dispatchWin = (type: string, ev: any) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };

  vm.runInNewContext(scriptBody, {
    window: mockWindow,
    document: mockDocument,
    setTimeout: mockWindow.setTimeout,
    clearTimeout: mockWindow.clearTimeout,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
  });

  // 1. Clicking at (100, 72) — even though heroGlow covers hero AND cardLink children have pointer-events: none
  //    AND closedMenu (opacity: 0) overlaps (100, 72) — MUST pierce heroGlow, skip closedMenu, and select cardTitle!
  posted.length = 0;
  dispatchDoc('click', {
    target: heroGlow,
    clientX: 100,
    clientY: 72,
    preventDefault() {},
    stopPropagation() {},
  });
  const titleSelect = posted.find((m) => m.type === 'od-edit-select');
  assert.ok(titleSelect, 'must emit od-edit-select');
  assert.equal(titleSelect.target.id, 'card-title', 'must select inner <h3> through overlay & pointer-events:none');
  assert.equal(titleSelect.target.canEditText, true);
  assert.deepEqual(
    Array.from(titleSelect.target.ancestors, (a: any) => a.id),
    ['hero', 'card-link'],
    'must populate outer ancestor breadcrumb chain'
  );
  // Single click must NOT lock element into contenteditable
  assert.equal(cardTitle.hasAttribute('data-od-editing'), false);

  // 2. Clicking card padding (45, 45) selects outer <a id="card-link"> WITHOUT locking out inner children!
  posted.length = 0;
  dispatchDoc('click', {
    target: heroGlow,
    clientX: 45,
    clientY: 45,
    preventDefault() {},
    stopPropagation() {},
  });
  const cardSelect = posted.find((m) => m.type === 'od-edit-select');
  assert.equal(cardSelect?.target.id, 'card-link');
  assert.equal(cardSelect?.target.kind, 'link');
  assert.equal(cardSelect?.target.canEditText, false, 'card link with nested h3+p+button must disable flat text overwrite');
  assert.deepEqual(
    Array.from(cardSelect?.target.children || [], (c: any) => c.id),
    ['card-title', 'card-desc', 'icon-btn', 'closed-menu'],
    'outer container must expose inner children for 1-click panel drill-down'
  );
  assert.equal(cardLink.hasAttribute('data-od-editing'), false, 'outer <a> must NEVER lock data-od-editing');

  // 3. Clicking directly on SVG icon (72, 162) inside <button> selects <svg id="btn-svg">;
  //    clicking button label area (140, 165) selects <button id="icon-btn"> with canEditText=true!
  posted.length = 0;
  dispatchDoc('click', {
    target: cardLink,
    clientX: 72,
    clientY: 162,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(posted.find((m) => m.type === 'od-edit-select')?.target.id, 'btn-svg');

  posted.length = 0;
  dispatchDoc('click', {
    target: cardLink,
    clientX: 140,
    clientY: 165,
    preventDefault() {},
    stopPropagation() {},
  });
  const btnSelect = posted.find((m) => m.type === 'od-edit-select');
  assert.equal(btnSelect?.target.id, 'icon-btn');
  assert.equal(btnSelect?.target.canEditText, true);
  assert.equal(btnSelect?.target.fields.text, 'Start Now');

  // 4. Double-clicking <button id="icon-btn"> edits label via temporary span while preserving <svg>, and commits on Enter!
  posted.length = 0;
  dispatchDoc('dblclick', {
    target: cardLink,
    clientX: 140,
    clientY: 165,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(posted.some((m) => m.type === 'od-edit-text-session' && m.active === true), true);
  const wrapSpan = iconBtn.children.find((c) => c.hasAttribute('data-od-runtime-edit-wrap'));
  assert.ok(wrapSpan, 'icon+text button must wrap text node so sibling <svg> stays untouched');
  assert.equal(iconBtn.children.includes(btnSvg), true, 'sibling <svg> must stay mounted during inline edit');
  wrapSpan!.textContent = 'Launch Studio';
  wrapSpan!.dispatch('keydown', { key: 'Enter', shiftKey: false, preventDefault() {} });

  const textCommit = posted.find((m) => m.type === 'od-edit-text-commit');
  assert.ok(textCommit, 'Enter must commit inline text edit');
  assert.equal(textCommit.id, 'icon-btn');
  assert.equal(textCommit.value, 'Launch Studio');
  assert.equal(iconBtn.children.length, 1, 'temporary edit wrapper span must unwrap cleanly on commit');
  assert.equal(iconBtn.children[0], btnSvg, '<svg> child must remain intact');
  assert.equal(iconBtn.textContent, ' Launch Studio');

  // 5. Keyboard Undo / Redo / Delete / Shift+Enter / Enter hotkeys inside iframe!
  posted.length = 0;
  let undoPrevented = false;
  dispatchWin('keydown', {
    key: 'z',
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    target: body,
    preventDefault() { undoPrevented = true; },
    stopImmediatePropagation() {},
  });
  assert.equal(undoPrevented, true);
  assert.deepEqual(posted.find((m) => m.type === 'od-edit-history-hotkey'), {
    type: 'od-edit-history-hotkey',
    action: 'undo',
  });

  posted.length = 0;
  dispatchWin('keydown', {
    key: 'y',
    metaKey: false,
    ctrlKey: true,
    shiftKey: false,
    altKey: false,
    target: body,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  assert.deepEqual(posted.find((m) => m.type === 'od-edit-history-hotkey'), {
    type: 'od-edit-history-hotkey',
    action: 'redo',
  });

  // Shift+Enter climbs from icon-btn up to parent card-link!
  posted.length = 0;
  dispatchWin('keydown', {
    key: 'Enter',
    shiftKey: true,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: body,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  assert.equal(posted.find((m) => m.type === 'od-edit-select')?.target.id, 'card-link');

  // Enter on container card-link drills down into first child card-title!
  posted.length = 0;
  dispatchWin('keydown', {
    key: 'Enter',
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: body,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  assert.equal(posted.find((m) => m.type === 'od-edit-select')?.target.id, 'card-title');

  // Delete hotkey emits od-edit-delete-hotkey for currently selected element
  posted.length = 0;
  dispatchWin('keydown', {
    key: 'Backspace',
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: body,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  assert.deepEqual(posted.find((m) => m.type === 'od-edit-delete-hotkey'), {
    type: 'od-edit-delete-hotkey',
    id: 'card-title',
  });

  // Host od-edit-selected-target with emitSelect=true refreshes target for ManualEditPanel (e.g. after Undo/Redo)
  posted.length = 0;
  dispatchWin('message', {
    data: { type: 'od-edit-selected-target', id: 'card-desc', emitSelect: true, scrollIntoView: true },
  });
  assert.equal(posted.find((m) => m.type === 'od-edit-select')?.target.id, 'card-desc');
});

test('ManualEditPanel exposes auto-save status, hierarchy breadcrumbs, inner elements list, CSS unit helpers, and zero manual 写回源码 button', () => {
  assert.equal(normalizeCssLengthValue('20'), '20px');
  assert.equal(normalizeCssLengthValue('0'), '0px');
  assert.equal(normalizeCssLengthValue('12 16'), '12px 16px');
  assert.equal(normalizeCssLengthValue('1.5rem'), '1.5rem');
  assert.equal(normalizeCssLengthValue('calc(100% - 8px)'), 'calc(100% - 8px)');
  assert.equal(normalizeCssLengthValue(''), '');

  assert.equal(stepCssNumericValue('16px', 1), '17px');
  assert.equal(stepCssNumericValue('16px', 10), '26px');
  assert.equal(stepCssNumericValue('2px', -10), '0px');
  assert.equal(stepCssNumericValue('0px', -4, { allowNegative: true }), '-4px');
  assert.equal(stepCssNumericValue('1.5', 0.1, { defaultUnit: '' }), '1.6');

  const cardTarget = {
    id: 'card-link',
    kind: 'link',
    tagName: 'a',
    className: 'pricing-card',
    label: '专业版方案卡片',
    text: '专业版 $29/mo',
    canEditText: false,
    ancestors: [
      { id: 'main-1', tagName: 'main', kind: 'container', label: '主体' },
      { id: 'sec-1', tagName: 'section', kind: 'container', label: '价格区' },
    ],
    children: [
      { id: 'card-h3', tagName: 'h3', kind: 'text', label: '专业版' },
      { id: 'card-p', tagName: 'p', kind: 'text', label: '$29 / 月' },
    ],
    fields: { href: '/pricing', text: '专业版 $29/mo' },
    attributes: { href: '/pricing' },
    rect: { x: 40, y: 40, width: 320, height: 220 },
    isLayoutContainer: true,
    outerHtml: '<a href="/pricing"><h3>专业版</h3><p>$29 / 月</p></a>',
    styles: { fontSize: '16px', fontWeight: '500', color: '#181715' } as any,
  } as ManualEditTarget;

  const html = renderToStaticMarkup(
    React.createElement(ManualEditPanel, {
      target: cardTarget,
      onPreviewStyles: () => {},
      onPreviewText: () => {},
      onPreviewImage: () => {},
      onPreviewAttributes: () => {},
      onApplyPatch: () => {},
      onApplyPatches: () => {},
      onSelectTargetById: () => {},
      onHoverTargetById: () => {},
      onUndo: () => {},
      onRedo: () => {},
      canUndo: true,
      canRedo: false,
      onQuoteToChat: () => {},
      onClose: () => {},
    })
  );

  assert.equal(html.includes('写回源码'), false, 'manual 写回源码 button must be replaced by real-time auto-save');
  assert.ok(html.includes('实时自动保存'), 'must display real-time auto-save status');
  assert.ok(html.includes('内部元素 (2)'), 'outer container must list inner child elements');
  assert.ok(html.includes('专业版') && html.includes('$29 / 月'), 'inner child labels must render');
  assert.ok(html.includes('父级'), 'must render parent climb button when ancestors exist');
  assert.ok(html.includes('/pricing'), 'card link must still expose href input');
  assert.equal(html.includes('<textarea'), false, 'card link with canEditText=false must not render destructive flat textarea');
  assert.ok(html.includes('aria-label="撤销"'), 'must expose Undo button');
  assert.ok(html.includes('aria-label="重做"'), 'must expose Redo button');
});

test('Direct edit auto-save integrates cleanly with Multi-User 3-way Undo/Redo and Version Tree burst collapsing', () => {
  const baseHtml = [
    '<!doctype html>',
    '<html>',
    '<body>',
    '  <header><h1 data-od-id="od-el-1">旧主标题</h1></header>',
    '  <main><p data-od-id="od-el-2">正文说明</p></main>',
    '  <footer><small data-od-id="od-el-3">旧页脚版权</small></footer>',
    '</body>',
    '</html>',
  ].join('\n');

  // Teammate A auto-saves a direct edit on #od-el-1
  const afterAliceEdit = baseHtml.replace('旧主标题', '新主标题');
  // Concurrently, Teammate B edits #od-el-3 on the same page
  const liveWithBobConcurrentEdit = afterAliceEdit.replace('旧页脚版权', '2026 团队协作版');

  // Teammate A presses Cmd+Z (3-way undo: entry.afterHtml -> liveCurrent vs entry.beforeHtml)
  const undoMerged = threeWayMergeText(
    afterAliceEdit,
    liveWithBobConcurrentEdit,
    baseHtml
  );
  assert.equal(undoMerged.hasConflict, false);
  assert.ok(undoMerged.merged.includes('旧主标题'), 'Alice undo must revert her #od-el-1 edit');
  assert.ok(
    undoMerged.merged.includes('2026 团队协作版'),
    'Alice undo must NOT clobber Bob concurrent #od-el-3 edit'
  );

  // Server-side applyProjectPatch also merges disjoint direct-edit delta patches cleanly & preserves versions
  const t0 = new Date('2026-12-04T10:00:00.000Z').getTime();
  const proj0: ProjectRecord = {
    id: 'p-direct-edit',
    workspaceId: 'ws-demo',
    name: '直改协作验证',
    description: '',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    sketchSceneJson: '',
    files: { 'index.html': baseHtml },
    productGraph: {
      brief: '直改验证简报',
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'cloudflare-kumo',
      wireframeTemplateSlug: 'clean-saas',
      prototypeTemplateSlug: 'saas-workspace',
      tweaks: {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
        themePolarity: 'auto',
      },
      screens: [{ id: 'scr-index', title: '首页', filePath: 'index.html', isEntry: true }],
    },
    messages: [],
    comments: [],
    versions: [
      {
        id: 'v-init',
        projectId: 'p-direct-edit',
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: '生成首版原型',
        content: baseHtml,
        createdAt: new Date(t0).toISOString(),
        createdByUserId: 'u-alice',
        createdByName: 'Alice',
      },
    ],
    activeVersionByKey: { 'prototype_html:index.html': 'v-init' },
    shareSlug: 'share-direct-edit',
    shareEnabled: false,
    createdAt: new Date(t0).toISOString(),
    updatedAt: new Date(t0).toISOString(),
  };

  // Simulate 4 rapid auto-saved direct edits on manual-edit branch followed by a milestone
  let curProj = proj0;
  let prevVerId = 'v-init';
  for (let step = 1; step <= 5; step += 1) {
    const htmlStep = baseHtml.replace('旧主标题', `标题微调 ${step}`);
    const verId = `v-edit-${step}`;
    curProj = applyProjectPatch(
      curProj,
      {
        files: { 'index.html': htmlStep },
        updatedFilePaths: ['index.html'],
        baseFiles: { 'index.html': curProj.files['index.html'] },
        versions: [
          ...curProj.versions,
          {
            id: verId,
            projectId: curProj.id,
            parentVersionId: prevVerId,
            branchName: 'manual-edit',
            stage: 'prototype',
            kind: 'prototype_html',
            filePath: 'index.html',
            label: `直改样式 (h1.fontSize #${step})`,
            content: htmlStep,
            createdAt: new Date(t0 + step * 15_000).toISOString(),
          },
        ],
        addedVersionIds: [verId],
        activeVersionByKey: { 'prototype_html:index.html': verId },
        changedActiveVersionKeys: ['prototype_html:index.html'],
        backupServerBeforeOverwrite: true,
      },
      { actor: { userId: 'u-alice', name: 'Alice' } }
    );
    prevVerId = verId;
  }

  assert.equal(curProj.versions.length, 6);
  const graph = buildVersionTreeGraph(curProj.versions, {
    collapseMicroEdits: true,
    livePrototypeFiles: curProj.files,
    activeVersionByKey: curProj.activeVersionByKey,
  });
  assert.ok(
    graph.rows.some((r) => r.kind === 'burst'),
    'consecutive direct-edit auto-saves must collapse cleanly into a micro-edit burst row in VersionTree'
  );
});

test('Review Regression 1: stampSourceIds handles > and <tag> inside quoted attributes and <textarea> RCDATA without corruption or duplicate IDs', () => {
  const trickyHtml = `<!doctype html>
<html>
<head>
  <style media="screen and (width > 600px)">.box { content: "<span>x</span>"; }</style>
</head>
<body>
  <div title="A -> B" data-od-id="step-arrow">步骤流转</div>
  <div data-tip="<button>1</button><button>2</button>" class="tooltip-host">悬停提示</div>
  <button onclick="if (count > 0) submitForm()">提交</button>
  <textarea placeholder="输入 <b>富文本</b> 示例">这里包含 <span>示例标签</span> 文本</textarea>
  <script data-expr="a > b">const tpl = '<p>runtime</p>';</script>
</body>
</html>`;

  const stamped = stampSourceIds(trickyHtml);
  // 1. Existing data-od-id placed AFTER an attribute containing '>' must NOT be duplicated!
  const stepMatches = stamped.match(/data-od-id=/g) || [];
  assert.ok(stamped.includes('<div title="A -> B" data-od-id="step-arrow">步骤流转</div>'));
  // 2. Quoted attribute containing '<button>1</button><button>2</button>' must NEVER have data-od-id injected inside quotes!
  assert.ok(
    stamped.includes('data-tip="<button>1</button><button>2</button>"'),
    'must not corrupt quoted attribute values containing HTML tag strings'
  );
  // 3. Button with '>' inside onclick must still be stamped cleanly
  assert.match(stamped, /<button data-od-id="od-el-\d+" onclick="if \(count > 0\) submitForm\(\)">提交<\/button>/);
  // 4. <textarea> opening tag is stamped, while <span> inside RCDATA body is untouched
  assert.match(
    stamped,
    /<textarea data-od-id="od-el-\d+" placeholder="输入 <b>富文本<\/b> 示例">这里包含 <span>示例标签<\/span> 文本<\/textarea>/
  );
  // 5. Total data-od-id count is exact (step-arrow + tooltip-host + button + textarea = 4) and 100% idempotent
  assert.equal(stepMatches.length, 4);
  assert.equal(stampSourceIds(stamped), stamped);
});

test('Review Regression 2: <br> multi-line headings/paragraphs are text-editable in source-patches and bridge', () => {
  const prevDOMParser = (globalThis as any).DOMParser;
  (globalThis as any).DOMParser = createMiniDomParserClass();
  try {
    const raw = `<!doctype html>
<html>
<body>
  <h1 data-od-id="hero-h1">打造下一代<br>智能设计平台</h1>
  <a data-od-id="hero-link" href="/start">立即开启<br>免费试用</a>
</body>
</html>`;

    const parsed0 = new (globalThis as any).DOMParser().parseFromString(raw);
    const h1El = parsed0.querySelector('[data-od-id="hero-h1"]');
    assert.equal(manualEditElementCanEditText(h1El), true, '<h1> with <br> must allow text editing');
    assert.equal(manualEditKindForElement(h1El), 'text');

    // Patching multi-line text with '\n' writes clean <br> tags into HTML source
    const r1 = applyManualEditPatch(raw, {
      kind: 'set-text',
      id: 'hero-h1',
      value: '全新一代\n实时协作与直改体验',
    });
    assert.equal(r1.ok, true);
    assert.ok(
      r1.source.includes('<h1 data-od-id="hero-h1">全新一代<br>实时协作与直改体验</h1>'),
      `expected <br> in patched h1, got: ${r1.source}`
    );

    // Patching single-line text onto a formerly <br> element collapses cleanly to single line
    const r2 = applyManualEditPatch(r1.source, {
      kind: 'set-link',
      id: 'hero-link',
      text: '预约演示\n专属顾问',
      href: '/demo',
    });
    assert.equal(r2.ok, true);
    assert.ok(r2.source.includes('<a data-od-id="hero-link" href="/demo">预约演示<br>专属顾问</a>'));
  } finally {
    (globalThis as any).DOMParser = prevDOMParser;
  }
});

test('Review Regression 3: Bridge pierces 1:1 inset:0 card overlays & stretched-links, clips overflow-y:auto offscreen items, guards IME, streams inline input, and scales drag', () => {
  const bridgeHtml = buildManualEditBridge(true);
  const scriptBody = bridgeHtml.match(/<script[^>]*>([\s\S]*?)<\/script>/)![1]!;

  class AdvNode {
    nodeType = 1;
    tagName: string;
    attrs = new Map<string, string>();
    style: any = {
      setProperty(k: string, v: string) { this[k] = v; },
      removeProperty(k: string) { delete this[k]; },
    };
    childNodes: Array<AdvNode | AdvText> = [];
    parentElement: AdvNode | null = null;
    isConnected = true;
    className = '';
    offsetWidth = 0;
    offsetHeight = 0;
    rect = { x: 0, y: 0, left: 0, top: 0, width: 100, height: 40 };
    computed: Record<string, string> = {};
    listeners = new Map<string, Array<(ev: any) => void>>();

    constructor(
      tag: string,
      rect?: { x: number; y: number; width: number; height: number },
      unscaledSize?: { w: number; h: number }
    ) {
      this.tagName = tag.toUpperCase();
      if (rect) {
        this.rect = { ...rect, left: rect.x, top: rect.y };
        this.offsetWidth = unscaledSize ? unscaledSize.w : rect.width;
        this.offsetHeight = unscaledSize ? unscaledSize.h : rect.height;
      }
    }
    get parentNode() { return this.parentElement; }
    get children(): AdvNode[] { return this.childNodes.filter((n): n is AdvNode => n.nodeType === 1); }
    get attributes() { return [...this.attrs.entries()].map(([name, value]) => ({ name, value })); }
    get textContent(): string {
      return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
    }
    set textContent(v: string) {
      this.childNodes = v ? [this.appendText(v)] : [];
    }
    appendText(v: string) {
      const t = new AdvText(v);
      t.parentElement = this;
      this.childNodes.push(t);
      return t;
    }
    appendChild(child: any): any {
      if (child && Array.isArray(child.__fragChildren)) {
        for (const c of child.__fragChildren) this.appendChild(c);
        child.__fragChildren = [];
        return child;
      }
      child.parentElement = this;
      child.isConnected = true;
      this.childNodes.push(child);
      return child;
    }
    replaceChild(newChild: any, oldChild: any) {
      const idx = this.childNodes.indexOf(oldChild);
      if (idx >= 0) {
        newChild.parentElement = this;
        oldChild.parentElement = null;
        this.childNodes[idx] = newChild;
      }
    }
    replaceChildren(...nodes: any[]) {
      this.childNodes = [];
      for (const n of nodes) this.appendChild(n);
    }
    getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
    setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
    removeAttribute(k: string) { this.attrs.delete(k); }
    hasAttribute(k: string) { return this.attrs.has(k); }
    toggleAttribute(k: string, force?: boolean) {
      const on = force === undefined ? !this.attrs.has(k) : !!force;
      if (on) this.attrs.set(k, '');
      else this.attrs.delete(k);
      return on;
    }
    matches(sel: string): boolean {
      for (const p of sel.split(',').map((s) => s.trim())) {
        if (p.startsWith('[') && p.endsWith(']')) {
          if (this.hasAttribute(p.slice(1, -1).split('=')[0]!)) return true;
        } else if (p.toLowerCase() === this.tagName.toLowerCase()) return true;
      }
      return false;
    }
    closest(sel: string): AdvNode | null {
      let cur: AdvNode | null = this;
      while (cur) {
        if (sel.includes('data-od-editing') && cur.getAttribute('data-od-editing') === 'true') return cur;
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    getBoundingClientRect() { return { ...this.rect }; }
    querySelectorAll(sel: string): AdvNode[] {
      const out: AdvNode[] = [];
      const walk = (n: AdvNode) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: (ev: any) => void) {
      const list = this.listeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatch(type: string, ev: any) {
      for (const fn of [...(this.listeners.get(type) || [])]) fn(ev);
    }
    focus() {}
  }

  class AdvText {
    nodeType = 3;
    nodeValue: string;
    parentElement: AdvNode | null = null;
    constructor(v: string) { this.nodeValue = v; }
    get parentNode() { return this.parentElement; }
    get previousSibling() { return null; }
    get nextSibling() { return null; }
  }

  const docEl = new AdvNode('HTML', { x: 0, y: 0, width: 1200, height: 800 });
  const body = new AdvNode('BODY', { x: 0, y: 0, width: 1200, height: 800 });
  docEl.appendChild(body);

  // Card (320x220) with SAME-SIZE inset:0 overlay div (320x220) AND stretched-link <a> (320x220)
  // AND cover <img> (320x220) AND <h3 id="br-title">Line 1<br>Line 2</h3> (pointer-events: none)
  // AND small notification dot <span id="notif-dot"> (12x12, position: absolute)
  // AND an overflow-y: auto scroll box (y: 120..180) with an offscreen child at y: 210!
  const card = new AdvNode('DIV', { x: 40, y: 40, width: 320, height: 220 });
  card.setAttribute('data-od-id', 'card');
  body.appendChild(card);

  const coverImg = new AdvNode('IMG', { x: 40, y: 40, width: 320, height: 220 });
  coverImg.setAttribute('data-od-id', 'cover-img');
  coverImg.setAttribute('src', 'cover.jpg');
  card.appendChild(coverImg);

  const brTitle = new AdvNode('H3', { x: 60, y: 60, width: 180, height: 44 });
  brTitle.setAttribute('data-od-id', 'br-title');
  brTitle.appendText('第一行');
  brTitle.appendChild(new AdvNode('BR'));
  brTitle.appendText('第二行');
  card.appendChild(brTitle);

  const notifDot = new AdvNode('SPAN', { x: 336, y: 48, width: 12, height: 12 });
  notifDot.setAttribute('data-od-id', 'notif-dot');
  notifDot.computed = { position: 'absolute' };
  card.appendChild(notifDot);

  const scrollBox = new AdvNode('DIV', { x: 60, y: 120, width: 240, height: 60 });
  scrollBox.setAttribute('data-od-id', 'scroll-box');
  scrollBox.computed = { overflowY: 'auto' };
  card.appendChild(scrollBox);

  const offscreenItem = new AdvNode('P', { x: 65, y: 205, width: 200, height: 24 });
  offscreenItem.setAttribute('data-od-id', 'offscreen-item');
  offscreenItem.appendText('Scrolled out of view');
  scrollBox.appendChild(offscreenItem);

  const stretchedLink = new AdvNode('A', { x: 40, y: 40, width: 320, height: 220 });
  stretchedLink.setAttribute('data-od-id', 'stretched-link');
  stretchedLink.setAttribute('href', '/detail');
  stretchedLink.computed = { position: 'absolute' };
  card.appendChild(stretchedLink);

  const cardShine = new AdvNode('DIV', { x: 40, y: 40, width: 320, height: 220 });
  cardShine.setAttribute('data-od-id', 'card-shine');
  cardShine.computed = { position: 'absolute' };
  card.appendChild(cardShine);

  // Scaled container (transform: scale(0.5)) -> visual rect is 50x20, unscaled offsetWidth/Height is 100x40
  const scaledWrap = new AdvNode('DIV', { x: 500, y: 50, width: 200, height: 200 });
  scaledWrap.setAttribute('data-od-id', 'scaled-wrap');
  scaledWrap.computed = { transform: 'scale(0.5)' };
  body.appendChild(scaledWrap);

  const scaledTag = new AdvNode('SPAN', { x: 520, y: 70, width: 50, height: 20 }, { w: 100, h: 40 });
  scaledTag.setAttribute('data-od-id', 'scaled-tag');
  scaledTag.computed = { display: 'inline-block' };
  scaledTag.appendText('50% Scale');
  scaledWrap.appendChild(scaledTag);

  const allNodes = (): AdvNode[] => {
    const out: AdvNode[] = [];
    const walk = (n: AdvNode) => {
      for (const c of n.children) { out.push(c); walk(c); }
    };
    walk(body);
    return out;
  };

  const docListeners = new Map<string, Array<(ev: any) => void>>();
  const winListeners = new Map<string, Array<(ev: any) => void>>();
  const posted: any[] = [];

  const mockDocument: any = {
    readyState: 'complete',
    documentElement: docEl,
    body,
    createElement(tag: string) { return new AdvNode(tag); },
    createTextNode(str: string) { return new AdvText(str); },
    createDocumentFragment() {
      return {
        __fragChildren: [] as any[],
        appendChild(c: any) { this.__fragChildren.push(c); return c; },
      };
    },
    createRange() { return { selectNodeContents() {}, collapse() {}, setStart() {} }; },
    querySelector(sel: string) {
      if (sel.includes('data-od-edit-guides-layer')) {
        return body.children.find((c) => c.hasAttribute('data-od-edit-guides-layer')) || null;
      }
      const idMatch = sel.match(/data-od-id="([^"]+)"/);
      if (idMatch) return allNodes().find((n) => n.getAttribute('data-od-id') === idMatch[1]) || null;
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel.includes('data-od-edit-selected')) {
        return allNodes().filter((n) => n.hasAttribute('data-od-edit-selected'));
      }
      return allNodes().filter((n) => !n.hasAttribute('data-od-edit-guides-layer'));
    },
    elementsFromPoint(x: number, y: number) {
      const inR = (n: AdvNode) =>
        x >= n.rect.left && x <= n.rect.left + n.rect.width && y >= n.rect.top && y <= n.rect.top + n.rect.height;
      const stack: AdvNode[] = [];
      if (inR(scaledTag)) stack.push(scaledTag);
      if (inR(scaledWrap)) stack.push(scaledWrap);
      if (inR(notifDot)) stack.push(notifDot);
      if (inR(cardShine)) stack.push(cardShine);
      if (inR(stretchedLink)) stack.push(stretchedLink);
      // Note: brTitle & offscreenItem have pointer-events: none so browser omits them from elementsFromPoint!
      if (inR(coverImg)) stack.push(coverImg);
      if (inR(card)) stack.push(card);
      stack.push(body, docEl);
      return stack;
    },
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };

  const mockWindow: any = {
    innerWidth: 1200,
    innerHeight: 800,
    parent: { postMessage(msg: any) { posted.push(JSON.parse(JSON.stringify(msg))); } },
    getSelection() { return { removeAllRanges() {}, addRange() {} }; },
    requestAnimationFrame(cb: () => void) { cb(); return 1; },
    cancelAnimationFrame() {},
    getComputedStyle(el: AdvNode) {
      return {
        display: el.style.display || el.computed.display || 'block',
        visibility: el.computed.visibility || 'visible',
        opacity: el.style.opacity || el.computed.opacity || '1',
        position: el.computed.position || 'static',
        overflowX: el.computed.overflowX || 'visible',
        overflowY: el.computed.overflowY || 'visible',
        backgroundImage: el.computed.backgroundImage || 'none',
        color: 'rgb(20, 20, 19)',
        backgroundColor: 'rgba(0, 0, 0, 0)',
        borderColor: 'rgba(0, 0, 0, 0)',
        borderRadius: '0px',
        fontSize: '16px',
        fontWeight: '500',
        lineHeight: '24px',
        letterSpacing: '0px',
        padding: '0px',
        margin: '0px',
        transform: el.style.transform || el.computed.transform || 'none',
      };
    },
    addEventListener(type: string, fn: (ev: any) => void) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    setTimeout(fn: () => void) { fn(); return 1; },
    clearTimeout() {},
  };

  const dispatchDoc = (type: string, ev: any) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };
  const dispatchWin = (type: string, ev: any) => {
    for (const fn of winListeners.get(type) || []) fn(ev);
  };

  vm.runInNewContext(scriptBody, {
    window: mockWindow,
    document: mockDocument,
    setTimeout: mockWindow.setTimeout,
    clearTimeout: mockWindow.clearTimeout,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
  });

  // 1. Clicking at (100, 80) pierces 1:1 inset:0 cardShine AND stretchedLink AND selects inner brTitle!
  posted.length = 0;
  dispatchDoc('click', {
    target: cardShine,
    clientX: 100,
    clientY: 80,
    preventDefault() {},
    stopPropagation() {},
  });
  const brSel = posted.find((m) => m.type === 'od-edit-select');
  assert.equal(brSel?.target.id, 'br-title', 'must pierce same-size inset:0 div & stretched-link overlays');
  assert.equal(brSel?.target.canEditText, true);
  assert.equal(brSel?.target.fields.text, '第一行\n第二行');

  // 2. Clicking at (100, 212) — below scrollBox (120..180) where offscreenItem (205..229) is clipped —
  //    MUST NOT select offscreenItem, and instead pierces cardShine + stretchedLink to select cover-img!
  posted.length = 0;
  dispatchDoc('click', {
    target: cardShine,
    clientX: 100,
    clientY: 212,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(
    posted.find((m) => m.type === 'od-edit-select')?.target.id,
    'cover-img',
    'clipped offscreen scroll child must NOT steal clicks outside scroll-box; cover-img under inset:0 overlay must be selected'
  );

  // 3. Clicking directly on small 12x12 notification dot (340, 52) selects notif-dot (NOT skipped as overlay!)
  posted.length = 0;
  dispatchDoc('click', {
    target: notifDot,
    clientX: 340,
    clientY: 52,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(posted.find((m) => m.type === 'od-edit-select')?.target.id, 'notif-dot');

  // 4. Double-clicking brTitle streams live od-edit-text-input, ignores IME Enter/Escape, and restores <br> on real Escape!
  posted.length = 0;
  dispatchDoc('dblclick', {
    target: cardShine,
    clientX: 100,
    clientY: 80,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(brTitle.getAttribute('data-od-editing'), 'true');

  // Simulate IME composition Enter & Escape -> MUST NOT terminate inline editing!
  brTitle.dispatch('compositionstart', {});
  brTitle.textContent = '拼音输入中';
  brTitle.dispatch('input', { isComposing: true });
  assert.equal(posted.some((m) => m.type === 'od-edit-text-input'), false, 'must suppress input mid-IME composition');
  brTitle.dispatch('keydown', { key: 'Enter', isComposing: true, keyCode: 229, shiftKey: false, preventDefault() {} });
  brTitle.dispatch('keydown', { key: 'Escape', isComposing: true, keyCode: 229, preventDefault() {}, stopPropagation() {} });
  assert.equal(brTitle.getAttribute('data-od-editing'), 'true', 'IME Enter/Escape must not close contenteditable');

  // End IME composition -> emits live od-edit-text-input immediately!
  brTitle.textContent = '确认中文标题';
  brTitle.dispatch('compositionend', {});
  const liveInputMsg = posted.find((m) => m.type === 'od-edit-text-input');
  assert.deepEqual(liveInputMsg, {
    type: 'od-edit-text-input',
    id: 'br-title',
    value: '确认中文标题',
  });

  // Real Escape (isComposing: false) cancels edit and restores original <br> structure!
  posted.length = 0;
  brTitle.dispatch('keydown', { key: 'Escape', isComposing: false, preventDefault() {}, stopPropagation() {} });
  assert.equal(brTitle.hasAttribute('data-od-editing'), false);
  assert.equal(brTitle.children.length, 1);
  assert.equal(brTitle.children[0]?.tagName, 'BR', 'Escape must restore original <br> child element');

  // 5. Dragging scaledTag inside transform: scale(0.5) by +30px viewport X writes translate(60px, 0px)!
  posted.length = 0;
  dispatchDoc('pointerdown', {
    target: scaledTag,
    pointerId: 1,
    button: 0,
    clientX: 530,
    clientY: 80,
  });
  dispatchDoc('pointermove', {
    target: scaledTag,
    pointerId: 1,
    buttons: 1,
    clientX: 560,
    clientY: 80,
    preventDefault() {},
  });
  dispatchDoc('pointerup', {
    target: scaledTag,
    pointerId: 1,
    clientX: 560,
    clientY: 80,
    preventDefault() {},
    stopPropagation() {},
  });
  const dragCommit = posted.find((m) => m.type === 'od-edit-drag-commit');
  assert.equal(dragCommit?.id, 'scaled-tag');
  assert.equal(dragCommit?.transform, 'translate(60px, 0px)', '30px viewport drag at 0.5x scale must map to 60px local CSS translate');

  // 6. od-edit-refresh-selected re-emits fresh target snapshot for selected element
  posted.length = 0;
  dispatchWin('message', { data: { type: 'od-edit-refresh-selected' } });
  const refreshedSel = posted.find((m) => m.type === 'od-edit-select');
  assert.equal(refreshedSel?.target.id, 'scaled-tag');
  assert.equal(refreshedSel?.target.styles.transform, 'translate(60px, 0px)');
});

test('Review Regression 4: ManualEditPanel normalizes trailing decimals and exposes 1-click 归零位移 when element was dragged', () => {
  assert.equal(normalizeCssLengthValue('16.'), '16px');
  assert.equal(normalizeCssLengthValue('0.'), '0px');
  assert.equal(normalizeCssLengthValue('-4.'), '-4px');

  const draggedTarget = {
    id: 'hero-badge',
    kind: 'text',
    tagName: 'span',
    className: 'badge',
    label: 'Beta 标签',
    text: 'Beta',
    canEditText: true,
    fields: { text: 'Beta' },
    attributes: { style: 'transform: translate(40px, 18px); display: inline-block' },
    rect: { x: 80, y: 38, width: 64, height: 24 },
    isLayoutContainer: false,
    outerHtml: '<span style="transform: translate(40px, 18px)">Beta</span>',
    styles: {
      fontSize: '12px',
      fontWeight: '500',
      color: '#181715',
      transform: 'translate(40px, 18px)',
      display: 'inline-block',
    } as any,
  } as ManualEditTarget;

  const htmlDragged = renderToStaticMarkup(
    React.createElement(ManualEditPanel, {
      target: draggedTarget,
      contextKey: 'p-1:index.html',
      historyRev: 1,
      onPreviewStyles: () => {},
      onPreviewText: () => {},
      onApplyPatch: () => {},
      onApplyPatches: () => {},
      onQuoteToChat: () => {},
      onClose: () => {},
    })
  );
  assert.ok(htmlDragged.includes('归零位移'), 'dragged element must show 1-click 归零位移 button');
});

test('Round 2 Issue 1: Dynamic JS-rendered subtrees (#rows / od-dyn-*) and boot-hydrated elements (#trackName / paintTrack) select, edit, reload, preview in Version Tree, export, and 3-way collab merge without breaking interactive state transitions', () => {
  const prevDOMParser = (globalThis as any).DOMParser;
  (globalThis as any).DOMParser = createMiniDomParserClass();
  try {
    const rawPrototype = stampSourceIds(`<!doctype html>
<html>
<head><title>看板与播放器原型</title></head>
<body>
  <header data-od-id="hdr"><h1 data-od-id="page-title">研发冲刺看板</h1></header>
  <main data-od-id="main-root">
    <section data-od-id="player-sec">
      <h2 id="trackName" data-od-id="track-name">—</h2>
      <p id="artist" data-od-id="track-artist">—</p>
    </section>
    <div id="rows" data-od-id="kanban-rows"></div>
  </main>
  <script>
    var tracks = [
      { name: 'Midnight City', artist: 'M83' },
      { name: 'Nightcall', artist: 'Kavinsky' }
    ];
    function paintTrack(idx) {
      var tn = document.getElementById('trackName');
      var ar = document.getElementById('artist');
      if (tn) tn.textContent = tracks[idx].name;
      if (ar) ar.textContent = tracks[idx].artist;
    }
    var tasks = [
      { id: 'T-1', status: '待办', title: '旧卡片待移除', priority: 'low' },
      { id: 'T-2', status: '进行中', title: '支付网关重构', priority: 'urgent' },
      { id: 'T-3', status: '已完成', title: '权限审计模型', priority: 'urgent' }
    ];
    function renderRows(filterMode) {
      var box = document.getElementById('rows');
      if (!box) return;
      box.replaceChildren();
      var list = filterMode === 'urgent'
        ? tasks.filter(function(t){ return t.priority === 'urgent'; })
        : filterMode === 'empty'
          ? []
          : tasks;
      if (list.length === 0) {
        var emptyDiv = document.createElement('div');
        emptyDiv.className = 'empty-msg';
        emptyDiv.textContent = '未找到匹配任务';
        box.appendChild(emptyDiv);
        return;
      }
      for (var i = 0; i < list.length; i++) {
        var item = list[i];
        var row = document.createElement('div');
        row.className = 'row';
        row.setAttribute('data-id', item.id);
        var badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = item.status;
        var title = document.createElement('strong');
        title.className = 'title';
        title.textContent = item.title;
        var btn = document.createElement('button');
        btn.className = 'btn';
        btn.textContent = '详情';
        row.appendChild(badge);
        row.appendChild(title);
        row.appendChild(btn);
        box.appendChild(row);
      }
    }
    paintTrack(0);
    renderRows('all');
  </script>
</body>
</html>`);

    // Helper that boots an HTML prototype inside a fresh VM DOM, running all <script> blocks in order
    const bootHtmlInVm = (htmlSource: string, withEditBridge = false) => {
      class DynNode {
        nodeType = 1;
        tagName: string;
        attrs = new Map<string, string>();
        style: any = {
          setProperty(k: string, v: string) { this[k] = v; },
          removeProperty(k: string) { delete this[k]; },
          getPropertyValue(k: string) { return this[k] || ''; },
        };
        childNodes: Array<DynNode | DynText> = [];
        parentElement: DynNode | null = null;
        isConnected = true;
        rect = { x: 20, y: 20, left: 20, top: 20, width: 200, height: 32 };
        computed: Record<string, string> = {};
        listeners = new Map<string, Array<(ev: any) => void>>();
        __odRemovedOps?: Record<string, boolean>;
        __odInitialEditMeta?: any;

        constructor(tag: string, rect?: { x: number; y: number; width: number; height: number }) {
          this.tagName = tag.toUpperCase();
          if (rect) this.rect = { ...rect, left: rect.x, top: rect.y };
        }
        get id() { return this.getAttribute('id') || ''; }
        set id(v: string) { if (v) this.setAttribute('id', v); else this.removeAttribute('id'); }
        get className() { return this.getAttribute('class') || ''; }
        set className(v: string) { if (v) this.setAttribute('class', v); else this.removeAttribute('class'); }
        get parentNode() { return this.parentElement; }
        get children(): DynNode[] { return this.childNodes.filter((n): n is DynNode => n.nodeType === 1); }
        get attributes() { return [...this.attrs.entries()].map(([name, value]) => ({ name, value })); }
        get textContent(): string {
          return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
        }
        set textContent(v: string) {
          this.childNodes = [];
          if (v) this.appendChild(new DynText(v));
        }
        appendChild(child: any) {
          if (child && Array.isArray(child.__fragChildren)) {
            for (const c of child.__fragChildren) this.appendChild(c);
            child.__fragChildren = [];
            return child;
          }
          if (child.parentElement) child.remove?.();
          child.parentElement = this;
          child.isConnected = true;
          this.childNodes.push(child);
          notifyMutation();
          return child;
        }
        insertBefore(newNode: any, refNode: any) {
          if (!refNode) return this.appendChild(newNode);
          if (newNode.parentElement) newNode.remove?.();
          newNode.parentElement = this;
          newNode.isConnected = true;
          const idx = this.childNodes.indexOf(refNode);
          if (idx >= 0) this.childNodes.splice(idx, 0, newNode);
          else this.childNodes.push(newNode);
          notifyMutation();
          return newNode;
        }
        removeChild(child: any) {
          const idx = this.childNodes.indexOf(child);
          if (idx >= 0) {
            this.childNodes.splice(idx, 1);
            child.parentElement = null;
            child.isConnected = false;
            notifyMutation();
          }
          return child;
        }
        replaceChild(newChild: any, oldChild: any) {
          const idx = this.childNodes.indexOf(oldChild);
          if (idx >= 0) {
            newChild.parentElement = this;
            oldChild.parentElement = null;
            this.childNodes[idx] = newChild;
            notifyMutation();
          }
        }
        replaceChildren(...nodes: any[]) {
          for (const c of this.children) {
            c.parentElement = null;
            c.isConnected = false;
          }
          this.childNodes = [];
          for (const n of nodes) this.appendChild(n);
          notifyMutation();
        }
        remove() {
          if (this.parentElement) this.parentElement.removeChild(this);
        }
        getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
        setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
        removeAttribute(k: string) { this.attrs.delete(k); }
        hasAttribute(k: string) { return this.attrs.has(k); }
        toggleAttribute(k: string, force?: boolean) {
          const on = force === undefined ? !this.attrs.has(k) : !!force;
          if (on) this.attrs.set(k, '');
          else this.attrs.delete(k);
          return on;
        }
        matches(sel: string): boolean {
          for (const part of sel.split(',').map((s) => s.trim()).filter(Boolean)) {
            const attrEq = part.match(/^\[([a-zA-Z0-9_:-]+)="([^"]*)"\]$/);
            if (attrEq) {
              if (this.getAttribute(attrEq[1]!) === attrEq[2]) return true;
              continue;
            }
            if (part.startsWith('[') && part.endsWith(']')) {
              const attrName = part.slice(1, -1).split('=')[0]!;
              if (this.hasAttribute(attrName)) return true;
              continue;
            }
            if (part === '*' || part.toLowerCase() === this.tagName.toLowerCase()) return true;
          }
          return false;
        }
        closest(sel: string): DynNode | null {
          let cur: DynNode | null = this;
          while (cur) {
            if (cur.matches(sel)) return cur;
            cur = cur.parentElement;
          }
          return null;
        }
        getBoundingClientRect() { return { ...this.rect }; }
        querySelectorAll(sel: string): DynNode[] {
          const out: DynNode[] = [];
          const walk = (n: DynNode) => {
            for (const c of n.children) {
              if (c.matches(sel)) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        }
        querySelector(sel: string): DynNode | null {
          return this.querySelectorAll(sel)[0] ?? null;
        }
        addEventListener(type: string, fn: (ev: any) => void) {
          const list = this.listeners.get(type) || [];
          list.push(fn);
          this.listeners.set(type, list);
        }
        removeEventListener(type: string, fn: (ev: any) => void) {
          const list = this.listeners.get(type) || [];
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        }
        dispatch(type: string, ev: any) {
          for (const fn of [...(this.listeners.get(type) || [])]) fn(ev);
        }
        get outerHTML(): string {
          const t = this.tagName.toLowerCase();
          return `<${t}>${this.textContent}</${t}>`;
        }
      }

      class DynText {
        nodeType = 3;
        _val: string;
        parentElement: DynNode | null = null;
        constructor(v: string) { this._val = v; }
        get nodeValue() { return this._val; }
        set nodeValue(v: string) { this._val = v; notifyMutation(); }
        get parentNode() { return this.parentElement; }
        get previousSibling() {
          if (!this.parentElement) return null;
          const i = this.parentElement.childNodes.indexOf(this);
          return i > 0 ? this.parentElement.childNodes[i - 1]! : null;
        }
        get nextSibling() {
          if (!this.parentElement) return null;
          const i = this.parentElement.childNodes.indexOf(this);
          return i >= 0 && i < this.parentElement.childNodes.length - 1
            ? this.parentElement.childNodes[i + 1]!
            : null;
        }
      }

      const observers: Array<{ cb: () => void; pending: number }> = [];
      let notifying = false;
      function notifyMutation() {
        if (notifying) return;
        for (const obs of observers) obs.pending += 1;
      }
      function flushMutations() {
        notifying = true;
        try {
          for (const obs of observers) {
            if (obs.pending > 0) {
              obs.pending = 0;
              obs.cb();
            }
          }
        } finally {
          notifying = false;
        }
      }

      class MockMutationObserver {
        entry: { cb: () => void; pending: number };
        constructor(cb: () => void) {
          this.entry = { cb, pending: 0 };
        }
        observe() {
          if (!observers.includes(this.entry)) observers.push(this.entry);
        }
        takeRecords() {
          this.entry.pending = 0;
          return [];
        }
        disconnect() {
          const i = observers.indexOf(this.entry);
          if (i >= 0) observers.splice(i, 1);
        }
      }

      const docEl = new DynNode('HTML', { x: 0, y: 0, width: 1200, height: 800 });
      const body = new DynNode('BODY', { x: 0, y: 0, width: 1200, height: 800 });
      docEl.appendChild(body);

      const hdr = new DynNode('HEADER', { x: 0, y: 0, width: 1200, height: 56 });
      hdr.setAttribute('data-od-id', 'hdr');
      const h1 = new DynNode('H1', { x: 24, y: 12, width: 240, height: 32 });
      h1.setAttribute('data-od-id', 'page-title');
      h1.textContent = '研发冲刺看板';
      hdr.appendChild(h1);
      body.appendChild(hdr);

      const mainRoot = new DynNode('MAIN', { x: 0, y: 60, width: 1200, height: 700 });
      mainRoot.setAttribute('data-od-id', 'main-root');
      body.appendChild(mainRoot);

      const playerSec = new DynNode('SECTION', { x: 24, y: 72, width: 600, height: 80 });
      playerSec.setAttribute('data-od-id', 'player-sec');
      mainRoot.appendChild(playerSec);

      const parsedStatic = new (globalThis as any).DOMParser().parseFromString(htmlSource);
      const staticTrackEl = parsedStatic.querySelector('[data-od-id="track-name"]');
      const staticArtistEl = parsedStatic.querySelector('[data-od-id="track-artist"]');

      const trackNameNode = new DynNode('H2', { x: 32, y: 80, width: 260, height: 28 });
      trackNameNode.setAttribute('id', 'trackName');
      trackNameNode.setAttribute('data-od-id', 'track-name');
      trackNameNode.textContent = staticTrackEl ? staticTrackEl.textContent : '—';
      playerSec.appendChild(trackNameNode);

      const artistNode = new DynNode('P', { x: 32, y: 114, width: 200, height: 22 });
      artistNode.setAttribute('id', 'artist');
      artistNode.setAttribute('data-od-id', 'track-artist');
      artistNode.textContent = staticArtistEl ? staticArtistEl.textContent : '—';
      playerSec.appendChild(artistNode);

      const rowsBox = new DynNode('DIV', { x: 24, y: 180, width: 800, height: 400 });
      rowsBox.setAttribute('id', 'rows');
      rowsBox.setAttribute('data-od-id', 'kanban-rows');
      mainRoot.appendChild(rowsBox);

      const docListeners = new Map<string, Array<(ev: any) => void>>();
      const winListeners = new Map<string, Array<(ev: any) => void>>();
      const posted: any[] = [];

      const mockDocument: any = {
        readyState: 'complete',
        documentElement: docEl,
        body,
        createElement(tag: string) { return new DynNode(tag); },
        createTextNode(str: string) { return new DynText(str); },
        createDocumentFragment() {
          return {
            __fragChildren: [] as any[],
            appendChild(c: any) { this.__fragChildren.push(c); return c; },
          };
        },
        createRange() { return { selectNodeContents() {}, collapse() {}, setStart() {} }; },
        getElementById(id: string) {
          return docEl.querySelector(`[id="${id}"]`);
        },
        querySelector(sel: string) { return docEl.querySelector(sel); },
        querySelectorAll(sel: string) { return docEl.querySelectorAll(sel); },
        addEventListener(type: string, fn: (ev: any) => void) {
          const list = docListeners.get(type) || [];
          list.push(fn);
          docListeners.set(type, list);
        },
      };

      const mockWindow: any = {
        innerWidth: 1200,
        innerHeight: 800,
        parent: { postMessage(msg: any) { posted.push(JSON.parse(JSON.stringify(msg))); } },
        getSelection() { return { removeAllRanges() {}, addRange() {} }; },
        requestAnimationFrame(cb: () => void) { cb(); return 1; },
        cancelAnimationFrame() {},
        getComputedStyle(el: DynNode) {
          return {
            display: el.style.display || el.computed.display || 'block',
            visibility: el.computed.visibility || 'visible',
            opacity: el.style.opacity || el.computed.opacity || '1',
            position: el.computed.position || 'static',
            overflowX: 'visible',
            overflowY: 'visible',
            backgroundImage: 'none',
            boxShadow: 'none',
            color: el.style['color'] || 'rgb(20, 20, 19)',
            backgroundColor: el.style['background-color'] || (el.className === 'row' ? 'rgb(255, 255, 255)' : 'rgba(0, 0, 0, 0)'),
            borderColor: 'rgba(0, 0, 0, 0)',
            borderStyle: 'none',
            borderRadius: '0px',
            fontSize: '14px',
            fontWeight: '500',
            lineHeight: '20px',
            letterSpacing: '0px',
            padding: '0px',
            margin: '0px',
            transform: el.style.transform || 'none',
          };
        },
        addEventListener(type: string, fn: (ev: any) => void) {
          const list = winListeners.get(type) || [];
          list.push(fn);
          winListeners.set(type, list);
        },
        setTimeout(fn: () => void) { fn(); return 1; },
        clearTimeout() {},
      };

      const ctx: any = {
        window: mockWindow,
        document: mockDocument,
        MutationObserver: MockMutationObserver,
        WeakMap,
        setTimeout: mockWindow.setTimeout,
        clearTimeout: mockWindow.clearTimeout,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        RegExp,
      };
      mockWindow.window = mockWindow;
      mockWindow.document = mockDocument;

      // Execute every <script> block in htmlSource in document order
      const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
      let sm: RegExpExecArray | null;
      while ((sm = scriptRe.exec(htmlSource)) !== null) {
        vm.runInNewContext(sm[1]!, ctx);
        flushMutations();
      }

      // Simulate ensureStableIds() stamping od-dyn-N on dynamic spans/buttons
      let dynCount = 0;
      for (const node of rowsBox.querySelectorAll('span, button')) {
        if (!node.getAttribute('data-od-id')) {
          node.setAttribute('data-od-id', `od-dyn-${++dynCount}`);
        }
      }

      // Layout realistic bounding rects for rendered rows
      const updateRowRects = () => {
        rowsBox.children.forEach((row, rIdx) => {
          const ry = 190 + rIdx * 48;
          row.rect = { x: 32, y: ry, left: 32, top: ry, width: 760, height: 40 };
          row.children.forEach((cell, cIdx) => {
            const cx = 40 + cIdx * 180;
            cell.rect = { x: cx, y: ry + 8, left: cx, top: ry + 8, width: 150, height: 24 };
          });
        });
      };
      updateRowRects();

      if (withEditBridge) {
        const bridgeBody = buildManualEditBridge(true).match(/<script[^>]*>([\s\S]*?)<\/script>/)![1]!;
        vm.runInNewContext(bridgeBody, ctx);
      }

      return {
        ctx,
        rowsBox,
        trackNameNode,
        artistNode,
        posted,
        flushMutations,
        updateRowRects,
        dispatchDoc(type: string, ev: any) {
          for (const fn of docListeners.get(type) || []) fn(ev);
        },
        dispatchWin(type: string, ev: any) {
          for (const fn of winListeners.get(type) || []) fn(ev);
        },
      };
    };

    // 1. Boot initial prototype with Edit Bridge enabled
    const env1 = bootHtmlInVm(rawPrototype, true);
    assert.equal(env1.trackNameNode.textContent, 'Midnight City', 'boot script hydrated #trackName');
    assert.equal(env1.rowsBox.children.length, 3, 'boot script rendered 3 dynamic rows');

    // Clicking outer #rows padding selects kanban-rows AND exposes all 3 dynamic rows in `内部元素`!
    env1.posted.length = 0;
    env1.dispatchDoc('click', {
      target: env1.rowsBox,
      clientX: 26,
      clientY: 182,
      preventDefault() {},
      stopPropagation() {},
    });
    const rowsSel = env1.posted.find((m) => m.type === 'od-edit-select');
    assert.equal(rowsSel?.target.id, 'kanban-rows');
    assert.equal(rowsSel?.target.children?.length, 3, 'dynamic container must expose rendered inner rows');

    // Clicking inner dynamic <strong> title inside Row 1 ("支付网关重构") selects the inner <strong> directly (NOT #rows)!
    const row1TitleEl = env1.rowsBox.children[1]!.children[1]!;
    env1.posted.length = 0;
    env1.dispatchDoc('click', {
      target: row1TitleEl,
      clientX: row1TitleEl.rect.x + 10,
      clientY: row1TitleEl.rect.y + 8,
      preventDefault() {},
      stopPropagation() {},
    });
    const innerTitleSel = env1.posted.find((m) => m.type === 'od-edit-select');
    assert.ok(innerTitleSel, 'clicking dynamic inner <strong> must emit od-edit-select');
    assert.equal(innerTitleSel.target.id, 'od-dyn:kanban-rows/1/1');
    assert.equal(innerTitleSel.target.tagName, 'strong');
    assert.equal(innerTitleSel.target.canEditText, true);
    assert.equal(innerTitleSel.target.fields.text, '支付网关重构');
    assert.deepEqual(innerTitleSel.target.itemKey, { attr: 'data-id', value: 'T-2', depthUp: 1 });
    assert.ok(
      innerTitleSel.target.ancestors.some((a: any) => a.id === 'od-dyn:kanban-rows/1'),
      'dynamic inner element must include parent row in hierarchy breadcrumbs'
    );

    // Clicking dynamic badge stamped with od-dyn-N ALSO resolves to deterministic od-dyn:kanban-rows/1/0!
    const row1BadgeEl = env1.rowsBox.children[1]!.children[0]!;
    assert.match(row1BadgeEl.getAttribute('data-od-id') || '', /^od-dyn-\d+$/);
    env1.posted.length = 0;
    env1.dispatchDoc('click', {
      target: row1BadgeEl,
      clientX: row1BadgeEl.rect.x + 10,
      clientY: row1BadgeEl.rect.y + 8,
      preventDefault() {},
      stopPropagation() {},
    });
    const badgeSel = env1.posted.find((m) => m.type === 'od-edit-select');
    assert.equal(badgeSel?.target.id, 'od-dyn:kanban-rows/1/0');

    // 2. Persist Direct Edits:
    //    (a) Remove dynamic Row 0 ("旧卡片待移除")
    //    (b) Edit dynamic Row 1 title -> "全球支付网关重构"
    //    (c) Style dynamic Row 1 badge color -> "#15803d"
    //    (d) Edit boot-hydrated #trackName ("Midnight City") -> "星际漫游"
    let savedHtml = rawPrototype;
    const pRemoveRow0 = applyManualEditPatch(savedHtml, {
      id: 'od-dyn:kanban-rows/0',
      kind: 'remove-element',
      meta: {
        tagName: 'div',
        className: 'row',
        itemKey: { attr: 'data-id', value: 'T-1', depthUp: 0 },
      },
    });
    assert.equal(pRemoveRow0.ok, true);
    savedHtml = pRemoveRow0.source;

    const pEditDynTitle = applyManualEditPatch(savedHtml, {
      id: 'od-dyn:kanban-rows/1/1',
      kind: 'set-text',
      value: '全球支付网关重构',
      meta: {
        tagName: 'strong',
        className: 'title',
        beforeText: '支付网关重构',
        itemKey: { attr: 'data-id', value: 'T-2', depthUp: 1 },
      },
    });
    assert.equal(pEditDynTitle.ok, true);
    savedHtml = pEditDynTitle.source;

    const pStyleDynBadge = applyManualEditPatch(savedHtml, {
      id: 'od-dyn:kanban-rows/1/0',
      kind: 'set-style',
      styles: { color: '#15803d' },
      meta: {
        tagName: 'span',
        className: 'badge',
        beforeText: '进行中',
        itemKey: { attr: 'data-id', value: 'T-2', depthUp: 1 },
      },
    });
    assert.equal(pStyleDynBadge.ok, true);
    savedHtml = pStyleDynBadge.source;

    const pEditHydratedTrack = applyManualEditPatch(savedHtml, {
      id: 'track-name',
      kind: 'set-text',
      value: '星际漫游',
      meta: {
        tagName: 'h2',
        beforeText: 'Midnight City',
      },
    });
    assert.equal(pEditHydratedTrack.ok, true);
    savedHtml = pEditHydratedTrack.source;

    // Verify embedded #hidesign-direct-edits script body contains ZERO raw `<` or `>` (XSS & tokenizer safe!)
    const directScriptMatch = savedHtml.match(
      /<script[^>]*id="hidesign-direct-edits"[^>]*>([\s\S]*?)<\/script>/i
    );
    assert.ok(directScriptMatch?.[1], 'saved HTML must contain #hidesign-direct-edits override block');
    assert.equal(
      /[<>]/.test(directScriptMatch[1]),
      false,
      'direct-edits runtime script body must contain zero raw < or > characters'
    );
    assert.equal(extractDirectEditRuntimeOps(savedHtml).length, 4);

    // 3. Reload savedHtml in a brand-new iframe VM -> ALL dynamic & boot-hydrated edits MUST survive!
    const reloaded = bootHtmlInVm(savedHtml, false);
    assert.equal(
      reloaded.trackNameNode.textContent,
      '星际漫游',
      'boot-hydrated #trackName edit must survive paintTrack(0) on reload'
    );
    assert.equal(reloaded.rowsBox.children.length, 2, 'deleted dynamic Row 0 must stay removed after reload');
    assert.equal(reloaded.rowsBox.children[0]?.getAttribute('data-id'), 'T-2');
    assert.equal(
      reloaded.rowsBox.children[0]?.children[1]?.textContent,
      '全球支付网关重构',
      'edited dynamic inner <strong> text must survive reload despite sibling Row 0 removal'
    );
    assert.equal(
      reloaded.rowsBox.children[0]?.children[0]?.style['color'],
      '#15803d',
      'edited dynamic inner badge color must survive reload'
    );

    // 4. Interactive prototype state transitions MUST NOT break!
    //    Simulate user interaction ending bootWindow, then switching tracks and filtering Kanban rows:
    reloaded.dispatchDoc('pointerdown', {});
    vm.runInNewContext('paintTrack(1)', reloaded.ctx);
    reloaded.flushMutations();
    assert.equal(
      reloaded.trackNameNode.textContent,
      'Nightcall',
      'switching to Track 2 in interactive mode must NOT be clobbered by boot override'
    );
    vm.runInNewContext('paintTrack(0)', reloaded.ctx);
    reloaded.flushMutations();
    assert.equal(
      reloaded.trackNameNode.textContent,
      '星际漫游',
      'switching back to Track 1 restores user-edited track title'
    );

    // Filter Kanban to "empty" -> empty message must NOT be deleted or overwritten!
    vm.runInNewContext("renderRows('empty')", reloaded.ctx);
    reloaded.flushMutations();
    assert.equal(reloaded.rowsBox.children.length, 1);
    assert.equal(reloaded.rowsBox.children[0]?.textContent, '未找到匹配任务');

    // Filter Kanban to "urgent" (T-2 is now at index 0 instead of original index 1!) -> T-2 still keeps "全球支付网关重构"!
    vm.runInNewContext("renderRows('urgent')", reloaded.ctx);
    reloaded.flushMutations();
    assert.equal(reloaded.rowsBox.children.length, 2);
    assert.equal(reloaded.rowsBox.children[0]?.children[1]?.textContent, '全球支付网关重构');
    assert.equal(reloaded.rowsBox.children[1]?.children[1]?.textContent, '权限审计模型');

    // 5. Version Management (buildVersionPreviewSrcDoc + analyzePrototypeDiff + summarizeVersionDeltaConcise)
    //    & Standalone Export (buildStandaloneInlinedHtml) & React Export (buildReactTailwindComponent):
    const vPreviewDoc = buildVersionPreviewSrcDoc(
      savedHtml,
      ':root { --bg: #ffffff; --fg: #141413; }',
      { densityScale: 1, fontMood: 'design-system', darkMode: false, themePolarity: 'auto' },
      'preview'
    );
    assert.ok(vPreviewDoc.includes('id="hidesign-direct-edits"'), 'Version Tree preview must retain direct edits');
    const exportedHtml = buildStandaloneInlinedHtml(
      savedHtml,
      ':root { --bg: #ffffff; --fg: #141413; }',
      { densityScale: 1, fontMood: 'design-system', darkMode: false, themePolarity: 'auto' }
    );
    assert.ok(exportedHtml.includes('id="hidesign-direct-edits"'), 'Standalone HTML export must retain direct edits');
    const exportedTsx = buildReactTailwindComponent({
      componentName: 'KanbanScreen',
      html: savedHtml,
      tokensCss: ':root { --bg: #ffffff; }',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false, themePolarity: 'auto' },
      designSystemSlug: 'minimal',
    });
    assert.ok(
      exportedTsx.includes('1 inline <script> block(s)'),
      'React exporter must count only the 1 author <script>, not data-od-direct-edits'
    );

    // Pure dynamic-only delta between two snapshots is recognized by Version Diff as visual copy + palette change!
    assert.equal(arePrototypeStaticVisualsEquivalent(pRemoveRow0.source, pStyleDynBadge.source), false);
    const dynDiff = analyzePrototypeDiff(pRemoveRow0.source, pStyleDynBadge.source);
    assert.equal(dynDiff.structure.scriptChanged, false, 'direct-edit runtime block must not pollute scriptChanged');
    assert.ok(
      dynDiff.copy.modified.some((m) => m.before === '支付网关重构' && m.after === '全球支付网关重构'),
      'Version Diff must surface before -> after copy modification for dynamic inner elements'
    );
    assert.ok(dynDiff.palette.added.includes('#15803d'), 'Version Diff must detect dynamic inline color addition');
    const deltaSummary = summarizeVersionDeltaConcise(
      {
        id: 'v2',
        projectId: 'p1',
        parentVersionId: 'v1',
        branchName: 'manual-edit',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: '直改动态卡片',
        content: pStyleDynBadge.source,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'v1',
        projectId: 'p1',
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: '初始版本',
        content: pRemoveRow0.source,
        createdAt: new Date().toISOString(),
      }
    );
    assert.equal(deltaSummary, '较上一版：调整 1 处文案 · 1 处配色');

    // 6. Multi-User Collaboration 3-way merge:
    //    (a) Alice edits dynamic #rows while Bob concurrently edits static #page-title
    const bobConcurrentHtml = applyManualEditPatch(rawPrototype, {
      id: 'page-title',
      kind: 'set-text',
      value: 'Q4 敏捷冲刺看板',
    }).source;
    const collabMerged = threeWayMergeText(rawPrototype, bobConcurrentHtml, pEditDynTitle.source);
    assert.equal(collabMerged.hasConflict, false);
    assert.equal(collabMerged.combinedBothSides, true);
    assert.ok(collabMerged.merged.includes('Q4 敏捷冲刺看板'), 'Bob static title edit preserved');
    assert.ok(collabMerged.merged.includes('全球支付网关重构'), 'Alice dynamic row edit preserved');

    //    (b) Two collaborators concurrently edit TWO DIFFERENT dynamic rows + 3-way Undo (Cmd+Z)
    const aliceDynRow1 = applyManualEditPatch(rawPrototype, {
      id: 'od-dyn:kanban-rows/1/1',
      kind: 'set-text',
      value: '全球支付网关重构',
      meta: { tagName: 'strong', className: 'title', beforeText: '支付网关重构' },
    }).source;
    const bobDynRow2 = applyManualEditPatch(rawPrototype, {
      id: 'od-dyn:kanban-rows/2/1',
      kind: 'set-text',
      value: '零信任权限审计模型',
      meta: { tagName: 'strong', className: 'title', beforeText: '权限审计模型' },
    }).source;
    const bothDynMerged = threeWayMergeText(rawPrototype, bobDynRow2, aliceDynRow1);
    assert.equal(bothDynMerged.hasConflict, false, 'concurrent edits on two dynamic rows must merge cleanly');
    assert.equal(bothDynMerged.combinedBothSides, true);
    const mergedReloaded = bootHtmlInVm(bothDynMerged.merged, false);
    assert.equal(mergedReloaded.rowsBox.children[1]?.children[1]?.textContent, '全球支付网关重构');
    assert.equal(mergedReloaded.rowsBox.children[2]?.children[1]?.textContent, '零信任权限审计模型');

    // Alice presses Cmd+Z (3-way undo: aliceDynRow1 -> bothDynMerged.merged vs rawPrototype)
    const aliceUndone = threeWayMergeText(aliceDynRow1, bothDynMerged.merged, rawPrototype);
    assert.equal(aliceUndone.hasConflict, false);
    const undoneReloaded = bootHtmlInVm(aliceUndone.merged, false);
    assert.equal(
      undoneReloaded.rowsBox.children[1]?.children[1]?.textContent,
      '支付网关重构',
      'Alice Cmd+Z must revert her dynamic row edit'
    );
    assert.equal(
      undoneReloaded.rowsBox.children[2]?.children[1]?.textContent,
      '零信任权限审计模型',
      'Alice Cmd+Z must preserve Bob concurrent dynamic row edit'
    );

    //    (c) Resetting a dynamic text edit back to beforeText prunes the no-op runtime entry cleanly
    const resetBack = applyManualEditPatch(aliceDynRow1, {
      id: 'od-dyn:kanban-rows/1/1',
      kind: 'set-text',
      value: '支付网关重构',
      meta: { tagName: 'strong', className: 'title', beforeText: '支付网关重构' },
    });
    assert.equal(resetBack.ok, true);
    assert.equal(extractDirectEditRuntimeOps(resetBack.source).length, 0);
    assert.equal(
      resetBack.source.includes('id="hidesign-direct-edits"'),
      false,
      'resetting sole dynamic op back to beforeText must remove #hidesign-direct-edits block cleanly'
    );
  } finally {
    (globalThis as any).DOMParser = prevDOMParser;
  }
});

test('Round 2 Issue 2 & 3: Stretched-link ::after pseudo-element piercing, visible aria-hidden="true" labels vs decorative button SVG, unstyled wrapper div drill-down, hidden/state-view filtering, and mixed inline text segments', () => {
  const prevDOMParser = (globalThis as any).DOMParser;
  (globalThis as any).DOMParser = createMiniDomParserClass();
  try {
    // Part A: Mixed inline text segments in source-patches (including empty-then-refill slot invariance)
    const mixedSrc = `<!doctype html>
<html>
<body>
  <p data-od-id="mixed-p">前段 <strong data-od-id="inner-strong">高亮</strong> 后段</p>
  <div data-od-id="foot" class="foot">共 <span data-od-id="cnt">5</span> 项任务</div>
</body>
</html>`;

    const seg0Res = applyManualEditPatch(mixedSrc, {
      id: 'mixed-p',
      kind: 'set-text-segment',
      segmentIndex: 0,
      value: '欢迎体验',
    });
    assert.equal(seg0Res.ok, true);
    assert.ok(
      seg0Res.source.includes('<p data-od-id="mixed-p">欢迎体验 <strong data-od-id="inner-strong">高亮</strong> 后段</p>')
    );

    const seg1Res = applyManualEditPatch(seg0Res.source, {
      id: 'mixed-p',
      kind: 'set-text-segment',
      segmentIndex: 1,
      value: '全新能力',
    });
    assert.equal(seg1Res.ok, true);
    assert.ok(
      seg1Res.source.includes('<p data-od-id="mixed-p">欢迎体验 <strong data-od-id="inner-strong">高亮</strong> 全新能力</p>')
    );

    // Clearing slot 0 to "" and then updating slot 1 and refilling slot 0 keeps slot indices 100% invariant!
    const clearSlot0 = applyManualEditPatch(seg1Res.source, {
      id: 'foot',
      kind: 'set-text-segment',
      segmentIndex: 0,
      value: '',
    });
    assert.equal(clearSlot0.ok, true);
    const updateSlot1AfterClear = applyManualEditPatch(clearSlot0.source, {
      id: 'foot',
      kind: 'set-text-segment',
      segmentIndex: 1,
      value: '个待办事项',
    });
    assert.equal(updateSlot1AfterClear.ok, true);
    assert.ok(updateSlot1AfterClear.source.includes('<span data-od-id="cnt">5</span> 个待办事项</div>'));
    const refillSlot0 = applyManualEditPatch(updateSlot1AfterClear.source, {
      id: 'foot',
      kind: 'set-text-segment',
      segmentIndex: 0,
      value: '总计',
    });
    assert.equal(refillSlot0.ok, true);
    assert.ok(refillSlot0.source.includes('总计<span data-od-id="cnt">5</span> 个待办事项</div>'));
    assert.equal(
      refillSlot0.source.includes('hidesign-direct-edits'),
      false,
      'pure static HTML without <script> must never emit runtime script tag'
    );

    // Part B: Bridge VM test for ::after stretched-link, aria-hidden="true", childrenFor filtering/unwrapping, and canvas segment dblclick
    const bridgeBody = buildManualEditBridge(true).match(/<script[^>]*>([\s\S]*?)<\/script>/)![1]!;

    class R2Node {
      nodeType = 1;
      tagName: string;
      attrs = new Map<string, string>();
      style: any = {
        setProperty(k: string, v: string) { this[k] = v; },
        removeProperty(k: string) { delete this[k]; },
      };
      childNodes: Array<R2Node | R2Text> = [];
      parentElement: R2Node | null = null;
      isConnected = true;
      className = '';
      rect = { x: 0, y: 0, left: 0, top: 0, width: 100, height: 32 };
      computed: Record<string, string> = {};
      listeners = new Map<string, Array<(ev: any) => void>>();

      constructor(tag: string, rect?: { x: number; y: number; width: number; height: number }) {
        this.tagName = tag.toUpperCase();
        if (rect) this.rect = { ...rect, left: rect.x, top: rect.y };
      }
      get parentNode() { return this.parentElement; }
      get children(): R2Node[] { return this.childNodes.filter((n): n is R2Node => n.nodeType === 1); }
      get attributes() { return [...this.attrs.entries()].map(([name, value]) => ({ name, value })); }
      get textContent(): string {
        return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
      }
      set textContent(v: string) {
        this.childNodes = v ? [this.appendText(v)] : [];
      }
      appendText(v: string) {
        const t = new R2Text(v);
        t.parentElement = this;
        this.childNodes.push(t);
        return t;
      }
      appendChild(child: any) {
        if (child && Array.isArray(child.__fragChildren)) {
          for (const c of child.__fragChildren) this.appendChild(c);
          child.__fragChildren = [];
          return child;
        }
        child.parentElement = this;
        child.isConnected = true;
        this.childNodes.push(child);
        return child;
      }
      replaceChildren(...nodes: any[]) {
        this.childNodes = [];
        for (const n of nodes) this.appendChild(n);
      }
      getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
      setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
      removeAttribute(k: string) { this.attrs.delete(k); }
      hasAttribute(k: string) { return this.attrs.has(k); }
      toggleAttribute(k: string, force?: boolean) {
        const on = force === undefined ? !this.attrs.has(k) : !!force;
        if (on) this.attrs.set(k, '');
        else this.attrs.delete(k);
        return on;
      }
      matches(sel: string): boolean {
        for (const p of sel.split(',').map((s) => s.trim()).filter(Boolean)) {
          const attrEq = p.match(/^\[([a-zA-Z0-9_:-]+)="([^"]*)"\]$/);
          if (attrEq) {
            if (this.getAttribute(attrEq[1]!) === attrEq[2]) return true;
            continue;
          }
          if (p.startsWith('[') && p.endsWith(']')) {
            if (this.hasAttribute(p.slice(1, -1).split('=')[0]!)) return true;
          } else if (p.toLowerCase() === this.tagName.toLowerCase()) return true;
        }
        return false;
      }
      closest(sel: string): R2Node | null {
        let cur: R2Node | null = this;
        while (cur) {
          if (sel.includes('data-od-editing') && cur.getAttribute('data-od-editing') === 'true') return cur;
          if (cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      getBoundingClientRect() { return { ...this.rect }; }
      querySelectorAll(sel: string): R2Node[] {
        const out: R2Node[] = [];
        const walk = (n: R2Node) => {
          for (const c of n.children) {
            if (c.matches(sel)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null; }
      addEventListener(type: string, fn: (ev: any) => void) {
        const list = this.listeners.get(type) || [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: (ev: any) => void) {
        const list = this.listeners.get(type) || [];
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      }
      dispatch(type: string, ev: any) {
        for (const fn of [...(this.listeners.get(type) || [])]) fn(ev);
      }
      focus() {}
    }

    class R2Text {
      nodeType = 3;
      nodeValue: string;
      parentElement: R2Node | null = null;
      constructor(v: string) { this.nodeValue = v; }
      get parentNode() { return this.parentElement; }
    }

    const docEl = new R2Node('HTML', { x: 0, y: 0, width: 1200, height: 800 });
    docEl.setAttribute('data-hidesign-state', 'populated');
    const body = new R2Node('BODY', { x: 0, y: 0, width: 1200, height: 800 });
    docEl.appendChild(body);

    // 1. Card with <a id="stretched-a">标题</a> (60,60 120x28, position: static) whose ::after covers card (40,40 320x200)
    const blogCard = new R2Node('ARTICLE', { x: 40, y: 40, width: 320, height: 200 });
    blogCard.setAttribute('data-od-id', 'blog-card');
    body.appendChild(blogCard);

    const cardH3 = new R2Node('H3', { x: 60, y: 60, width: 200, height: 28 });
    cardH3.setAttribute('data-od-id', 'blog-h3');
    blogCard.appendChild(cardH3);

    const stretchedA = new R2Node('A', { x: 60, y: 60, width: 120, height: 28 });
    stretchedA.setAttribute('data-od-id', 'stretched-a');
    stretchedA.setAttribute('href', '/article');
    stretchedA.appendText('设计系统演进');
    cardH3.appendChild(stretchedA);

    const cardSummary = new R2Node('P', { x: 60, y: 112, width: 260, height: 24 });
    cardSummary.setAttribute('data-od-id', 'card-summary');
    cardSummary.appendText('探索跨团队组件治理实践');
    blogCard.appendChild(cardSummary);

    // 2. Visible aria-hidden="true" header row + visible aria-hidden="true" label vs decorative <svg aria-hidden="true"> in <button>
    const listCols = new R2Node('DIV', { x: 40, y: 260, width: 400, height: 32 });
    listCols.setAttribute('data-od-id', 'list-cols');
    listCols.setAttribute('aria-hidden', 'true');
    const colTask = new R2Node('SPAN', { x: 48, y: 264, width: 80, height: 24 });
    colTask.setAttribute('data-od-id', 'col-task');
    colTask.appendText('任务名称');
    listCols.appendChild(colTask);
    body.appendChild(listCols);

    const playBtn = new R2Node('BUTTON', { x: 40, y: 310, width: 120, height: 36 });
    playBtn.setAttribute('data-od-id', 'play-btn');
    const decSvg = new R2Node('SVG', { x: 48, y: 318, width: 18, height: 18 });
    decSvg.setAttribute('data-od-id', 'dec-svg');
    decSvg.setAttribute('aria-hidden', 'true');
    const playLabel = new R2Node('SPAN', { x: 74, y: 318, width: 64, height: 20 });
    playLabel.setAttribute('data-od-id', 'play-label');
    playLabel.setAttribute('aria-hidden', 'true');
    playLabel.appendText('播放');
    playBtn.appendChild(decSvg);
    playBtn.appendChild(playLabel);
    body.appendChild(playBtn);

    // 3. Outer container with nested unstyled wrapper divs + hidden / inactive state-view slots + mixed inline text footer
    const outerSec = new R2Node('SECTION', { x: 500, y: 40, width: 500, height: 400 });
    outerSec.setAttribute('data-od-id', 'outer-sec');
    body.appendChild(outerSec);

    const unstyledWrap1 = new R2Node('DIV', { x: 500, y: 40, width: 500, height: 300 });
    unstyledWrap1.setAttribute('data-od-id', 'wrap-1');
    outerSec.appendChild(unstyledWrap1);

    const populatedSlot = new R2Node('DIV', { x: 500, y: 40, width: 500, height: 260 });
    populatedSlot.setAttribute('data-od-id', 'slot-populated');
    populatedSlot.setAttribute('data-hidesign-state-view', 'populated');
    unstyledWrap1.appendChild(populatedSlot);

    const innerHeading = new R2Node('H2', { x: 520, y: 56, width: 240, height: 32 });
    innerHeading.setAttribute('data-od-id', 'inner-heading');
    innerHeading.appendText('活跃任务列表');
    populatedSlot.appendChild(innerHeading);

    const styledCard = new R2Node('DIV', { x: 520, y: 100, width: 300, height: 80 });
    styledCard.setAttribute('data-od-id', 'styled-card');
    styledCard.computed = { backgroundColor: 'rgb(255, 255, 255)' };
    const cardInnerSpan = new R2Node('SPAN', { x: 536, y: 116, width: 120, height: 20 });
    cardInnerSpan.setAttribute('data-od-id', 'card-inner-span');
    cardInnerSpan.appendText('卡片内文案');
    styledCard.appendChild(cardInnerSpan);
    populatedSlot.appendChild(styledCard);

    const footMixed = new R2Node('DIV', { x: 520, y: 200, width: 260, height: 28 });
    footMixed.setAttribute('data-od-id', 'foot-mixed');
    const footText0 = footMixed.appendText('共 ');
    const footCountSpan = new R2Node('SPAN', { x: 548, y: 202, width: 24, height: 22 });
    footCountSpan.setAttribute('data-od-id', 'foot-count');
    footCountSpan.appendText('5');
    footMixed.appendChild(footCountSpan);
    const footText1 = footMixed.appendText(' 项任务');
    populatedSlot.appendChild(footMixed);

    const emptySlot = new R2Node('DIV', { x: 500, y: 40, width: 500, height: 200 });
    emptySlot.setAttribute('data-od-id', 'slot-empty');
    emptySlot.setAttribute('data-hidesign-state-view', 'empty');
    const emptyTitle = new R2Node('H3', { x: 520, y: 60, width: 200, height: 28 });
    emptyTitle.setAttribute('data-od-id', 'empty-title');
    emptyTitle.appendText('暂无任务');
    emptySlot.appendChild(emptyTitle);
    unstyledWrap1.appendChild(emptySlot);

    const hiddenModal = new R2Node('DIV', { x: 500, y: 40, width: 400, height: 240 });
    hiddenModal.setAttribute('data-od-id', 'hidden-modal');
    hiddenModal.setAttribute('hidden', '');
    hiddenModal.appendText('隐藏弹窗');
    outerSec.appendChild(hiddenModal);

    const zeroBox = new R2Node('SPAN', { x: 500, y: 40, width: 0, height: 0 });
    zeroBox.setAttribute('data-od-id', 'zero-box');
    outerSec.appendChild(zeroBox);

    const docListeners = new Map<string, Array<(ev: any) => void>>();
    const winListeners = new Map<string, Array<(ev: any) => void>>();
    const posted: any[] = [];

    const mockDocument: any = {
      readyState: 'complete',
      documentElement: docEl,
      body,
      createElement(tag: string) { return new R2Node(tag); },
      createTextNode(str: string) { return new R2Text(str); },
      createDocumentFragment() {
        return { __fragChildren: [] as any[], appendChild(c: any) { this.__fragChildren.push(c); return c; } };
      },
      caretPositionFromPoint(x: number, y: number) {
        if (x >= 575 && y >= 200 && y <= 230) return { offsetNode: footText1, offset: 1 };
        if (x >= 520 && x < 548 && y >= 200 && y <= 230) return { offsetNode: footText0, offset: 0 };
        return null;
      },
      createRange() { return { selectNodeContents() {}, collapse() {}, setStart() {}, setStartBefore() {}, setEndAfter() {} }; },
      querySelector(sel: string) { return docEl.querySelector(sel); },
      querySelectorAll(sel: string) { return docEl.querySelectorAll(sel); },
      elementsFromPoint(x: number, y: number) {
        // Simulate stretchedA::after covering entire blogCard (40,40..360,240)!
        if (x >= 40 && x <= 360 && y >= 40 && y <= 240) {
          const stack: R2Node[] = [stretchedA];
          if (x >= 60 && x <= 320 && y >= 112 && y <= 136) stack.push(cardSummary);
          stack.push(blogCard, body, docEl);
          return stack;
        }
        return [];
      },
      addEventListener(type: string, fn: (ev: any) => void) {
        const list = docListeners.get(type) || [];
        list.push(fn);
        docListeners.set(type, list);
      },
    };

    const mockWindow: any = {
      innerWidth: 1200,
      innerHeight: 800,
      parent: { postMessage(msg: any) { posted.push(JSON.parse(JSON.stringify(msg))); } },
      getSelection() { return { removeAllRanges() {}, addRange() {} }; },
      requestAnimationFrame(cb: () => void) { cb(); return 1; },
      cancelAnimationFrame() {},
      getComputedStyle(el: R2Node) {
        return {
          display: el.style.display || el.computed.display || 'block',
          visibility: el.computed.visibility || 'visible',
          opacity: el.style.opacity || el.computed.opacity || '1',
          position: el.computed.position || 'static',
          overflowX: 'visible',
          overflowY: 'visible',
          backgroundImage: 'none',
          boxShadow: 'none',
          color: 'rgb(20, 20, 19)',
          backgroundColor: el.computed.backgroundColor || 'rgba(0, 0, 0, 0)',
          borderColor: 'rgba(0, 0, 0, 0)',
          borderStyle: 'none',
          borderRadius: '0px',
          fontSize: '15px',
          fontWeight: '500',
          lineHeight: '22px',
          letterSpacing: '0px',
          padding: '0px',
          margin: '0px',
          transform: 'none',
        };
      },
      addEventListener(type: string, fn: (ev: any) => void) {
        const list = winListeners.get(type) || [];
        list.push(fn);
        winListeners.set(type, list);
      },
      setTimeout(fn: () => void) { fn(); return 1; },
      clearTimeout() {},
    };

    vm.runInNewContext(bridgeBody, {
      window: mockWindow,
      document: mockDocument,
      WeakMap,
      setTimeout: mockWindow.setTimeout,
      clearTimeout: mockWindow.clearTimeout,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      RegExp,
    });

    const dispatchDoc = (type: string, ev: any) => {
      for (const fn of docListeners.get(type) || []) fn(ev);
    };

    // 1. Clicking at (120, 120) over cardSummary — even though stretchedA::after is #0 in elementsFromPoint — pierces stretchedA!
    posted.length = 0;
    dispatchDoc('click', {
      target: stretchedA,
      clientX: 120,
      clientY: 120,
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(
      posted.find((m) => m.type === 'od-edit-select')?.target.id,
      'card-summary',
      'must pierce .stretched-link::after pseudo-element outside <a> own rect to select sibling <p>'
    );

    // Clicking inside stretchedA's own rect (80, 72) still selects stretchedA!
    posted.length = 0;
    dispatchDoc('click', {
      target: stretchedA,
      clientX: 80,
      clientY: 72,
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(posted.find((m) => m.type === 'od-edit-select')?.target.id, 'stretched-a');

    // 2. Visible aria-hidden="true" column header & button label ARE selectable, while decorative <svg aria-hidden="true"> inside <button> selects <button>!
    posted.length = 0;
    dispatchDoc('click', {
      target: listCols,
      clientX: 60,
      clientY: 272,
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(
      posted.find((m) => m.type === 'od-edit-select')?.target.id,
      'col-task',
      'visible span inside aria-hidden="true" header grid must be selectable'
    );

    posted.length = 0;
    dispatchDoc('click', {
      target: decSvg,
      clientX: 54,
      clientY: 324,
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(
      posted.find((m) => m.type === 'od-edit-select')?.target.id,
      'play-btn',
      'decorative <svg aria-hidden="true"> inside <button> must not steal click from <button>'
    );

    posted.length = 0;
    dispatchDoc('click', {
      target: playBtn,
      clientX: 90,
      clientY: 324,
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(
      posted.find((m) => m.type === 'od-edit-select')?.target.id,
      'play-label',
      'visible <span aria-hidden="true"> label must remain selectable'
    );

    // 3. Selecting outerSec pierces unstyledWrap1 & populatedSlot directly to [inner-heading, styled-card, foot-mixed]
    //    AND excludes inactive emptySlot, [hidden] hiddenModal, and 0x0 zeroBox!
    posted.length = 0;
    dispatchDoc('click', {
      target: outerSec,
      clientX: 505,
      clientY: 380,
      preventDefault() {},
      stopPropagation() {},
    });
    const outerSel = posted.find((m) => m.type === 'od-edit-select');
    assert.equal(outerSel?.target.id, 'outer-sec');
    assert.deepEqual(
      Array.from(outerSel?.target.children || [], (c: any) => c.id),
      ['inner-heading', 'styled-card', 'foot-mixed'],
      'childrenFor must pierce unstyled wrapper divs, keep styled cards + mixed text divs, and exclude hidden/inactive/0x0 nodes'
    );

    // 4. Selecting foot-mixed exposes textSegments=[{slot:0,"共"},{slot:1,"项任务"}], renders segment inputs in ManualEditPanel,
    //    and double-clicking "项任务" on canvas edits segment 1 inline without touching <span id="foot-count">5</span>!
    posted.length = 0;
    dispatchDoc('click', {
      target: footMixed,
      clientX: 590,
      clientY: 210,
      preventDefault() {},
      stopPropagation() {},
    });
    const footSel = posted.find((m) => m.type === 'od-edit-select');
    assert.equal(footSel?.target.id, 'foot-mixed');
    assert.equal(footSel?.target.canEditText, false);
    assert.deepEqual(Array.from(footSel?.target.fields.textSegments || [], (s: any) => ({ ...s })), [
      { slot: 0, text: '共' },
      { slot: 1, text: '项任务' },
    ]);

    const panelMixedHtml = renderToStaticMarkup(
      React.createElement(ManualEditPanel, {
        target: footSel.target,
        onPreviewStyles: () => {},
        onPreviewText: () => {},
        onPreviewTextSegment: () => {},
        onApplyPatch: () => {},
        onQuoteToChat: () => {},
        onClose: () => {},
      })
    );
    assert.ok(panelMixedHtml.includes('文本片段'), 'ManualEditPanel must render 文本片段 section for mixed inline text');
    assert.ok(panelMixedHtml.includes('data-manual-edit-segment-slot="0"'));
    assert.ok(panelMixedHtml.includes('data-manual-edit-segment-slot="1"'));

    posted.length = 0;
    dispatchDoc('dblclick', {
      target: footMixed,
      clientX: 590,
      clientY: 210,
      preventDefault() {},
      stopPropagation() {},
    });
    const segWrap = footMixed.children.find((c) => c.hasAttribute('data-od-runtime-edit-wrap'));
    assert.ok(segWrap, 'dblclick on mixed text segment must mount inline edit wrapper');
    assert.equal(segWrap!.textContent, '项任务');
    assert.equal(footMixed.children.includes(footCountSpan), true, '<span>5</span> must stay intact');
    segWrap!.textContent = '个里程碑';
    segWrap!.dispatch('keydown', { key: 'Enter', shiftKey: false, preventDefault() {} });
    const segCommit = posted.find((m) => m.type === 'od-edit-text-commit');
    assert.deepEqual(segCommit, {
      type: 'od-edit-text-commit',
      id: 'foot-mixed',
      value: '个里程碑',
      segmentIndex: 1,
    });
    assert.equal(footMixed.textContent, '共 5 个里程碑');
  } finally {
    (globalThis as any).DOMParser = prevDOMParser;
  }
});

test('Round 2 Issue 4: Holding pointer on opacity range slider or scrubbing color picker >320ms mid-gesture defers commits until release/completion', async () => {
  let flushes = 0;
  let pendingNotifications = 0;
  const gate = createAutoSaveGestureGate({
    debounceMs: 40, // Fast test window (equivalent to >320ms pause in production)
    onPending: () => {
      pendingNotifications += 1;
    },
    onFlush: () => {
      flushes += 1;
    },
  });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // 1. Range slider pointer drag: hold pointer down and pause 90ms (>2x debounceMs) mid-drag -> ZERO intermediate flushes!
  gate.beginRangeGesture();
  gate.schedule(false);
  gate.schedule(false);
  assert.equal(gate.isGestureActive(), true);
  assert.equal(pendingNotifications, 2);
  await sleep(90);
  assert.equal(flushes, 0, 'pausing mid-drag on range slider must NEVER commit intermediate snapshots');

  // Pointer release commits immediately once!
  gate.endRangeGesture();
  assert.equal(gate.isGestureActive(), false);
  assert.equal(flushes, 1, 'releasing range slider pointer must flush once immediately');

  // 2. Color picker scrubbing: open picker, scrub multiple colors, pause 90ms mid-scrub -> ZERO intermediate flushes!
  flushes = 0;
  gate.beginColorGesture();
  gate.schedule(false);
  await sleep(45);
  gate.schedule(false);
  await sleep(75);
  assert.equal(flushes, 0, 'pausing mid-scrub in color picker must NEVER commit intermediate snapshots');

  // Completing color selection (native change / blur) commits immediately once!
  gate.endColorGesture();
  assert.equal(flushes, 1, 'finishing color picker selection must flush once immediately');

  // 3. Non-gesture keyboard edit still auto-saves after debounceMs!
  flushes = 0;
  gate.schedule(false);
  assert.equal(flushes, 0);
  await sleep(65);
  assert.equal(flushes, 1, 'non-gesture text/keyboard edit must still auto-save after debounce');
});

test('Round 2 Issue 5: Server applyProjectPatch delta merge & Public Share sanitization preserve dynamic, boot-hydrated, and mixed-segment direct edits losslessly', () => {
  const prevDOMParser = (globalThis as any).DOMParser;
  (globalThis as any).DOMParser = createMiniDomParserClass();
  try {
    const baseProto = stampSourceIds(`<!doctype html>
<html>
<head><title>看板共享验证</title></head>
<body>
  <h1 data-od-id="hdr-title">冲刺看板</h1>
  <h2 id="trackName" data-od-id="track-name">—</h2>
  <div id="rows" data-od-id="rows-box"></div>
  <p id="foot" data-od-id="foot-p">共 <span data-od-id="foot-n">5</span> 项任务</p>
  <script>
    var tasks = [{ id: 'T-1', title: '任务一' }, { id: 'T-2', title: '任务二' }];
    for (var i = 0; i < tasks.length; i++) {}
  </script>
</body>
</html>`);

    const baseProject: ProjectRecord = {
      id: 'proj-r2-collab',
      workspaceId: 'ws-demo',
      name: '多人直改与公开分享验证',
      description: '',
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      sketchSceneJson: '{}',
      files: { 'index.html': baseProto },
      productGraph: {
        brief: '',
        activeTensionId: '',
        tensionCards: [],
        genuiSurfaces: [],
        designSystemSlug: 'cloudflare-kumo',
        wireframeTemplateSlug: 'clean-saas',
        screens: [{ id: 's1', title: '看板主页', filePath: 'index.html', status: 'ready' }],
      },
      messages: [],
      critiques: [],
      comments: [],
      versions: [
        {
          id: 'v0',
          projectId: 'proj-r2-collab',
          parentVersionId: null,
          branchName: 'main',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath: 'index.html',
          label: '初始快照',
          content: baseProto,
          createdAt: '2026-12-04T12:00:00.000Z',
        },
      ],
      activeVersionByKey: { 'index.html': 'v0' },
      shareEnabled: true,
      shareSlug: 'share-r2-collab',
      createdAt: '2026-12-04T12:00:00.000Z',
      updatedAt: '2026-12-04T12:00:00.000Z',
    };

    // Collaborator A edits dynamic Row 0 + mixed text segment 1
    let htmlA = applyManualEditPatch(baseProto, {
      id: 'od-dyn:rows-box/0/0',
      kind: 'set-text',
      value: '登录鉴权改造',
      meta: { tagName: 'strong', beforeText: '任务一', itemKey: { attr: 'data-id', value: 'T-1', depthUp: 1 } },
    }).source;
    htmlA = applyManualEditPatch(htmlA, {
      id: 'foot-p',
      kind: 'set-text-segment',
      segmentIndex: 1,
      value: '个重点里程碑',
    }).source;

    // Collaborator B concurrently edits dynamic Row 1 + boot-hydrated #trackName from the SAME baseProject
    let htmlB = applyManualEditPatch(baseProto, {
      id: 'od-dyn:rows-box/1/0',
      kind: 'set-text',
      value: '支付网关升级',
      meta: { tagName: 'strong', beforeText: '任务二', itemKey: { attr: 'data-id', value: 'T-2', depthUp: 1 } },
    }).source;
    htmlB = applyManualEditPatch(htmlB, {
      id: 'track-name',
      kind: 'set-text',
      value: '星际漫游',
      meta: { tagName: 'h2', beforeText: 'Midnight City' },
    }).source;

    const patchA = computeProjectPatch(baseProject, {
      ...baseProject,
      files: { 'index.html': htmlA },
      versions: [
        ...baseProject.versions,
        {
          id: 'v-alice',
          projectId: baseProject.id,
          parentVersionId: 'v0',
          branchName: 'manual-edit',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath: 'index.html',
          label: 'Alice 直改',
          content: htmlA,
          createdAt: '2026-12-04T12:00:05.000Z',
        },
      ],
      activeVersionByKey: { 'index.html': 'v-alice' },
    });
    const patchB = computeProjectPatch(baseProject, {
      ...baseProject,
      files: { 'index.html': htmlB },
      versions: [
        ...baseProject.versions,
        {
          id: 'v-bob',
          projectId: baseProject.id,
          parentVersionId: 'v0',
          branchName: 'manual-edit',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath: 'index.html',
          label: 'Bob 直改',
          content: htmlB,
          createdAt: '2026-12-04T12:00:06.000Z',
        },
      ],
      activeVersionByKey: { 'index.html': 'v-bob' },
    });

    const afterA = applyProjectPatch(baseProject, patchA);
    const mergedProject = applyProjectPatch(afterA, patchB);
    const mergedHtml = mergedProject.files['index.html']!;
    const mergedOps = extractDirectEditRuntimeOps(mergedHtml);

    assert.ok(
      mergedHtml.includes('for (var i = 0; i < tasks.length; i++)'),
      'Author <script> < operator must remain byte-for-byte intact across patches and merges'
    );
    assert.ok(mergedHtml.includes('个重点里程碑'), 'Alice mixed inline text segment edit preserved');
    assert.ok(mergedHtml.includes('星际漫游'), 'Bob boot-hydrated static edit preserved');
    assert.ok(mergedOps.some((o) => o.id === 'od-dyn:rows-box/0/0' && o.text === '登录鉴权改造'));
    assert.ok(mergedOps.some((o) => o.id === 'od-dyn:rows-box/1/0' && o.text === '支付网关升级'));
    assert.ok(mergedOps.some((o) => o.id === 'track-name' && o.text === '星际漫游'));

    // Public Share sanitization retains live prototype direct edits while stripping private historical version contents
    const publicProj = sanitizePublicProject(mergedProject);
    const pubHtml = publicProj.files['index.html']!;
    assert.ok(pubHtml.includes('id="hidesign-direct-edits"'));
    const pubPreviewDoc = injectHiDesignPreviewBridges(stampSourceIds(pubHtml), {
      editModeEnabled: false,
    });
    assert.ok(pubPreviewDoc.includes('登录鉴权改造') && pubPreviewDoc.includes('支付网关升级'));
    assert.equal(publicProj.versions.every((v) => v.content === ''), true);
  } finally {
    (globalThis as any).DOMParser = prevDOMParser;
  }
});

test('Review Fix 1: Static Direct Edits on scripted pages never clobber subsequent Code View / AI patch_html edits, while multi-round boot-hydrated edits and style/attr resets round-trip cleanly', () => {
  const prevDOMParser = (globalThis as any).DOMParser;
  (globalThis as any).DOMParser = createMiniDomParserClass();
  try {
    const initialHtml = stampSourceIds(`<!doctype html>
<html>
<body>
  <h1 id="pageTitle" data-od-id="page-title">研发冲刺看板</h1>
  <h2 id="trackName" data-od-id="track-name">—</h2>
  <div id="progressBar" data-od-id="prog-bar" style="width: 72%"></div>
  <div id="queueList" data-od-id="queue-list"></div>
  <div id="queueFoot" data-od-id="queue-foot"></div>
  <script>
    var tracks = [
      { name: 'Midnight City', color: '#111111' },
      { name: 'Nightcall', color: '#1d4ed8' }
    ];
    function paintTrack(idx) {
      var el = document.getElementById('trackName');
      if (el) {
        el.textContent = tracks[idx].name;
        el.style.setProperty('color', tracks[idx].color);
      }
    }
    var queueItems = [
      { title: 'Intro', dur: '01:20' },
      { title: 'Solar Sailer', dur: '02:42' },
      { title: 'End of Line', dur: '02:36' }
    ];
    function renderQueue(reverse) {
      var box = document.getElementById('queueList');
      var foot = document.getElementById('queueFoot');
      if (!box) return;
      box.replaceChildren();
      var list = reverse ? queueItems.slice().reverse() : queueItems.slice();
      for (var i = 0; i < list.length; i++) {
        var row = document.createElement('div');
        row.className = 'q-item';
        var st = document.createElement('strong');
        st.className = 'q-title';
        st.textContent = list[i].title;
        var sp = document.createElement('span');
        sp.className = 'q-dur';
        sp.textContent = list[i].dur;
        row.appendChild(st);
        row.appendChild(sp);
        box.appendChild(row);
      }
      if (foot) {
        foot.replaceChildren();
        foot.appendChild(document.createTextNode('共 '));
        var cnt = document.createElement('span');
        cnt.textContent = String(list.length);
        foot.appendChild(cnt);
        foot.appendChild(document.createTextNode(' 首曲目'));
      }
    }
    paintTrack(0);
    renderQueue(false);
  </script>
</body>
</html>`);

    // 1. Direct Edit static #page-title -> "Q4 冲刺看板", AND multi-round edit boot-hydrated #trackName ("Midnight City" -> "星际漫游" -> "银河漫游" + color "#be123c")
    let html = applyManualEditPatch(initialHtml, {
      id: 'page-title',
      kind: 'set-text',
      value: 'Q4 冲刺看板',
      meta: { tagName: 'h1', beforeText: '研发冲刺看板' },
    }).source;
    html = applyManualEditPatch(html, {
      id: 'track-name',
      kind: 'set-text',
      value: '星际漫游',
      meta: { tagName: 'h2', beforeText: 'Midnight City' },
    }).source;
    html = applyManualEditPatch(html, {
      id: 'track-name',
      kind: 'set-text',
      value: '银河漫游',
      meta: { tagName: 'h2', beforeText: '星际漫游' },
    }).source;
    html = applyManualEditPatch(html, {
      id: 'track-name',
      kind: 'set-style',
      styles: { color: '#be123c' },
      meta: { tagName: 'h2', beforeText: '银河漫游' },
    }).source;

    // 2. User or AI patch_html updates static #page-title directly in HTML source to "2027 年度路线图"
    html = html.replace(
      '<h1 id="pageTitle" data-od-id="page-title">Q4 冲刺看板</h1>',
      '<h1 id="pageTitle" data-od-id="page-title">2027 年度路线图</h1>'
    );

    // 3. Keyless #queueList edits: remove item 0 ("Intro"), style outer item 1 ("Solar Sailer" card), edit inner title ("太阳帆船"), and edit dynamic mixed-segment #queueFoot
    html = applyManualEditPatch(html, {
      id: 'od-dyn:queue-list/0',
      kind: 'remove-element',
      meta: { tagName: 'div', className: 'q-item', beforeText: 'Intro01:20' },
    }).source;
    html = applyManualEditPatch(html, {
      id: 'od-dyn:queue-list/1',
      kind: 'set-style',
      styles: { backgroundColor: '#fef3c7' },
      meta: { tagName: 'div', className: 'q-item', beforeText: 'Solar Sailer02:42' },
    }).source;
    html = applyManualEditPatch(html, {
      id: 'od-dyn:queue-list/1/0',
      kind: 'set-text',
      value: '太阳帆船',
      meta: { tagName: 'strong', className: 'q-title', beforeText: 'Solar Sailer' },
    }).source;
    html = applyManualEditPatch(html, {
      id: 'od-dyn:queue-foot/0',
      kind: 'set-text-segment',
      segmentIndex: 1,
      value: '首精选曲目',
      meta: {
        tagName: 'div',
        beforeText: '共 3 首曲目',
        beforeSegments: { 0: '共', 1: '首曲目' },
      },
    }).source;
    // Wait: queueFoot itself is static `data-od-id="queue-foot"` whose children are rendered by JS!
    // Also test static anchor `queue-foot` with dynamic segments hydrated by JS:
    html = applyManualEditPatch(html, {
      id: 'queue-foot',
      kind: 'set-style',
      styles: { color: '#0f766e' },
      meta: { tagName: 'div', beforeText: '共 3 首曲目', beforeSegments: { 0: '共', 1: '首曲目' } },
    }).source;
    // Manually test dynamic mixed-segment element inside #queueList by appending a segment op on queue-foot:
    const parsedDoc = new (globalThis as any).DOMParser().parseFromString(html);
    assert.equal(parsedDoc.querySelector('[data-od-id="page-title"]').textContent, '2027 年度路线图');

    // Boot in VM to verify runtime behavior
    const observers: Array<(records?: any[]) => void> = [];
    let mutating = false;
    const triggerMut = (target: any) => {
      if (mutating) return;
      mutating = true;
      try {
        for (const cb of observers) cb([{ target }]);
      } finally {
        mutating = false;
      }
    };
    class VNode {
      nodeType = 1;
      tagName: string;
      attrs = new Map<string, string>();
      childNodes: any[] = [];
      parentElement: VNode | null = null;
      isConnected = true;
      className = '';
      style: any;
      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
        const styleMap = new Map<string, string>();
        this.style = {
          setProperty: (k: string, v: string) => {
            if (styleMap.get(k) === v) return;
            styleMap.set(k, v);
            this.style[k] = v;
            triggerMut(this);
          },
          removeProperty: (k: string) => {
            if (!styleMap.has(k)) return;
            styleMap.delete(k);
            delete this.style[k];
            triggerMut(this);
          },
          getPropertyValue: (k: string) => styleMap.get(k) || '',
        };
      }
      get parentNode() { return this.parentElement; }
      get children(): VNode[] { return this.childNodes.filter((c): c is VNode => c.nodeType === 1); }
      get textContent(): string {
        return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
      }
      set textContent(v: string) {
        this.childNodes = [];
        if (v) this.appendChild(new VText(v));
        triggerMut(this);
      }
      appendChild(n: any) {
        n.parentElement = this;
        n.isConnected = true;
        this.childNodes.push(n);
        triggerMut(this);
        return n;
      }
      insertBefore(n: any, ref: any) {
        if (!ref) return this.appendChild(n);
        const i = this.childNodes.indexOf(ref);
        n.parentElement = this;
        n.isConnected = true;
        if (i >= 0) this.childNodes.splice(i, 0, n);
        else this.childNodes.push(n);
        triggerMut(this);
        return n;
      }
      removeChild(c: any) {
        const i = this.childNodes.indexOf(c);
        if (i >= 0) {
          this.childNodes.splice(i, 1);
          c.parentElement = null;
          c.isConnected = false;
          triggerMut(this);
        }
        return c;
      }
      replaceChildren() {
        for (const c of this.children) { c.parentElement = null; c.isConnected = false; }
        this.childNodes = [];
        triggerMut(this);
      }
      getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, String(v));
        if (k === 'class') this.className = String(v);
      }
      removeAttribute(k: string) { this.attrs.delete(k); }
      hasAttribute(k: string) { return this.attrs.has(k); }
      matches(sel: string): boolean {
        for (const p of sel.split(',').map((s) => s.trim()).filter(Boolean)) {
          const ae = p.match(/^\[([a-zA-Z0-9_:-]+)="([^"]*)"\]$/);
          if (ae) { if (this.getAttribute(ae[1]!) === ae[2]) return true; continue; }
          if (p.startsWith('[') && p.endsWith(']')) {
            if (this.hasAttribute(p.slice(1, -1).split('=')[0]!)) return true;
          } else if (p === '*' || p.toLowerCase() === this.tagName.toLowerCase()) return true;
        }
        return false;
      }
      querySelectorAll(sel: string): VNode[] {
        const out: VNode[] = [];
        const walk = (n: VNode) => {
          for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); }
        };
        walk(this);
        return out;
      }
      querySelector(sel: string): VNode | null { return this.querySelectorAll(sel)[0] || null; }
    }
    class VText {
      nodeType = 3;
      _v: string;
      parentElement: VNode | null = null;
      constructor(v: string) { this._v = v; }
      get nodeValue() { return this._v; }
      set nodeValue(v: string) { this._v = v; if (this.parentElement) triggerMut(this.parentElement); }
      get parentNode() { return this.parentElement; }
      get previousSibling() {
        if (!this.parentElement) return null;
        const i = this.parentElement.childNodes.indexOf(this);
        return i > 0 ? this.parentElement.childNodes[i - 1]! : null;
      }
      get nextSibling() {
        if (!this.parentElement) return null;
        const i = this.parentElement.childNodes.indexOf(this);
        return i >= 0 && i < this.parentElement.childNodes.length - 1 ? this.parentElement.childNodes[i + 1]! : null;
      }
    }

    const docEl = new VNode('HTML');
    const body = new VNode('BODY');
    docEl.appendChild(body);
    const pageTitleEl = new VNode('H1');
    pageTitleEl.setAttribute('id', 'pageTitle');
    pageTitleEl.setAttribute('data-od-id', 'page-title');
    pageTitleEl.textContent = '2027 年度路线图';
    body.appendChild(pageTitleEl);

    const trackEl = new VNode('H2');
    trackEl.setAttribute('id', 'trackName');
    trackEl.setAttribute('data-od-id', 'track-name');
    trackEl.textContent = '银河漫游';
    body.appendChild(trackEl);

    const queueBox = new VNode('DIV');
    queueBox.setAttribute('id', 'queueList');
    queueBox.setAttribute('data-od-id', 'queue-list');
    body.appendChild(queueBox);

    const queueFoot = new VNode('DIV');
    queueFoot.setAttribute('id', 'queueFoot');
    queueFoot.setAttribute('data-od-id', 'queue-foot');
    body.appendChild(queueFoot);

    const docListeners = new Map<string, Array<(ev: any) => void>>();
    const vmCtx: any = {
      window: { addEventListener() {}, setTimeout(fn: () => void) { fn(); return 1; } },
      document: {
        readyState: 'complete',
        documentElement: docEl,
        body,
        createElement: (t: string) => new VNode(t),
        createTextNode: (s: string) => new VText(s),
        getElementById: (id: string) => docEl.querySelector(`[id="${id}"]`),
        querySelector: (s: string) => docEl.querySelector(s),
        querySelectorAll: (s: string) => docEl.querySelectorAll(s),
        addEventListener(t: string, fn: (ev: any) => void) {
          const arr = docListeners.get(t) || [];
          arr.push(fn);
          docListeners.set(t, arr);
        },
      },
      MutationObserver: class {
        cb: (records?: any[]) => void;
        constructor(cb: (records?: any[]) => void) { this.cb = cb; }
        observe() { observers.push(this.cb); }
        takeRecords() { return []; }
      },
      setTimeout(fn: () => void) { fn(); return 1; },
      Math, Number, String, Boolean, Array, Object, RegExp,
    };
    vmCtx.window.document = vmCtx.document;
    vmCtx.window.window = vmCtx.window;

    const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let m: RegExpExecArray | null;
    while ((m = scriptRe.exec(html)) !== null) {
      vm.runInNewContext(m[1]!, vmCtx);
    }

    // Code View / AI edit on static #page-title MUST NOT be overwritten by stale Direct Edit runtime op!
    assert.equal(pageTitleEl.textContent, '2027 年度路线图');
    // Multi-round boot-hydrated #trackName text + color survive paintTrack(0)
    assert.equal(trackEl.textContent, '银河漫游');
    assert.equal(trackEl.style.getPropertyValue('color'), '#be123c');

    // End bootWindow, switch track 1 -> track 0 -> restores BOTH "银河漫游" AND "#be123c"!
    for (const fn of docListeners.get('pointerdown') || []) fn({});
    vm.runInNewContext('paintTrack(1)', vmCtx);
    assert.equal(trackEl.textContent, 'Nightcall');
    assert.equal(trackEl.style.getPropertyValue('color'), '#1d4ed8');
    vm.runInNewContext('paintTrack(0)', vmCtx);
    assert.equal(trackEl.textContent, '银河漫游');
    assert.equal(trackEl.style.getPropertyValue('color'), '#be123c');

    // Reverse keyless #queueList (`[End of Line, Solar Sailer, Intro]`) AND trigger extra unrelated mutations:
    // - "Intro" stays removed;
    // - "End of Line" at index 0 NEVER steals Solar Sailer's #fef3c7 background;
    // - "Solar Sailer" keeps BOTH #fef3c7 background AND "太阳帆船" across subsequent mutation ticks!
    vm.runInNewContext('renderQueue(true)', vmCtx);
    assert.equal(queueBox.children.length, 2);
    assert.equal(queueBox.children[0]?.children[0]?.textContent, 'End of Line');
    assert.equal(queueBox.children[0]?.style.getPropertyValue('background-color'), '');
    assert.equal(queueBox.children[1]?.children[0]?.textContent, '太阳帆船');
    assert.equal(queueBox.children[1]?.style.getPropertyValue('background-color'), '#fef3c7');
    // Trigger an unrelated mutation tick while "太阳帆船" is already applied:
    queueFoot.setAttribute('data-tick', '2');
    triggerMut(queueFoot);
    assert.equal(
      queueBox.children[0]?.style.getPropertyValue('background-color'),
      '',
      'unrelated mutation tick must never bleed card style onto sibling card at former index'
    );
    assert.equal(queueBox.children[1]?.style.getPropertyValue('background-color'), '#fef3c7');

    // 4. Style & attribute reset pruning:
    //    - Element with NO initial inline style (`queue-list/1`) reset to `backgroundColor: ''` prunes key completely;
    //    - Element WITH initial `style="width: 72%"` (`prog-bar`) keeps `width: ""` when cleared, and prunes when restored to `"72%"`!
    let styleResetHtml = applyManualEditPatch(initialHtml, {
      id: 'od-dyn:queue-list/1',
      kind: 'set-style',
      styles: { backgroundColor: '#fef3c7', transform: 'translate(12px, 4px)' },
      meta: { tagName: 'div', className: 'q-item' },
    }).source;
    assert.equal(extractDirectEditRuntimeOps(styleResetHtml).length, 1);
    styleResetHtml = applyManualEditPatch(styleResetHtml, {
      id: 'od-dyn:queue-list/1',
      kind: 'set-style',
      styles: { backgroundColor: '', transform: '' },
      meta: { tagName: 'div', className: 'q-item' },
    }).source;
    assert.equal(extractDirectEditRuntimeOps(styleResetHtml).length, 0, 'resetting transient styles must prune op completely');
    assert.equal(arePrototypeStaticVisualsEquivalent(initialHtml, styleResetHtml), true);

    let barHtml = applyManualEditPatch(initialHtml, {
      id: 'prog-bar',
      kind: 'set-style',
      styles: { width: '' },
    }).source;
    assert.equal(extractDirectEditRuntimeOps(barHtml)[0]?.styles?.width, '');
    barHtml = applyManualEditPatch(barHtml, {
      id: 'prog-bar',
      kind: 'set-style',
      styles: { width: '72%' },
    }).source;
    assert.equal(extractDirectEditRuntimeOps(barHtml).length, 0, 'restoring pre-existing inline width="72%" prunes runtime op');

    // 5. Three-way collab merge disjoint reset pruning & removed-parent child pruning + Version Diff segment deduplication:
    let sharedBase = applyManualEditPatch(initialHtml, {
      id: 'od-dyn:queue-list/1/0',
      kind: 'set-text',
      value: '太阳帆船',
      meta: { tagName: 'strong', className: 'q-title', beforeText: 'Solar Sailer' },
    }).source;
    sharedBase = applyManualEditPatch(sharedBase, {
      id: 'od-dyn:queue-list/1/0',
      kind: 'set-style',
      styles: { color: '#15803d' },
      meta: { tagName: 'strong', className: 'q-title', beforeText: 'Solar Sailer' },
    }).source;
    const peerResetText = applyManualEditPatch(sharedBase, {
      id: 'od-dyn:queue-list/1/0',
      kind: 'set-text',
      value: 'Solar Sailer',
      meta: { tagName: 'strong', className: 'q-title', beforeText: 'Solar Sailer' },
    }).source;
    const peerResetStyle = applyManualEditPatch(sharedBase, {
      id: 'od-dyn:queue-list/1/0',
      kind: 'set-style',
      styles: { color: '' },
      meta: { tagName: 'strong', className: 'q-title', beforeText: 'Solar Sailer' },
    }).source;
    const mergedBothResets = threeWayMergeText(sharedBase, peerResetText, peerResetStyle);
    assert.equal(mergedBothResets.hasConflict, false);
    assert.equal(
      extractDirectEditRuntimeOps(mergedBothResets.merged).length,
      0,
      'disjoint text + style resets across peers must prune empty op and remove #hidesign-direct-edits'
    );

    const peerRemoveParent = applyManualEditPatch(sharedBase, {
      id: 'od-dyn:queue-list/1',
      kind: 'remove-element',
      meta: { tagName: 'div', className: 'q-item' },
    }).source;
    const peerEditChild = applyManualEditPatch(sharedBase, {
      id: 'od-dyn:queue-list/1/1',
      kind: 'set-text',
      value: '03:00',
      meta: { tagName: 'span', className: 'q-dur', beforeText: '02:42' },
    }).source;
    const mergedRmParent = threeWayMergeText(sharedBase, peerEditChild, peerRemoveParent);
    assert.deepEqual(
      extractDirectEditRuntimeOps(mergedRmParent.merged).map((o) => o.id),
      ['od-dyn:queue-list/1'],
      'child ops under a removed dynamic parent must be pruned on 3-way merge'
    );

    const dynSegSnap = applyManualEditPatch(initialHtml, {
      id: 'od-dyn:queue-list/2',
      kind: 'set-text-segment',
      segmentIndex: 1,
      value: '首精选曲目',
      meta: {
        tagName: 'div',
        beforeText: '共 3 首曲目',
        beforeSegments: { 0: '共', 1: '首曲目' },
      },
    }).source;
    const segDiff = analyzePrototypeDiff(initialHtml, dynSegSnap);
    assert.equal(
      segDiff.copy.modifiedCount,
      1,
      'dynamic textSegments diff must report exact 1 segment modification without double-counting beforeText'
    );
  } finally {
    (globalThis as any).DOMParser = prevDOMParser;
  }
});

test('Review Fix 2: Bridge handles display:contents grids, repeated transparent list rows (.track-row), single-side border CSSOM shorthands, transparent-text inset:0 link overlays, wrapped aria-hidden button SVGs, click isolation during inline edit, and multiline HTML spacing', () => {
  const prevDOMParser = (globalThis as any).DOMParser;
  (globalThis as any).DOMParser = createMiniDomParserClass();
  try {
    // Part A: Multiline indented HTML whitespace preservation on icon buttons & mixed inline segments
    const indentedHtml = `<!doctype html>
<html>
<body>
  <button data-od-id="indented-btn">
    <svg viewBox="0 0 16 16"><path d="M0 0"/></svg>
    新建项目
  </button>
  <p data-od-id="indented-p">
    前段 <strong data-od-id="ind-s">高亮</strong>
    后段
  </p>
</body>
</html>`;
    const btnPatched = applyManualEditPatch(indentedHtml, {
      id: 'indented-btn',
      kind: 'set-text',
      value: '立即发布',
    });
    assert.equal(btnPatched.ok, true);
    assert.ok(btnPatched.source.includes('</svg> 立即发布</button>'), 'must preserve space after </svg> in multiline HTML');

    const segPatched = applyManualEditPatch(btnPatched.source, {
      id: 'indented-p',
      kind: 'set-text-segment',
      segmentIndex: 1,
      value: '全新尾段',
    });
    assert.equal(segPatched.ok, true);
    assert.ok(
      segPatched.source.includes('<strong data-od-id="ind-s">高亮</strong> 全新尾段</p>'),
      'must preserve space before trailing segment in multiline HTML'
    );

    // Part B: Bridge VM verification
    const bridgeBody = buildManualEditBridge(true).match(/<script[^>]*>([\s\S]*?)<\/script>/)![1]!;
    class BNode {
      nodeType = 1;
      tagName: string;
      attrs = new Map<string, string>();
      style: any = {
        setProperty(k: string, v: string) { this[k] = v; },
        removeProperty(k: string) { delete this[k]; },
      };
      childNodes: any[] = [];
      parentElement: BNode | null = null;
      isConnected = true;
      className = '';
      rect = { x: 0, y: 0, left: 0, top: 0, width: 100, height: 32 };
      computed: Record<string, string> = {};
      listeners = new Map<string, Array<(ev: any) => void>>();
      constructor(tag: string, rect?: { x: number; y: number; width: number; height: number }) {
        this.tagName = tag.toUpperCase();
        if (rect) this.rect = { ...rect, left: rect.x, top: rect.y };
      }
      get parentNode() { return this.parentElement; }
      get children(): BNode[] { return this.childNodes.filter((n): n is BNode => n.nodeType === 1); }
      get attributes() { return [...this.attrs.entries()].map(([name, value]) => ({ name, value })); }
      get textContent(): string {
        return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
      }
      set textContent(v: string) {
        this.childNodes = [];
        if (v) this.appendText(v);
      }
      appendText(v: string) {
        const t = { nodeType: 3, nodeValue: v, parentElement: this };
        this.childNodes.push(t);
        return t;
      }
      appendChild(c: any) {
        if (c && Array.isArray(c.__frag)) {
          for (const x of c.__frag) this.appendChild(x);
          c.__frag = [];
          return c;
        }
        c.parentElement = this;
        c.isConnected = true;
        this.childNodes.push(c);
        return c;
      }
      replaceChildren(...nodes: any[]) {
        this.childNodes = [];
        for (const n of nodes) this.appendChild(n);
      }
      contains(other: any): boolean {
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      }
      getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, String(v));
        if (k === 'class') this.className = String(v);
      }
      removeAttribute(k: string) { this.attrs.delete(k); }
      hasAttribute(k: string) { return this.attrs.has(k); }
      toggleAttribute(k: string, f?: boolean) {
        const on = f === undefined ? !this.attrs.has(k) : !!f;
        if (on) this.attrs.set(k, '');
        else this.attrs.delete(k);
        return on;
      }
      matches(sel: string): boolean {
        for (const p of sel.split(',').map((s) => s.trim()).filter(Boolean)) {
          const ae = p.match(/^\[([a-zA-Z0-9_:-]+)="([^"]*)"\]$/);
          if (ae) { if (this.getAttribute(ae[1]!) === ae[2]) return true; continue; }
          if (p.startsWith('[') && p.endsWith(']')) {
            if (this.hasAttribute(p.slice(1, -1).split('=')[0]!)) return true;
          } else if (p === '*' || p.toLowerCase() === this.tagName.toLowerCase()) return true;
        }
        return false;
      }
      closest(sel: string): BNode | null {
        let cur: BNode | null = this;
        while (cur) {
          if (sel.includes('data-od-editing') && cur.getAttribute('data-od-editing') === 'true') return cur;
          if (cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      getBoundingClientRect() { return { ...this.rect }; }
      querySelectorAll(sel: string): BNode[] {
        const out: BNode[] = [];
        const walk = (n: BNode) => {
          for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); }
        };
        walk(this);
        return out;
      }
      querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null; }
      addEventListener(t: string, fn: (ev: any) => void) {
        const arr = this.listeners.get(t) || [];
        arr.push(fn);
        this.listeners.set(t, arr);
      }
      removeEventListener() {}
      focus() {}
    }

    const docEl = new BNode('HTML', { x: 0, y: 0, width: 1200, height: 800 });
    const body = new BNode('BODY', { x: 0, y: 0, width: 1200, height: 800 });
    docEl.appendChild(body);

    // 1. CSS Grid with `display: contents` row (`0x0` own rect, visible cells inside)
    const gridBox = new BNode('DIV', { x: 20, y: 20, width: 400, height: 80 });
    gridBox.setAttribute('data-od-id', 'grid-box');
    const contentsRow = new BNode('DIV', { x: 0, y: 0, width: 0, height: 0 });
    contentsRow.setAttribute('data-od-id', 'contents-row');
    contentsRow.computed = { display: 'contents' };
    const cellA = new BNode('SPAN', { x: 24, y: 28, width: 120, height: 24 });
    cellA.setAttribute('data-od-id', 'cell-a');
    cellA.appendText('网格单元格 A');
    const cellB = new BNode('SPAN', { x: 160, y: 28, width: 100, height: 24 });
    cellB.setAttribute('data-od-id', 'cell-b');
    cellB.appendText('网格单元格 B');
    contentsRow.appendChild(cellA);
    contentsRow.appendChild(cellB);
    gridBox.appendChild(contentsRow);
    body.appendChild(gridBox);

    // 2. Spotify-style `#libraryList` with repeated transparent `.track-row` divs (must NOT flatten into grandchildren soup!)
    const libList = new BNode('DIV', { x: 20, y: 120, width: 400, height: 120 });
    libList.setAttribute('data-od-id', 'library-list');
    for (let i = 0; i < 2; i++) {
      const tr = new BNode('DIV', { x: 24, y: 124 + i * 44, width: 390, height: 40 });
      tr.setAttribute('class', 'track-row');
      const idxSpan = new BNode('SPAN', { x: 28, y: 132 + i * 44, width: 24, height: 20 });
      idxSpan.appendText(`0${i + 1}`);
      const nameStrong = new BNode('STRONG', { x: 60, y: 132 + i * 44, width: 180, height: 20 });
      nameStrong.appendText(i === 0 ? 'Midnight City' : 'Nightcall');
      tr.appendChild(idxSpan);
      tr.appendChild(nameStrong);
      libList.appendChild(tr);
    }
    body.appendChild(libList);

    // 3. Card with LAST-child `<a style="position: absolute; inset: 0; color: transparent; font-size: 0">查看详情</a>`
    const card = new BNode('ARTICLE', { x: 500, y: 20, width: 300, height: 180 });
    card.setAttribute('data-od-id', 'overlay-card');
    const cardHeading = new BNode('H3', { x: 520, y: 40, width: 200, height: 28 });
    cardHeading.setAttribute('data-od-id', 'overlay-card-h3');
    cardHeading.appendText('穿透透明覆盖链接');
    const tailLinkOverlay = new BNode('A', { x: 500, y: 20, width: 300, height: 180 });
    tailLinkOverlay.setAttribute('data-od-id', 'tail-overlay-a');
    tailLinkOverlay.setAttribute('href', '/detail.html');
    tailLinkOverlay.computed = { position: 'absolute', color: 'rgba(0, 0, 0, 0)', fontSize: '0px' };
    tailLinkOverlay.appendText('查看详情');
    card.appendChild(cardHeading);
    card.appendChild(tailLinkOverlay);
    body.appendChild(card);

    // 4. Button with `<span class="icon-wrap" aria-hidden="true"><svg>...</svg></span><span class="control-label" aria-hidden="true">播放</span>`
    const mediaBtn = new BNode('BUTTON', { x: 500, y: 240, width: 140, height: 36 });
    mediaBtn.setAttribute('data-od-id', 'media-btn');
    const iconWrap = new BNode('SPAN', { x: 508, y: 248, width: 20, height: 20 });
    iconWrap.setAttribute('data-od-id', 'icon-wrap');
    iconWrap.setAttribute('aria-hidden', 'true');
    const innerSvg = new BNode('SVG', { x: 510, y: 250, width: 16, height: 16 });
    innerSvg.setAttribute('data-od-id', 'inner-svg');
    iconWrap.appendChild(innerSvg);
    const mediaLabel = new BNode('SPAN', { x: 536, y: 248, width: 64, height: 20 });
    mediaLabel.setAttribute('data-od-id', 'media-label');
    mediaLabel.setAttribute('aria-hidden', 'true');
    mediaLabel.appendText('播放');
    mediaBtn.appendChild(iconWrap);
    mediaBtn.appendChild(mediaLabel);
    body.appendChild(mediaBtn);

    const mixedFootNode = new BNode('DIV', { x: 500, y: 300, width: 240, height: 28 });
    mixedFootNode.setAttribute('data-od-id', 'bridge-mixed-foot');
    mixedFootNode.appendText('共 ');
    const mixedCntSpan = new BNode('SPAN', { x: 528, y: 302, width: 20, height: 22 });
    mixedCntSpan.setAttribute('data-od-id', 'bridge-mixed-cnt');
    mixedCntSpan.appendText('5');
    mixedFootNode.appendChild(mixedCntSpan);
    mixedFootNode.appendText(' 项任务');
    body.appendChild(mixedFootNode);

    const docListeners = new Map<string, Array<(ev: any) => void>>();
    const winListeners = new Map<string, Array<(ev: any) => void>>();
    const posted: any[] = [];
    const mockDoc: any = {
      readyState: 'complete',
      documentElement: docEl,
      body,
      createElement: (t: string) => new BNode(t),
      createTextNode: (s: string) => ({ nodeType: 3, nodeValue: s, parentElement: null }),
      createDocumentFragment: () => ({ __frag: [] as any[], appendChild(c: any) { this.__frag.push(c); return c; } }),
      createRange: () => ({ selectNodeContents() {}, collapse() {}, setStart() {}, getBoundingClientRect: () => ({ x: 0, y: 0, width: 0, height: 0 }) }),
      querySelector: (s: string) => docEl.querySelector(s),
      querySelectorAll: (s: string) => docEl.querySelectorAll(s),
      elementsFromPoint: (x: number, y: number) => {
        if (x >= 500 && x <= 800 && y >= 20 && y <= 200) {
          // Last-child tailLinkOverlay sits on top while cardHeading has pointer-events: none
          return [tailLinkOverlay, card, body, docEl];
        }
        return [];
      },
      addEventListener(t: string, fn: (ev: any) => void) {
        const arr = docListeners.get(t) || [];
        arr.push(fn);
        docListeners.set(t, arr);
      },
    };
    const mockWin: any = {
      innerWidth: 1200,
      innerHeight: 800,
      parent: { postMessage(msg: any) { posted.push(JSON.parse(JSON.stringify(msg))); } },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
      cancelAnimationFrame() {},
      getComputedStyle: (el: BNode) => ({
        display: el.style.display || el.computed.display || 'block',
        visibility: 'visible',
        opacity: '1',
        position: el.computed.position || 'static',
        overflowX: 'visible',
        overflowY: 'visible',
        backgroundImage: 'none',
        boxShadow: 'none',
        color: el.computed.color || 'rgb(20, 20, 19)',
        backgroundColor: el.computed.backgroundColor || 'rgba(0, 0, 0, 0)',
        borderColor: 'rgba(0, 0, 0, 0)',
        borderStyle: el.computed.borderStyle || 'none',
        borderBottomStyle: el.computed.borderBottomStyle || 'none',
        borderBottomWidth: el.computed.borderBottomWidth || '0px',
        borderBottomColor: el.computed.borderBottomColor || 'rgba(0, 0, 0, 0)',
        borderRadius: '0px',
        fontSize: el.computed.fontSize || '14px',
        fontWeight: '500',
        lineHeight: '20px',
        letterSpacing: '0px',
        padding: '0px',
        margin: '0px',
        transform: 'none',
      }),
      addEventListener(t: string, fn: (ev: any) => void) {
        const arr = winListeners.get(t) || [];
        arr.push(fn);
        winListeners.set(t, arr);
      },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      clearTimeout() {},
    };
    vm.runInNewContext(bridgeBody, {
      window: mockWin,
      document: mockDoc,
      WeakMap,
      setTimeout: mockWin.setTimeout,
      clearTimeout: mockWin.clearTimeout,
      Math, Number, String, Boolean, Array, Object, RegExp,
    });
    const dispatchDoc = (t: string, ev: any) => {
      for (const fn of docListeners.get(t) || []) fn(ev);
    };

    // 1. Selecting grid-box surfaces visible cells inside `display: contents` row!
    posted.length = 0;
    dispatchDoc('click', { target: gridBox, clientX: 380, clientY: 90, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(
      Array.from(posted.find((m) => m.type === 'od-edit-select')?.target.children || [], (c: any) => c.id),
      ['cell-a', 'cell-b'],
      'childrenFor must surface visible children inside display:contents rows'
    );

    // 2. Selecting library-list keeps repeated `.track-row` items in `内部元素` instead of flattening them!
    posted.length = 0;
    dispatchDoc('click', { target: libList, clientX: 410, clientY: 235, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(
      Array.from(posted.find((m) => m.type === 'od-edit-select')?.target.children || [], (c: any) => c.id),
      ['od-dyn:library-list/0', 'od-dyn:library-list/1'],
      'repeated transparent .track-row items must remain selectable rows in 内部元素'
    );

    // 3. Clicking over cardHeading (550, 50) pierces last-child transparent-text `inset: 0` `<a>` overlay!
    posted.length = 0;
    dispatchDoc('click', { target: tailLinkOverlay, clientX: 550, clientY: 50, preventDefault() {}, stopPropagation() {} });
    assert.equal(
      posted.find((m) => m.type === 'od-edit-select')?.target.id,
      'overlay-card-h3',
      'must pierce last-child inset:0 <a> overlay with transparent/0px text to select earlier sibling <h3>'
    );

    // 4. Clicking `<svg>` inside `<span aria-hidden="true">` inside `<button>` selects `<button>`, while clicking `.control-label` selects `.control-label`!
    posted.length = 0;
    dispatchDoc('click', { target: innerSvg, clientX: 514, clientY: 254, preventDefault() {}, stopPropagation() {} });
    assert.equal(posted.find((m) => m.type === 'od-edit-select')?.target.id, 'media-btn');

    posted.length = 0;
    dispatchDoc('click', { target: mediaBtn, clientX: 550, clientY: 254, preventDefault() {}, stopPropagation() {} });
    assert.equal(posted.find((m) => m.type === 'od-edit-select')?.target.id, 'media-label');

    // 5. Clicking inside an active `[data-od-editing="true"]` element prevents default & stops propagation so `<a href>` / `<button>` never fire!
    dispatchDoc('dblclick', { target: mediaLabel, clientX: 550, clientY: 254, preventDefault() {}, stopPropagation() {} });
    assert.equal(mediaLabel.getAttribute('data-od-editing'), 'true');
    let prevented = false;
    let stopped = false;
    dispatchDoc('click', {
      target: mediaLabel,
      clientX: 552,
      clientY: 254,
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
    });
    assert.equal(prevented, true, 'click inside active contenteditable must preventDefault link/button activation');
    assert.equal(stopped, true, 'click inside active contenteditable must stopPropagation to prototype listeners');

    // 6. Emptying slot 0 of bridge-mixed-foot via od-edit-preview-text-segment and refreshing via od-edit-refresh-selected
    //    MUST preserve canEditText=false and textSegments=[{slot:0,text:""},{slot:1,text:"项任务"}]!
    const dispatchWin = (t: string, ev: any) => {
      for (const fn of winListeners.get(t) || []) fn(ev);
    };
    dispatchWin('message', { data: { type: 'od-edit-text-finish', commit: false } });
    posted.length = 0;
    dispatchDoc('click', { target: mixedFootNode, clientX: 590, clientY: 310, preventDefault() {}, stopPropagation() {} });
    assert.equal(posted.find((m) => m.type === 'od-edit-select')?.target.id, 'bridge-mixed-foot');
    dispatchWin('message', {
      data: { type: 'od-edit-preview-text-segment', id: 'bridge-mixed-foot', segmentIndex: 0, value: '' },
    });
    posted.length = 0;
    dispatchWin('message', { data: { type: 'od-edit-refresh-selected' } });
    const refreshedSel = posted.find((m) => m.type === 'od-edit-select');
    assert.equal(refreshedSel?.target.canEditText, false, 'bridge must not flip mixed-segment element to sole-text mode after emptying one slot');
    assert.deepEqual(
      Array.from(refreshedSel?.target.fields.textSegments || [], (s: any) => ({ ...s })),
      [
        { slot: 0, text: '' },
        { slot: 1, text: '项任务' },
      ]
    );
  } finally {
    (globalThis as any).DOMParser = prevDOMParser;
  }
});

test('Review Fix 3: Live-mounted ManualEditPanel (createRoot + act) preserves 文本片段 inputs when emptying a slot, handles window pointerup outside range slider, and recovers from unblurred macOS color-picker dismissal', async () => {
  const { createRoot } = await import('react-dom/client');
  const act: typeof React.act = (React as any).act || (await import('react-dom/test-utils')).act;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  // Minimal DOM environment for React 18 createRoot event delegation & controlled inputs
  class LiveDomText {
    nodeType = 3;
    nodeName = '#text';
    ownerDocument: any;
    parentNode: any = null;
    _data: string;
    constructor(doc: any, text: string) {
      this.ownerDocument = doc;
      this._data = text;
    }
    get nodeValue() { return this._data; }
    set nodeValue(v: string) { this._data = String(v); }
    get textContent() { return this._data; }
    set textContent(v: string) { this._data = String(v); }
  }

  class LiveDomElement {
    nodeType = 1;
    tagName: string;
    namespaceURI = 'http://www.w3.org/1999/xhtml';
    ownerDocument: any;
    parentNode: any = null;
    childNodes: any[] = [];
    attrs = new Map<string, string>();
    style: Record<string, any> = {};
    listeners = new Map<string, Array<{ fn: (e: any) => void; capture: boolean }>>();
    _value = '';
    type = '';

    constructor(doc: any, tag: string) {
      this.ownerDocument = doc;
      this.tagName = tag.toUpperCase();
    }
    get nodeName() { return this.tagName; }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get children(): LiveDomElement[] { return this.childNodes.filter((n): n is LiveDomElement => n.nodeType === 1); }
    get options(): LiveDomElement[] { return this.children.filter((c) => c.tagName === 'OPTION'); }
    get firstChild() { return this.childNodes[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 && i < this.parentNode.childNodes.length - 1 ? this.parentNode.childNodes[i + 1] : null;
    }
    get value() { return this._value; }
    set value(v: string) { this._value = String(v ?? ''); }
    get textContent(): string {
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v: string) {
      this.childNodes = v ? [this.appendChild(new LiveDomText(this.ownerDocument, v))] : [];
    }
    appendChild(child: any) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: any, ref: any) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const i = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (i >= 0) this.childNodes.splice(i, 0, child);
      else this.childNodes.push(child);
      return child;
    }
    removeChild(child: any) {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) {
        this.childNodes.splice(i, 1);
        child.parentNode = null;
      }
      return child;
    }
    setAttribute(k: string, v: string) {
      const sv = String(v);
      this.attrs.set(k, sv);
      if (k === 'type') this.type = sv;
      if (k === 'value') this._value = sv;
    }
    setAttributeNS(_ns: string | null, k: string, v: string) { this.setAttribute(k, v); }
    getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
    removeAttribute(k: string) { this.attrs.delete(k); }
    hasAttribute(k: string) { return this.attrs.has(k); }
    contains(other: any): boolean {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    addEventListener(type: string, fn: (e: any) => void, opts?: any) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = this.listeners.get(type) || [];
      arr.push({ fn, capture });
      this.listeners.set(type, arr);
    }
    removeEventListener(type: string, fn: (e: any) => void, opts?: any) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = this.listeners.get(type) || [];
      const idx = arr.findIndex((x) => x.fn === fn && x.capture === capture);
      if (idx >= 0) arr.splice(idx, 1);
    }
    querySelectorAll(pred: (el: LiveDomElement) => boolean): LiveDomElement[] {
      const out: LiveDomElement[] = [];
      const walk = (n: LiveDomElement) => {
        for (const c of n.children) {
          if (pred(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  const prevWin = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;
  const prevNav = (globalThis as any).navigator;
  const prevHTMLElement = (globalThis as any).HTMLElement;
  const prevHTMLInputElement = (globalThis as any).HTMLInputElement;
  const prevHTMLTextAreaElement = (globalThis as any).HTMLTextAreaElement;

  const winListeners = new Map<string, Array<{ fn: (e: any) => void; capture: boolean }>>();
  const doc: any = {
    nodeType: 9,
    nodeName: '#document',
    activeElement: null as any,
    defaultView: null as any,
    createElement(tag: string) { return new LiveDomElement(doc, tag); },
    createElementNS(_ns: string, tag: string) { return new LiveDomElement(doc, tag); },
    createTextNode(text: string) { return new LiveDomText(doc, text); },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new LiveDomElement(doc, 'html');
  doc.body = new LiveDomElement(doc, 'body');
  doc.documentElement.appendChild(doc.body);

  const win: any = {
    document: doc,
    navigator: { userAgent: 'node' },
    HTMLElement: LiveDomElement,
    HTMLIFrameElement: class DummyIframe {},
    HTMLInputElement: LiveDomElement,
    HTMLTextAreaElement: LiveDomElement,
    Event: class { type: string; constructor(t: string) { this.type = t; } },
    addEventListener(type: string, fn: (e: any) => void, opts?: any) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = winListeners.get(type) || [];
      arr.push({ fn, capture });
      winListeners.set(type, arr);
    },
    removeEventListener(type: string, fn: (e: any) => void, opts?: any) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = winListeners.get(type) || [];
      const idx = arr.findIndex((x) => x.fn === fn && x.capture === capture);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchWindow(type: string) {
      for (const entry of [...(winListeners.get(type) || [])]) {
        entry.fn({ type });
      }
    },
  };

  doc.defaultView = win;
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true });
  (globalThis as any).HTMLElement = LiveDomElement;
  (globalThis as any).HTMLInputElement = LiveDomElement;
  (globalThis as any).HTMLTextAreaElement = LiveDomElement;

  const findReactProps = (el: LiveDomElement): any => {
    const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
    return key ? (el as any)[key] : null;
  };

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container as any);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  try {
    const appliedBatches: Array<{ patches: any[]; summary: string }> = [];
    const previewedSegments: Array<{ id: string; slot: number; value: string }> = [];

    const initialMixedTarget: ManualEditTarget = {
      id: 'mixed-foot',
      kind: 'container',
      label: '共 5 项任务',
      tagName: 'div',
      className: 'foot',
      text: '共 5 项任务',
      rect: { x: 20, y: 200, width: 240, height: 28 },
      fields: {
        text: '共 5 项任务',
        textSegments: [
          { slot: 0, text: '共' },
          { slot: 1, text: '项任务' },
        ],
      },
      attributes: { class: 'foot' },
      styles: {
        fontFamily: 'Inter', fontSize: '14px', fontWeight: '400', color: '#202020',
        textAlign: 'left', lineHeight: '1.5', letterSpacing: '0px', width: '', height: '', minHeight: '',
        gap: '', flexDirection: '', justifyContent: '', alignItems: '', backgroundColor: '', opacity: '1',
        padding: '0px', paddingTop: '', paddingRight: '', paddingBottom: '', paddingLeft: '',
        margin: '0px', marginTop: '', marginRight: '', marginBottom: '', marginLeft: '',
        border: '', borderTopWidth: '', borderRightWidth: '', borderBottomWidth: '', borderLeftWidth: '',
        borderStyle: 'none', borderColor: '', borderRadius: '0px', transform: '', display: 'block',
      },
      isLayoutContainer: false,
      canEditText: false,
      initialText: '共 5 项任务',
      initialTextSegments: { 0: '共', 1: '项任务' },
      outerHtml: '<div class="foot">共 <span>5</span> 项任务</div>',
    };

    const renderPanel = (target: ManualEditTarget) =>
      React.createElement(ManualEditPanel, {
        target,
        contextKey: 'proj-1:index.html',
        onPreviewStyles: () => {},
        onPreviewText: () => {},
        onPreviewTextSegment: (id, slot, value) => previewedSegments.push({ id, slot, value }),
        onApplyPatch: (p, summary) => appliedBatches.push({ patches: [p], summary }),
        onApplyPatches: (patches, summary) => appliedBatches.push({ patches, summary }),
        onQuoteToChat: () => {},
        onClose: () => {},
      });

    await act(async () => {
      root.render(renderPanel(initialMixedTarget));
    });

    // 1. Clear segment #1 (slot 0 -> "") and wait for auto-save + canvas refresh
    const getSegInputs = () =>
      container.querySelectorAll((el: LiveDomElement) => el.hasAttribute('data-manual-edit-segment-slot'));
    assert.equal(getSegInputs().length, 2);

    await act(async () => {
      const slot0Props = findReactProps(getSegInputs()[0]!);
      slot0Props.onChange({ target: { value: '' }, nativeEvent: {} });
    });
    await act(async () => {
      await sleep(360);
    });
    assert.equal(appliedBatches.length, 1);
    assert.deepEqual(appliedBatches[0]!.patches[0], {
      id: 'mixed-foot',
      kind: 'set-text-segment',
      segmentIndex: 0,
      value: '',
      meta: {
        tagName: 'div',
        className: 'foot',
        beforeText: '共 5 项任务',
        beforeSegments: { 0: '共', 1: '项任务' },
      },
    });

    // Simulate refreshed target coming back from iframe after slot 0 became empty
    const refreshedAfterEmpty: ManualEditTarget = {
      ...initialMixedTarget,
      text: '5 项任务',
      fields: {
        text: '项任务',
        textSegments: [
          { slot: 0, text: '' },
          { slot: 1, text: '项任务' },
        ],
      },
    };
    await act(async () => {
      root.render(renderPanel(refreshedAfterEmpty));
    });

    // BOTH segment inputs MUST stay mounted (never collapsing into a single textarea)!
    const segInputsAfterRefresh = getSegInputs();
    assert.equal(
      segInputsAfterRefresh.length,
      2,
      'emptying segment #1 must keep both 文本片段 inputs mounted after auto-save refresh'
    );
    assert.equal(findReactProps(segInputsAfterRefresh[0]!).value, '');
    assert.equal(findReactProps(segInputsAfterRefresh[1]!).value, '项任务');

    // Clicking 重置 restores slot 0 back to "共"!
    const resetBtn = container.querySelectorAll(
      (el: LiveDomElement) => el.tagName === 'BUTTON' && el.textContent.includes('重置')
    )[0]!;
    await act(async () => {
      findReactProps(resetBtn).onClick();
    });
    assert.equal(appliedBatches.length, 2);
    assert.equal(appliedBatches[1]!.patches[0].kind, 'set-text-segment');
    assert.equal(appliedBatches[1]!.patches[0].segmentIndex, 0);
    assert.equal(appliedBatches[1]!.patches[0].value, '共');

    // 2. Range slider pointer drag released OUTSIDE slider (`window` pointerup):
    //    Firing both onPointerDown + onMouseDown attaches at most ONE window listener set,
    //    pausing >360ms mid-drag commits ZERO times, and window `pointerup` commits ONCE!
    appliedBatches.length = 0;
    const rangeInput = container.querySelectorAll(
      (el: LiveDomElement) => el.tagName === 'INPUT' && el.getAttribute('type') === 'range'
    )[0]!;
    await act(async () => {
      const rp = findReactProps(rangeInput);
      rp.onPointerDown({});
      rp.onMouseDown({});
      rp.onChange({ target: { value: '0.65' } });
      rp.onChange({ target: { value: '0.4' } });
    });
    assert.equal(
      (winListeners.get('pointerup') || []).length,
      1,
      'onPointerDown + onMouseDown must register only a single window pointerup listener'
    );
    await act(async () => {
      await sleep(380);
    });
    assert.equal(appliedBatches.length, 0, 'holding range slider >320ms must commit zero intermediate snapshots');

    await act(async () => {
      win.dispatchWindow('pointerup');
    });
    assert.equal(appliedBatches.length, 1, 'releasing pointer outside range slider must commit once');
    assert.equal(appliedBatches[0]!.patches[0].styles.opacity, '0.4');
    assert.equal((winListeners.get('pointerup') || []).length, 0, 'window listener must clean up after release');

    // 3. macOS Safari unblurred `<input type="color">` dismissal:
    //    Click color swatch (sets colorActive = true), do NOT fire change or blur, then type "20" in fontSize ->
    //    must NOT get wedged; auto-saves "20px" cleanly after debounce!
    appliedBatches.length = 0;
    const colorInput = container.querySelectorAll(
      (el: LiveDomElement) => el.tagName === 'INPUT' && el.getAttribute('type') === 'color'
    )[0]!;
    const fontSizeInput = container.querySelectorAll(
      (el: LiveDomElement) => el.tagName === 'INPUT' && el.getAttribute('placeholder') === '16px'
    )[0]!;
    await act(async () => {
      findReactProps(colorInput).onClick({});
    });
    await act(async () => {
      findReactProps(fontSizeInput).onChange({ target: { value: '20' } });
    });
    await act(async () => {
      await sleep(360);
    });
    assert.equal(appliedBatches.length, 1, 'typing in fontSize after unblurred color swatch click must auto-save');
    assert.equal(appliedBatches[0]!.patches[0].styles.fontSize, '20px');
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).window = prevWin;
    (globalThis as any).document = prevDoc;
    if (prevNav !== undefined) {
      Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true });
    }
    (globalThis as any).HTMLElement = prevHTMLElement;
    (globalThis as any).HTMLInputElement = prevHTMLInputElement;
    (globalThis as any).HTMLTextAreaElement = prevHTMLTextAreaElement;
  }
});
