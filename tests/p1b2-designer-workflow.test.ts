import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  addWorkspaceMemberByEmail,
  cascadeCleanupWorkspaceData,
  closePgDb,
  createNewProject,
  createWorkspaceBrandAsset,
  createWorkspaceForUser,
  deleteWorkspaceBrandAsset,
  flushPendingProjectStoreWrites,
  listWorkspaceBrandAssets,
  registerUser,
  saveProject,
  switchUserWorkspace,
} from '../packages/db/src/index';
import {
  applyManualEditPatch,
  buildFigmaPasteableSvgFromTarget,
  buildManualEditBridge,
  stampSourceIds,
  type ManualEditTarget,
} from '../packages/open-design-kit/src/edit-mode/index';
import {
  analyzePrototypeFlowGraph,
  buildBrandAssetsFontFaceCss,
  buildW3cDtcgTokensDocument,
  buildW3cDtcgTokensJson,
  extractInsertableDsComponents,
  extractSemanticCssTokens,
  registerEnglishExactCatalog,
  ZH_TO_EN_EXACT,
} from '../packages/shared/src/index';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import { GET as projectExportGet } from '../apps/web/app/api/projects/[id]/export/route';
import {
  GET as brandAssetsGet,
  POST as brandAssetsPost,
} from '../apps/web/app/api/workspace/brand-assets/route';
import { DELETE as brandAssetByIdDelete } from '../apps/web/app/api/workspace/brand-assets/[id]/route';
import { BrandAssetsModal } from '../apps/web/src/components/od/BrandAssetsModal';
import { ManualEditPanel } from '../apps/web/src/components/od/ManualEditPanel';
import { PrototypeFlowCanvas } from '../apps/web/src/components/od/PrototypeFlowCanvas';

const ROOT = path.resolve(process.cwd());
const CJK_RE = /[\u4e00-\u9fff]/;

registerEnglishExactCatalog(ZH_TO_EN_EXACT);

function assertZeroCjk(label: string, htmlOrText: string): void {
  const cleaned = htmlOrText
    .replace(
      /<button[^>]*data-hidesign-lang-switcher="true"[\s\S]*?<\/button>/g,
      '<button data-hidesign-lang-switcher="true"></button>'
    )
    .replace(/\ssrcDoc="[^"]*"/gi, '')
    .replace(/<div[^>]*data-i18n-raw="true"[\s\S]*?<\/div>/gi, '');
  const match = CJK_RE.exec(cleaned);
  if (match) {
    const idx = match.index;
    const ctx = cleaned.slice(Math.max(0, idx - 60), Math.min(cleaned.length, idx + 80));
    assert.fail(`[${label}] leaked untranslated CJK "${match[0]}" near:\n${ctx}`);
  }
}

async function withIsolatedEnv(
  overrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<void>
): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p1b2-'));
  const saved = new Map<string, string | undefined>();
  const allKeys = new Set([
    'HIDESIGN_DATA_DIR',
    'DATABASE_URL',
    'HIDESIGN_AUTH_MODE',
    'HIDESIGN_MAX_BRAND_ASSETS_PER_WORKSPACE',
    ...Object.keys(overrides),
  ]);
  for (const k of allKeys) saved.set(k, process.env[k]);

  process.env.HIDESIGN_DATA_DIR = tmpDir;
  delete process.env.DATABASE_URL;
  process.env.HIDESIGN_AUTH_MODE = 'none';
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  try {
    await closePgDb();
    await fn(tmpDir);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    await closePgDb();
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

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
      return this.childNodes.filter((n): n is MiniElement => n.nodeType === 1);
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
      const htmlEl =
        docRoot.querySelector('html') ??
        (() => {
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

function findPostgresBinaries(): { initdb: string; pgCtl: string } | null {
  const candidates = [
    '/opt/homebrew/opt/postgresql@16/bin',
    '/opt/homebrew/opt/postgresql@17/bin',
    '/opt/homebrew/opt/postgresql@15/bin',
    '/usr/local/opt/postgresql@16/bin',
    '/usr/lib/postgresql/16/bin',
  ];
  for (const dir of candidates) {
    const initdb = path.join(dir, 'initdb');
    const pgCtl = path.join(dir, 'pg_ctl');
    if (fsSync.existsSync(initdb) && fsSync.existsSync(pgCtl)) {
      return { initdb, pgCtl };
    }
  }
  return null;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

test('Stage 3 Flow Canvas: analyzePrototypeFlowGraph computes topological columns, trigger labels & broken-link ghost nodes', async () => {
  await withIsolatedEnv({}, async () => {
    const proj = await createNewProject('Flow Graph App', 'Multi-screen navigation test', {
      workspaceId: 'ws-flow',
    });
    const saved = await saveProject({
      ...proj,
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      files: {
        'index.html': `<!doctype html><html><body>
          <a href="catalog.html">Browse Catalog</a>
          <button data-nav-target="missing-checkout.html">Quick Buy</button>
        </body></html>`,
        'catalog.html': `<!doctype html><html><body>
          <a href="detail.html">View Product Detail</a>
        </body></html>`,
        'detail.html': `<!doctype html><html><body>
          <a href="index.html">Back Home</a>
        </body></html>`,
        'settings.html': `<!doctype html><html><body><h1>Settings</h1></body></html>`,
      },
      productGraph: {
        ...proj.productGraph,
        prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
        screens: [
          { id: 's1', code: '01', title: 'Home', filePath: 'index.html', route: '/' },
          { id: 's2', code: '02', title: 'Catalog', filePath: 'catalog.html', route: '/catalog' },
          { id: 's3', code: '03', title: 'Detail', filePath: 'detail.html', route: '/detail' },
          { id: 's4', code: '04', title: 'Settings', filePath: 'settings.html', route: '/settings' },
        ],
      },
    });

    const graph = analyzePrototypeFlowGraph(saved);
    // 4 real screens + 1 broken ghost target (missing-checkout.html)
    assert.equal(graph.nodes.length, 5);
    assert.equal(graph.brokenLinkCount, 1);

    const homeNode = graph.nodes.find((n) => n.filePath === 'index.html')!;
    const catalogNode = graph.nodes.find((n) => n.filePath === 'catalog.html')!;
    const detailNode = graph.nodes.find((n) => n.filePath === 'detail.html')!;
    const ghostNode = graph.nodes.find((n) => n.filePath === 'missing-checkout.html')!;

    assert.ok(homeNode.isEntry);
    assert.equal(homeNode.brokenOutgoingCount, 1);
    assert.ok(catalogNode.x > homeNode.x, 'Catalog must be positioned to the right of Entry Home');
    assert.ok(detailNode.x > catalogNode.x, 'Detail must be positioned to the right of Catalog');
    assert.ok(ghostNode.isBrokenGhost);
    assert.ok(ghostNode.x > homeNode.x);

    const validEdge = graph.edges.find(
      (e) => e.fromFilePath === 'index.html' && e.toFilePath === 'catalog.html'
    )!;
    assert.equal(validEdge.broken, false);
    assert.deepEqual(validEdge.triggerLabels, ['Browse Catalog']);

    const brokenEdge = graph.edges.find(
      (e) => e.fromFilePath === 'index.html' && e.toFilePath === 'missing-checkout.html'
    )!;
    assert.equal(brokenEdge.broken, true);
    assert.deepEqual(brokenEdge.triggerLabels, ['Quick Buy']);

    // Verify PrototypeFlowCanvas SSR in English has zero leaked CJK
    const flowEnHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(PrototypeFlowCanvas, {
          project: saved,
          activeFilePath: 'index.html',
          tokensCss: ':root { --accent: #181715; }',
          canWriteProject: true,
          isLiveModel: true,
          onSelectScreen: () => {},
          onCreateBrokenLinkScreen: () => {},
        })
      )
    );
    assertZeroCjk('PrototypeFlowCanvas (en)', flowEnHtml);
    assert.match(flowEnHtml, /Flow Canvas · 4 Screens/);
    assert.match(flowEnHtml, /Missing Target/);
    assert.match(flowEnHtml, /data-flow-edge-broken="true"/);
  });
});

test('W3C DTCG 2025.10 .tokens.json builder & export route preserve aliases, light/dark modes, and tweaks', async () => {
  const sampleTokensCss = `
    :root {
      --brand-500: #6366f1;
      --accent: var(--brand-500);
      --bg-canvas: #faf9f6;
      --text-primary: #181715;
      --radius-md: 10px;
      --font-sans: "Geist", -apple-system, sans-serif;
      --font-weight-bold: 700;
      --motion-fast: 160ms;
    }
    [data-theme="dark"] {
      --bg-canvas: #121211;
      --text-primary: #f5f4ef;
    }
  `;

  const doc = buildW3cDtcgTokensDocument({
    tokensCss: sampleTokensCss,
    designSystemSlug: 'indigo-pro',
    designSystemName: 'Indigo Pro',
    tweaks: {
      themeMode: 'auto',
      density: 'comfortable',
      accentColor: '#4f46e5',
      radiusPx: 14,
      fontScale: 1,
    } as any,
  });

  assert.equal(doc.$schema, 'https://www.designtokens.org/schemas/2025.10/format.json');
  const colorGroup = doc.color as Record<string, any>;
  assert.equal(colorGroup['brand-500'].$type, 'color');
  assert.equal(colorGroup['brand-500'].$value, '#6366f1');

  assert.equal(colorGroup['bg-canvas'].$type, 'color');
  assert.equal(colorGroup['bg-canvas'].$value, '#faf9f6');
  assert.equal(colorGroup['bg-canvas'].$extensions['com.hidesign'].modes.dark, '#121211');

  // Tweaks overrides
  assert.equal(colorGroup.accent.$value, '#4f46e5');
  const radiusGroup = doc.radius as Record<string, any>;
  assert.equal(radiusGroup['radius-md'].$type, 'dimension');
  assert.equal(radiusGroup['radius-md'].$value, '14px');

  const typographyGroup = doc.typography as Record<string, any>;
  assert.equal(typographyGroup['font-sans'].$type, 'fontFamily');
  assert.ok(Array.isArray(typographyGroup['font-sans'].$value));

  // Verify alias preservation when accent is NOT overridden by explicit tweak
  const rawAliasJson = JSON.parse(
    buildW3cDtcgTokensJson({
      tokensCss: sampleTokensCss,
      designSystemSlug: 'indigo-pro',
    })
  );
  assert.equal(rawAliasJson.color.accent.$value, '{color.brand-500}');

  // Verify API endpoint ?format=dtcg-tokens and ZIP bundle inclusion
  await withIsolatedEnv({}, async () => {
    const proj = await createNewProject('DTCG Export Project', 'Test W3C tokens export');
    const res = await projectExportGet(
      new Request(`http://localhost:3000/api/projects/${proj.id}/export?format=dtcg-tokens`),
      { params: Promise.resolve({ id: proj.id }) }
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /application\/design-tokens\+json/);
    const exportedJson = JSON.parse(await res.text());
    assert.equal(exportedJson.$schema, 'https://www.designtokens.org/schemas/2025.10/format.json');

    const zipRes = await projectExportGet(
      new Request(`http://localhost:3000/api/projects/${proj.id}/export?format=zip`),
      { params: Promise.resolve({ id: proj.id }) }
    );
    assert.equal(zipRes.status, 200);
    const zipBytes = Buffer.from(await zipRes.arrayBuffer());
    assert.ok(
      zipBytes.includes(Buffer.from('design.tokens.json')),
      'Project export ZIP bundle must include W3C DTCG design.tokens.json'
    );
  });
});

test('Direct Edit structural patches (reorder-sibling, duplicate-element, insert-html), semantic token swatches, and bridge features', () => {
  const prevDOMParser = (globalThis as any).DOMParser;
  (globalThis as any).DOMParser = createMiniDomParserClass();
  try {
    const initialHtml = stampSourceIds(`<!doctype html>
<html>
<body>
  <div class="cards" style="display: flex; gap: 12px">
    <article data-od-id="card-1" style="transform: translate(24px, -8px) scale(1.02)"><h3>First</h3><span data-od-id="badge-1">A</span></article>
    <article data-od-id="card-2"><h3>Second</h3></article>
    <article data-od-id="card-3"><h3>Third</h3></article>
  </div>
  <img data-od-id="hero-img" src="https://www.designtokens.org/logo.png" alt="Logo" />
</body>
</html>`);

    // 1. reorder-sibling: moves card-1 next, strips translate(...) while keeping scale(1.02)
    const moveNext = applyManualEditPatch(initialHtml, {
      id: 'card-1',
      kind: 'reorder-sibling',
      direction: 'next',
    });
    assert.equal(moveNext.ok, true);
    const idxCard2 = moveNext.source.indexOf('data-od-id="card-2"');
    const idxCard1 = moveNext.source.indexOf('data-od-id="card-1"');
    assert.ok(idxCard2 < idxCard1, 'card-1 must appear after card-2 after reorder-sibling next');
    assert.equal(
      moveNext.source.includes('translate('),
      false,
      'free-drag translate() must be stripped on flow reorder'
    );
    assert.ok(
      moveNext.source.includes('scale(1.02)'),
      'non-translate transform functions must be preserved'
    );

    // Boundary error when moving card-2 prev (already first)
    const atStartErr = applyManualEditPatch(moveNext.source, {
      id: 'card-2',
      kind: 'reorder-sibling',
      direction: 'prev',
    });
    assert.equal(atStartErr.ok, false);

    // Dynamic od-dyn:* nodes reject structural patches cleanly
    const dynErr = applyManualEditPatch(moveNext.source, {
      id: 'od-dyn:rows:0',
      kind: 'duplicate-element',
    });
    assert.equal(dynErr.ok, false);

    // 2. duplicate-element: clones card-1 right after itself with fresh recursive data-od-id values
    const dupRes = applyManualEditPatch(initialHtml, {
      id: 'card-1',
      kind: 'duplicate-element',
      newId: 'card-1-clone',
    });
    assert.equal(dupRes.ok, true);
    assert.match(dupRes.source, /data-od-id="card-1-clone"/);
    // Original badge-1 and cloned badge must NOT share duplicate data-od-id!
    const badge1Matches = dupRes.source.match(/data-od-id="badge-1"/g) || [];
    assert.equal(badge1Matches.length, 1, 'nested stamped elements must receive fresh unique IDs');
    const allIds = [...dupRes.source.matchAll(/data-od-id="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(allIds).size, allIds.length, 'every data-od-id in document must be unique');

    // 3. insert-html: strips <script> & inline event handlers, mints data-od-id, and rejects void inside
    const voidInsideErr = applyManualEditPatch(initialHtml, {
      id: 'hero-img',
      kind: 'insert-html',
      position: 'inside',
      html: '<div>Invalid child</div>',
    });
    assert.equal(voidInsideErr.ok, false);

    const insertRes = applyManualEditPatch(initialHtml, {
      id: 'card-2',
      kind: 'insert-html',
      position: 'after',
      newId: 'inserted-cta',
      html: '<button onclick="alert(1)" class="ds-cta">Action</button><script>evil()</script>',
    });
    assert.equal(insertRes.ok, true);
    assert.equal(insertRes.source.includes('<script'), false);
    assert.equal(insertRes.source.includes('onclick'), false);
    assert.match(insertRes.source, /<button[^>]*data-od-id="inserted-cta"/);

    // 4. Semantic token extraction & component extraction
    const tokens = extractSemanticCssTokens(`
      :root {
        --indigo-600: #4f46e5;
        --accent: var(--indigo-600);
        --surface-card: #ffffff;
        --border-subtle: #e5e7eb;
        --radius-card: 12px;
        --font-display: "Instrument Serif", serif;
      }
    `);
    const accentToken = tokens.colors.find((c) => c.cssVar === '--accent')!;
    assert.ok(accentToken);
    assert.equal(accentToken.varExpr, 'var(--accent)');
    assert.equal(accentToken.resolvedHex, '#4f46e5');
    assert.equal(accentToken.category, 'accent');
    assert.equal(tokens.radii[0]?.varExpr, 'var(--radius-card)');
    assert.equal(tokens.fonts[0]?.varExpr, 'var(--font-display)');

    const dsComps = extractInsertableDsComponents(
      `<section data-component="Pricing Card">
        <div class="p-card" onload="evil()"><h4>Pro Plan</h4></div>
        <script>alert(1)</script>
      </section>`,
      'en'
    );
    assert.ok(dsComps.length >= 4);
    assert.equal(dsComps[0]?.enLabel, 'Pricing Card');
    assert.equal(dsComps[0]?.html.includes('<script'), false);
    assert.equal(dsComps[0]?.html.includes('onload'), false);

    // 5. Bridge script includes multi-select, Cmd+D duplicate, flow reorder & HTML5 drop
    const bridgeJs = buildManualEditBridge();
    assert.ok(bridgeJs.includes('od-edit-duplicate-hotkey'));
    assert.ok(bridgeJs.includes('od-edit-reorder-commit'));
    assert.ok(bridgeJs.includes('od-edit-drop-insert'));
    assert.ok(bridgeJs.includes('od-edit-sync-structural-html'));
    assert.ok(bridgeJs.includes('application/x-hidesign-component'));

    // 6. ManualEditPanel renders token swatches, multi-select banner, clone, SVG & component drawer in EN with zero CJK
    const mockTarget: ManualEditTarget = {
      id: 'card-1',
      tagName: 'article',
      label: 'article.card',
      kind: 'container',
      fields: {},
      canEditText: false,
      isLayoutContainer: true,
      parentDisplay: 'flex',
      parentFlexDirection: 'row',
      siblingIndex: 1,
      siblingCount: 3,
      rect: { x: 20, y: 30, width: 320, height: 180 },
      styles: {
        color: 'var(--accent)',
        backgroundColor: '#ffffff',
        borderRadius: '12px',
      },
    };
    const panelEnHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(ManualEditPanel, {
          target: mockTarget,
          selectedIds: ['card-1', 'card-2'],
          tokensCss: ':root { --accent: #4f46e5; --bg-surface: #ffffff; --radius-md: 12px; }',
          componentsHtml: '',
          brandAssets: [],
          flowReorderMode: true,
          onToggleFlowReorderMode: () => {},
          onOpenBrandAssetsModal: () => {},
          onPreviewStyles: () => {},
          onPreviewText: () => {},
          onPreviewImage: () => {},
          onPreviewAttributes: () => {},
          onApplyPatch: () => {},
          onSelectTargetById: () => {},
          onHoverTargetById: () => {},
          onUndo: () => {},
          onRedo: () => {},
          canUndo: true,
          canRedo: false,
          onQuoteToChat: () => {},
          onClose: () => {},
        })
      )
    );
    assertZeroCjk('ManualEditPanel (multi-select + tokens + components, en)', panelEnHtml);
    assert.match(panelEnHtml, /2 elements selected · Batch style edit/);
    assert.match(panelEnHtml, /data-token-swatch="var\(--accent\)"/);
    assert.match(panelEnHtml, /data-manual-edit-duplicate="true"/);
    assert.match(panelEnHtml, /data-manual-edit-copy-figma-svg="true"/);
    assert.match(panelEnHtml, /data-manual-edit-reorder="prev"/);
    assert.match(panelEnHtml, /data-manual-edit-components-drawer="true"/);
  } finally {
    (globalThis as any).DOMParser = prevDOMParser;
  }
});

test('Figma-pasteable inline-styled SVG serializer handles gradients, strokes, multiline text & XML escaping', () => {
  const target: ManualEditTarget = {
    id: 'cta-hero',
    tagName: 'button',
    label: 'button.cta',
    kind: 'text',
    fields: {},
    canEditText: true,
    text: 'Launch Studio <Beta> & Ship Now',
    rect: { x: 0, y: 0, width: 240, height: 52 },
    styles: {
      color: '#ffffff',
      backgroundColor: '#181715',
      backgroundImage: 'linear-gradient(135deg, #6366f1, #ec4899)',
      borderRadius: '12px',
      borderWidth: '1px',
      borderStyle: 'solid',
      borderColor: '#4f46e5',
      fontSize: '15px',
      fontWeight: '600',
      textAlign: 'center',
      paddingTop: '12px',
      paddingRight: '20px',
      paddingBottom: '12px',
      paddingLeft: '20px',
    },
  };

  const svg = buildFigmaPasteableSvgFromTarget(target);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /viewBox="0 0 240 52"/);
  assert.match(svg, /<linearGradient id="hd-grad-cta-hero"/);
  assert.match(svg, /stop-color="#6366f1"/);
  assert.match(svg, /stop-color="#ec4899"/);
  assert.match(svg, /rx="12"/);
  assert.match(svg, /stroke="#4f46e5"/);
  // XML special chars in wrapped multi-line <text> layers must be escaped so SVG remains 100% well-formed XML for Figma paste
  assert.ok(svg.includes('&lt;Beta&gt;'));
  assert.ok(svg.includes('&amp; Ship Now'));
  assert.equal(svg.includes('<Beta>'), false);
});

test('Workspace Brand Assets: SVG XSS sanitization, .woff2 magic-byte validation, RBAC, 0600 fs & PostgreSQL 16 parity', async (t) => {
  // Craft a minimal valid WOFF2 header ("wOF2" = 0x77 0x4F 0x46 0x32 + 44 bytes header)
  const validWoff2Buf = Buffer.alloc(64, 0);
  validWoff2Buf.write('wOF2', 0, 'ascii');
  const validWoff2DataUrl = `data:font/woff2;base64,${validWoff2Buf.toString('base64')}`;

  const fakeWoff2Buf = Buffer.from('NOT_A_WOFF2_FONT_FILE_HEADER', 'utf8');
  const fakeWoff2DataUrl = `data:font/woff2;base64,${fakeWoff2Buf.toString('base64')}`;

  const maliciousSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" onload="alert('xss')">
    <script>fetch('https://evil.example.com')</script>
    <foreignObject><iframe src="https://evil.example.com"></iframe></foreignObject>
    <a href="javascript:alert(1)"><circle cx="32" cy="32" r="24" fill="#181715" onclick="evil()" /></a>
  </svg>`;
  const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(maliciousSvg, 'utf8').toString('base64')}`;

  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_ENCRYPTION_KEY:
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      HIDESIGN_MAX_BRAND_ASSETS_PER_WORKSPACE: '3',
    },
    async (tmpDir) => {
      const owner = await registerUser({
        email: 'owner-brand@example.com',
        name: 'Brand Owner',
        password: 'Password123!',
      });
      const viewer = await registerUser({
        email: 'viewer-brand@example.com',
        name: 'Brand Viewer',
        password: 'Password123!',
      });
      const wsId = owner.user.workspaceId;
      await addWorkspaceMemberByEmail(owner.user, wsId, {
        email: 'viewer-brand@example.com',
        role: 'viewer',
      });
      await switchUserWorkspace(viewer.user, wsId, viewer.token);

      // 0. Viewer role is rejected with 403 on POST
      const viewerPostRes = await brandAssetsPost(
        new Request('http://localhost:3000/api/workspace/brand-assets', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `hidesign_session=${viewer.token}; hidesign_locale=en`,
          },
          body: JSON.stringify({
            kind: 'logo',
            name: 'Forbidden Upload',
            dataUrl: svgDataUrl,
          }),
        })
      );
      assert.equal(viewerPostRes.status, 403);
      const viewerErrJson = (await viewerPostRes.json()) as { error: string };
      assertZeroCjk('Viewer 403 brand asset error (en)', viewerErrJson.error);

      // 1. Corrupt .woff2 is rejected with localized English error
      const badFontRes = await brandAssetsPost(
        new Request('http://localhost:3000/api/workspace/brand-assets', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `hidesign_session=${owner.token}; hidesign_locale=en`,
          },
          body: JSON.stringify({
            kind: 'font',
            name: 'Corrupt Sans',
            fontFamily: 'Corrupt Sans',
            dataUrl: fakeWoff2DataUrl,
          }),
        })
      );
      assert.equal(badFontRes.status, 400);
      const badFontJson = (await badFontRes.json()) as { error: string };
      assertZeroCjk('Corrupt woff2 error (en)', badFontJson.error);
      assert.match(badFontJson.error, /wOF2/);

      // 2. Valid .woff2 succeeds and generates @font-face CSS
      const okFontRes = await brandAssetsPost(
        new Request('http://localhost:3000/api/workspace/brand-assets', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `hidesign_session=${owner.token}`,
          },
          body: JSON.stringify({
            kind: 'font',
            name: 'Acme Display',
            fontFamily: 'Acme Display',
            fontWeight: '100 900',
            dataUrl: validWoff2DataUrl,
          }),
        })
      );
      assert.equal(okFontRes.status, 201);
      const okFontJson = (await okFontRes.json()) as { asset: any };
      assert.equal(okFontJson.asset.kind, 'font');
      assert.equal(okFontJson.asset.fontFamily, 'Acme Display');

      const fontFaceCss = buildBrandAssetsFontFaceCss([okFontJson.asset]);
      assert.match(fontFaceCss, /@font-face/);
      assert.match(fontFaceCss, /font-family: "Acme Display"/);
      assert.match(fontFaceCss, /format\("woff2"\)/);

      // 3. Malicious SVG upload is sanitized of <script>, <foreignObject>, onload, onclick, javascript:
      const svgRes = await brandAssetsPost(
        new Request('http://localhost:3000/api/workspace/brand-assets', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `hidesign_session=${owner.token}`,
          },
          body: JSON.stringify({
            kind: 'logo',
            name: 'Acme Mark',
            dataUrl: svgDataUrl,
          }),
        })
      );
      assert.equal(svgRes.status, 201);
      const svgJson = (await svgRes.json()) as { asset: any };
      const decodedSvg = Buffer.from(
        svgJson.asset.dataUrl.replace(/^data:image\/svg\+xml;base64,/, ''),
        'base64'
      ).toString('utf8');
      assert.equal(decodedSvg.includes('<script'), false);
      assert.equal(decodedSvg.includes('foreignObject'), false);
      assert.equal(decodedSvg.includes('onload'), false);
      assert.equal(decodedSvg.includes('onclick'), false);
      assert.equal(decodedSvg.includes('javascript:'), false);
      assert.ok(decodedSvg.includes('<circle'));

      // 4. Verify local-fs brand-assets.json has strict 0600 permissions
      const storePath = path.join(tmpDir, 'brand-assets.json');
      const st = await fs.stat(storePath);
      assert.equal(st.mode & 0o777, 0o600, 'brand-assets.json must enforce 0600 permissions');

      // 5. Workspace quota cap (3) is enforced
      await createWorkspaceBrandAsset({
        workspaceId: wsId,
        kind: 'image',
        name: 'Banner 3',
        dataUrl: svgDataUrl,
      });
      await assert.rejects(
        () =>
          createWorkspaceBrandAsset({
            workspaceId: wsId,
            kind: 'image',
            name: 'Banner 4 Overflow',
            dataUrl: svgDataUrl,
          }),
        /最多保存 3 项品牌资产/
      );

      // 6. List, Delete & cascadeCleanupWorkspaceData
      const listRes = await brandAssetsGet(
        new Request('http://localhost:3000/api/workspace/brand-assets', {
          headers: { Cookie: `hidesign_session=${owner.token}` },
        })
      );
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { assets: any[] };
      assert.equal(listJson.assets.length, 3);

      // BrandAssetsModal English SSR zero-CJK verification
      const modalEnHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: 'en' },
          React.createElement(BrandAssetsModal, {
            open: true,
            assets: listJson.assets,
            canWrite: true,
            activeTargetTag: 'img',
            onApplyAssetToTarget: () => {},
            onUploadAsset: async () => {},
            onDeleteAsset: async () => {},
            onClose: () => {},
          })
        )
      );
      assertZeroCjk('BrandAssetsModal (en)', modalEnHtml);
      assert.match(modalEnHtml, /Workspace Brand Assets/);
      assert.match(modalEnHtml, /Replace Image/);
      assert.match(modalEnHtml, /Apply Font/);

      const delRes = await brandAssetByIdDelete(
        new Request(
          `http://localhost:3000/api/workspace/brand-assets/${okFontJson.asset.id}`,
          {
            method: 'DELETE',
            headers: { Cookie: `hidesign_session=${owner.token}` },
          }
        ),
        { params: Promise.resolve({ id: okFontJson.asset.id }) }
      );
      assert.equal(delRes.status, 200);
      assert.equal((await listWorkspaceBrandAssets(wsId)).length, 2);

      // Cascade workspace cleanup wipes remaining brand assets
      const { workspace: tempWs } = await createWorkspaceForUser(owner.user, {
        name: 'Temp Brand WS',
      });
      await createWorkspaceBrandAsset({
        workspaceId: tempWs.id,
        kind: 'logo',
        name: 'Temp Logo',
        dataUrl: svgDataUrl,
      });
      assert.equal((await listWorkspaceBrandAssets(tempWs.id)).length, 1);
      await cascadeCleanupWorkspaceData(tempWs.id);
      assert.equal((await listWorkspaceBrandAssets(tempWs.id)).length, 0);
    }
  );

  // 7. PostgreSQL 16 workspace_brand_assets backend parity
  const externalUrl = process.env.HIDESIGN_CI_POSTGRES_URL?.trim();
  const pgBins = externalUrl ? null : findPostgresBinaries();
  if (!externalUrl && !pgBins) {
    t.diagnostic('Skipping PostgreSQL brand_assets sub-check (no local pg_ctl)');
    return;
  }

  let pgDataDir: string | null = null;
  let pgUrl = externalUrl || '';
  if (!externalUrl && pgBins) {
    pgDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-pg-p1b2-'));
    const port = await getFreePort();
    execFileSync(
      pgBins.initdb,
      ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--no-locale', '-E', 'UTF8'],
      { stdio: 'ignore' }
    );
    execFileSync(
      pgBins.pgCtl,
      ['-D', pgDataDir, '-o', `-F -p ${port} -h 127.0.0.1 -k ${pgDataDir}`, '-w', 'start'],
      { stdio: 'ignore' }
    );
    pgUrl = `postgres://postgres@127.0.0.1:${port}/postgres`;
  }

  try {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts/db-migrate.mjs')], {
      env: { ...process.env, DATABASE_URL: pgUrl },
      stdio: 'pipe',
    });

    await withIsolatedEnv(
      {
        DATABASE_URL: pgUrl,
        HIDESIGN_AUTH_MODE: 'accounts',
        HIDESIGN_ALLOW_SIGNUP: 'true',
        HIDESIGN_ENCRYPTION_KEY:
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
      async () => {
        const pgOwner = await registerUser({
          email: `pg-brand-${Date.now()}@example.com`,
          name: 'PG Brand Owner',
          password: 'Password123!',
        });
        const pgWsId = pgOwner.user.workspaceId;

        const created = await createWorkspaceBrandAsset({
          workspaceId: pgWsId,
          kind: 'font',
          name: 'PG Brand Font',
          fontFamily: 'PG Sans',
          dataUrl: validWoff2DataUrl,
        });
        const pgList = await listWorkspaceBrandAssets(pgWsId);
        assert.equal(pgList.length, 1);
        assert.equal(pgList[0]?.id, created.id);
        assert.equal(pgList[0]?.fontFamily, 'PG Sans');

        const deleted = await deleteWorkspaceBrandAsset(created.id, pgWsId);
        assert.equal(deleted, true);
        assert.equal((await listWorkspaceBrandAssets(pgWsId)).length, 0);
      }
    );
  } finally {
    if (pgDataDir && pgBins) {
      try {
        execFileSync(pgBins.pgCtl, ['-D', pgDataDir, '-m', 'immediate', 'stop'], {
          stdio: 'ignore',
        });
      } catch {
        // ignore
      }
      await fs.rm(pgDataDir, { recursive: true, force: true }).catch(() => {});
    }
  }
});
