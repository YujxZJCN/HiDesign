import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildExcalidrawLibFromSelectedElements,
  cloneAndPlaceStencilElements,
  detectOutdatedProjectResources,
  ensureEnglishExactCatalogLoaded,
  expandComponentResourceForCanvas,
  tokenizeHtmlColorsAgainstTokensCss,
  type DesignSystemCatalogItem,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import {
  closePgDb,
  createWorkspaceResource,
  flushPendingProjectStoreWrites,
  listWorkspaceResources,
  updateWorkspaceResource,
  upsertWorkspaceBrandKit,
} from '@hidesign/db';
import { createCustomDesignSystem } from '@hidesign/agent-core';
import { buildManualEditBridge } from '@hidesign/open-design-kit/edit-mode';
import { GET as assetsGet } from '../apps/web/app/api/assets/route';
import { POST as assetsImportPost } from '../apps/web/app/api/assets/import/route';
import { ResourceLibraryView } from '../apps/web/src/components/od/ResourceLibraryView';
import { ProjectResourceDrawer } from '../apps/web/src/components/od/ProjectResourceDrawer';
import { WorkspaceChrome } from '../apps/web/src/components/od/WorkspaceChrome';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import {
  buildHomeSectionUrl,
  getHomeSectionPath,
  normalizeHomeSection,
  parseStudioLocation,
} from '../apps/web/src/lib/studioRouting';

const CJK_RE = /[\u4e00-\u9fff]/;

function assertZeroUnmarkedCjkInEnglishHtml(label: string, html: string): void {
  // Strip raw user-authored content spans (`data-i18n-raw="true"`), option values, and iframe srcDocs
  const cleaned = html
    .replace(
      /<button[^>]*data-hidesign-lang-switcher="true"[\s\S]*?<\/button>/g,
      '<button data-hidesign-lang-switcher="true"></button>'
    )
    .replace(/<([a-z0-9-]+)[^>]*\bdata-i18n-raw="true"[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<input[^>]*\bdata-i18n-raw="true"[^>]*\/?>/gi, '')
    .replace(/<img[^>]*\bdata-i18n-raw="true"[^>]*\/?>/gi, '')
    .replace(/\s(?:value|srcDoc|title)="[^"]*"/gi, '');
  const match = CJK_RE.exec(cleaned);
  assert.equal(
    match,
    null,
    `[${label}] leaked untranslated CJK "${match?.[0] || ''}" near: ${
      match ? cleaned.slice(Math.max(0, match.index - 45), match.index + 65) : ''
    }`
  );
}

async function withIsolatedTouchpointEnv(fn: (tmpDir: string) => Promise<void>): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-res-ui-test-'));
  const prevDir = process.env.HIDESIGN_DATA_DIR;
  const prevDb = process.env.DATABASE_URL;
  const prevAuth = process.env.HIDESIGN_AUTH_MODE;
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  delete process.env.DATABASE_URL;
  process.env.HIDESIGN_AUTH_MODE = 'none';
  try {
    await closePgDb();
    await fn(tmpDir);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    await closePgDb();
    if (prevDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDir;
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
    if (prevAuth === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuth;
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function buildMinimalPng(w: number, h: number): Buffer {
  const buf = Buffer.alloc(33, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function buildMinimalWav(): Buffer {
  const samples = 200;
  const buf = Buffer.alloc(44 + samples * 2, 0);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(22050, 24);
  buf.writeUInt32LE(44100, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
}

test('/resources route codec, ResourceLibraryView (all 9 specimen families + Brand Kits), WorkspaceChrome & ProjectResourceDrawer render cleanly in ZH and EN with zero CJK leaks', async () => {
  await ensureEnglishExactCatalogLoaded();

  // 1. /resources URL routing parity (preserving /design-systems 100%)
  assert.equal(getHomeSectionPath('resources'), '/resources');
  assert.equal(getHomeSectionPath('design-systems'), '/design-systems');
  assert.equal(normalizeHomeSection(' RESOURCES '), 'resources');
  const parsedLoc = parseStudioLocation('/resources/', '?q=teahouse&category=typography');
  assert.equal(parsedLoc.view, 'home');
  if (parsedLoc.view === 'home') {
    assert.equal(parsedLoc.homeSection, 'resources');
    assert.equal(parsedLoc.homeQuery.q, 'teahouse');
    assert.equal(parsedLoc.homeQuery.category, 'typography');
  }
  assert.equal(
    buildHomeSectionUrl('resources', {
      filters: { resSearch: 'logo', resCategory: 'vectors' },
    }),
    '/resources?q=logo&category=vectors'
  );

  await withIsolatedTouchpointEnv(async () => {
    const woffHeader = Buffer.concat([Buffer.from('wOF2', 'ascii'), Buffer.alloc(44, 0x22)]);
    const fontRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'font',
      name: 'Brand Editorial',
      fontFamily: 'Brand Editorial',
      buffer: woffHeader,
      mimeTypeHint: 'font/woff2',
      autoCompressFontToWoff: false,
    });
    const logoRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'vector',
      name: 'Primary Mark',
      slugHint: 'primary-mark',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="#181715"/></svg>',
      darkVariantDataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="#ffffff"/></svg>').toString('base64')}`,
      officialLocked: true,
    });
    const packRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'icon-pack',
      name: 'Core UI Icons',
      slugHint: 'core-ui',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="bell" viewBox="0 0 24 24"><path d="M12 3a6 6 0 0 1 6 6v5H6V9a6 6 0 0 1 6-6z"/></symbol></svg>',
    });
    const spriteRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'spritesheet',
      name: 'Hero Runner',
      buffer: buildMinimalPng(128, 32),
    });
    const compRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'component',
      name: 'Promo Banner',
      textContent: '<div class="banner" style="background:var(--surface);color:var(--fg)"><span data-slot="headline">Spring Blend</span></div>',
    });
    const audioRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'audio',
      name: 'Click Chime',
      buffer: buildMinimalWav(),
    });
    const dsRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'dataset',
      name: 'Products',
      textContent: JSON.stringify([{ sku: 'A1', price: 29 }]),
    });
    const glossaryRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'glossary',
      name: 'Voice Guide',
      textContent: '# Preferred\n- Tea: Artisan Tea\n# Forbidden\n- Buy -> Order',
    });
    const stencilRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'stencil',
      name: 'Mobile Bottom Tab',
      textContent: JSON.stringify({
        type: 'excalidrawlib',
        version: 2,
        libraryItems: [
          {
            id: 'tab-1',
            elements: [{ id: 'r1', type: 'rectangle', x: 0, y: 0, width: 375, height: 56 }],
          },
        ],
      }),
    });
    const skillRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'skill',
      name: 'Mobile Touch Rule',
      textContent: '---\nstages: sketch, prototype\n---\n- Min 44px tap target',
    });
    const tempProjectRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      projectId: 'proj-alpha',
      kind: 'image',
      name: 'Draft Sketch Photo',
      buffer: buildMinimalPng(320, 240),
    });

    const brandKit: WorkspaceBrandKitRecord = await upsertWorkspaceBrandKit({
      workspaceId: 'ws-demo',
      name: 'Acme 2026 Kit',
      description: 'Core typography, dual-polarity logo & dataset',
      designSystemSlug: 'claude',
      resourceUris: [fontRes.uri, logoRes.uri, packRes.uri, dsRes.uri],
      isDefault: true,
      officialLocked: true,
    });

    const allResources: WorkspaceResourceRecord[] = [
      fontRes,
      { ...logoRes, projectRefCount: 2 },
      packRes,
      spriteRes,
      compRes,
      audioRes,
      dsRes,
      glossaryRes,
      stencilRes,
      skillRes,
      tempProjectRes,
    ];
    const mockDs: DesignSystemCatalogItem[] = [
      {
        id: 'claude',
        slug: 'claude',
        name: 'Claude',
        category: 'AI 与开发',
        description: 'Warm literary salon palette',
        swatch: { accent: '#c96442', bg: '#f5f4ed', ink: '#141413' },
      },
    ];

    // 2. Render ResourceLibraryView in ZH & EN
    for (const locale of ['zh', 'en'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: locale },
          React.createElement(ResourceLibraryView, {
            resources: allResources,
            brandKits: [brandKit],
            designSystems: mockDs,
            tokensBySlug: { claude: ':root { --bg: #f5f4ed; --fg: #141413; --accent: #c96442; }' },
            canWriteResources: true,
            canManageOfficialLock: true,
            canWriteProject: true,
            onCreateResource: async () => fontRes,
            onUpdateResource: async () => fontRes,
            onDeleteResource: async () => undefined,
            onUpsertBrandKit: async () => brandKit,
            onDeleteBrandKit: async () => undefined,
          })
        )
      );
      assert.ok(html.includes('data-hidesign-resource-library-view="true"'));
      assert.ok(html.includes(`data-brand-kit-card="${brandKit.slug}"`));
      assert.ok(html.includes(`data-resource-card="${logoRes.uri}"`));
      assert.ok(html.includes(`data-resource-card="${compRes.uri}"`));
      assert.ok(html.includes(`data-resource-card="${stencilRes.uri}"`));
      if (locale === 'zh') {
        assert.ok(html.includes('统一设计资源库'));
        assert.ok(html.includes('亮/暗双版已配对'));
        assert.ok(html.includes('2 个项目引用'));
        assert.ok(html.includes('废弃'), 'Referenced resource must render Deprecate instead of hard Delete');
      } else {
        assert.ok(html.includes('Unified Design Resource Library'));
        assert.ok(html.includes('Light/Dark Paired'));
        assertZeroUnmarkedCjkInEnglishHtml('ResourceLibraryView EN', html);
      }
    }

    // 3. Render WorkspaceChrome active on `/resources` in EN
    const chromeEn = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(WorkspaceChrome, {
          activeView: 'home',
          homeSection: 'resources',
          activeProjectId: null,
          openProjectIds: [],
          projects: [],
          railOpen: true,
          isLiveModel: false,
          modelLabel: '',
          onToggleRail: () => undefined,
          onGoHome: () => undefined,
          onSelectProjectTab: () => undefined,
          onCloseProjectTab: () => undefined,
          onOpenNewProject: () => undefined,
          onOpenCommandPalette: () => undefined,
          onOpenModelSettings: () => undefined,
        })
      )
    );
    assert.ok(chromeEn.includes('data-hidesign-chrome-resources="true"'));
    assert.ok(chromeEn.includes('aria-current="page"'));
    assertZeroUnmarkedCjkInEnglishHtml('WorkspaceChrome EN (/resources)', chromeEn);

    // 4. Render ProjectResourceDrawer (`⌘⇧L`) across Sketch & Prototype & Project-Temp L1 tab in EN
    for (const st of ['sketch', 'prototype'] as const) {
      const drawerEn = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: 'en' },
          React.createElement(ProjectResourceDrawer, {
            open: true,
            projectId: 'proj-alpha',
            stage: st,
            resources: allResources,
            brandKits: [brandKit],
            mountedBrandKitId: brandKit.id,
            boundResourceUris: [dsRes.uri],
            activeTargetTag: 'img',
            onChangeMountedBrandKit: () => undefined,
            onToggleBindResource: () => undefined,
            onInsertStencil: () => undefined,
            onApplyResourceToPrototype: () => undefined,
            onCreateResource: async () => fontRes,
            onPromoteResource: async () => undefined,
            onDeleteResource: async () => undefined,
            onClose: () => undefined,
          })
        )
      );
      assert.ok(drawerEn.includes('data-project-resource-drawer="true"'));
      if (st === 'sketch') {
        assert.ok(drawerEn.includes('Insert Stencil'));
      } else {
        assert.ok(drawerEn.includes('Expand &amp; Insert'));
        assert.ok(drawerEn.includes('Replace Image'));
      }
      assertZeroUnmarkedCjkInEnglishHtml(`ProjectResourceDrawer EN (${st})`, drawerEn);
    }
  });
});

test('Design System .hidesign-ds.json export bundles linked custom font & paired dark-variant logo and restores them into a fresh workspace on import', async () => {
  await withIsolatedTouchpointEnv(async () => {
    const woffBytes = Buffer.concat([Buffer.from('wOF2', 'ascii'), Buffer.alloc(64, 0x3c)]);
    const font = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'font',
      name: 'Celadon Serif',
      slugHint: 'celadon-serif',
      fontFamily: 'Celadon Serif',
      buffer: woffBytes,
      mimeTypeHint: 'font/woff2',
      autoCompressFontToWoff: false,
    });
    const logo = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'vector',
      name: 'Celadon Seal',
      slugHint: 'celadon-seal',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#0f766e"/></svg>',
      darkVariantDataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#99f6e4"/></svg>').toString('base64')}`,
    });

    const ds = await createCustomDesignSystem(
      {
        name: 'Celadon Tea System',
        category: '消费与内容',
        accentColor: '#0f766e',
        bgColor: '#faf9f5',
        inkColor: '#181715',
        fontDisplay: '"Celadon Serif", serif',
        fontBody: '"PingFang SC", sans-serif',
        linkedResources: {
          fontDisplayUri: font.uri,
          logoUri: logo.uri,
        },
        skipLlmEnrichment: true,
      },
      'ws-demo'
    );
    assert.equal(ds.linkedResources?.fontDisplayUri, 'res://font/celadon-serif');
    assert.equal(ds.linkedResources?.logoUri, 'res://vector/celadon-seal');

    const exportRes = await assetsGet(
      new Request(`http://localhost/api/assets?export=${encodeURIComponent(ds.slug)}`)
    );
    assert.equal(exportRes.status, 200);
    const exportedJsonText = await exportRes.text();
    const exportedPkg = JSON.parse(exportedJsonText) as {
      format: string;
      designSystem: { linkedResources?: { fontDisplayUri?: string; logoUri?: string } };
      embeddedResources?: Array<{ uri: string; darkVariantBase64?: string }>;
    };
    assert.equal(exportedPkg.format, 'hidesign-design-system/v1');
    assert.equal(exportedPkg.embeddedResources?.length, 2);
    assert.ok(exportedPkg.embeddedResources?.some((e) => e.uri === 'res://font/celadon-serif'));
    assert.ok(
      exportedPkg.embeddedResources?.some(
        (e) => e.uri === 'res://vector/celadon-seal' && Boolean(e.darkVariantBase64)
      )
    );

    // Import into a brand-new isolated data directory -> restores BOTH the Design System AND its embedded CAS font + dual-polarity logo!
    await withIsolatedTouchpointEnv(async () => {
      const importRes = await assetsImportPost(
        new Request('http://localhost/api/assets/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: exportedJsonText,
            fileName: 'celadon.hidesign-ds.json',
          }),
        })
      );
      assert.equal(importRes.status, 201);
      const importJson = (await importRes.json()) as {
        imported?: DesignSystemCatalogItem[];
      };
      assert.equal(importJson.imported?.length, 1);
      assert.equal(
        importJson.imported?.[0]?.linkedResources?.fontDisplayUri,
        'res://font/celadon-serif'
      );

      const restoredResources = await listWorkspaceResources('ws-demo');
      assert.equal(restoredResources.length, 2);
      const restoredLogo = restoredResources.find((r) => r.uri === 'res://vector/celadon-seal');
      assert.ok(restoredLogo?.darkVariantSha256, 'Paired dark logo variant must survive DS package import');
    });
  });
});

test('Stage 2 Stencil save/insert round-trip, Stage 3 component expansion + outdated detection, Reverse Precipitation color tokenizer & bridge.ts drop-resource VM runtime', async () => {
  // 1. Stage 2 Sketch: save selected rectangle + bound text child into `.excalidrawlib`, then insert beside existing canvas elements
  const liveCanvasEls = [
    {
      id: 'rect-nav',
      type: 'rectangle',
      x: 340,
      y: 220,
      width: 375,
      height: 48,
      groupIds: ['grp-header'],
      boundElements: [{ id: 'txt-nav', type: 'text' }],
    },
    {
      id: 'txt-nav',
      type: 'text',
      x: 480,
      y: 234,
      width: 80,
      height: 20,
      containerId: 'rect-nav',
      groupIds: ['grp-header'],
      text: '点单首页',
    },
    {
      id: 'unselected-box',
      type: 'rectangle',
      x: 100,
      y: 100,
      width: 200,
      height: 400,
    },
  ];
  // Notice user only selected `'rect-nav'` — bound `'txt-nav'` MUST be included automatically!
  const libJson = buildExcalidrawLibFromSelectedElements(
    liveCanvasEls,
    ['rect-nav'],
    'Mobile Header Stencil'
  );
  const parsedLib = JSON.parse(libJson) as {
    type: string;
    libraryItems: Array<{ elements: Array<{ id: string; x: number; y: number }> }>;
  };
  assert.equal(parsedLib.type, 'excalidrawlib');
  assert.equal(parsedLib.libraryItems[0]?.elements.length, 2);
  assert.equal(parsedLib.libraryItems[0]?.elements[0]?.x, 0, 'Origin X must normalize to 0');
  assert.equal(parsedLib.libraryItems[0]?.elements[0]?.y, 0, 'Origin Y must normalize to 0');

  const inserted = cloneAndPlaceStencilElements(libJson, liveCanvasEls);
  assert.equal(inserted.length, 2);
  const clonedRect = inserted.find((e) => e.type === 'rectangle')!;
  const clonedTxt = inserted.find((e) => e.type === 'text')!;
  assert.notEqual(clonedRect.id, 'rect-nav', 'Cloned stencil element must receive fresh ID');
  assert.equal(
    clonedTxt.containerId,
    clonedRect.id,
    'Bound text containerId must remap to cloned rectangle ID'
  );
  assert.ok(
    Number(clonedRect.x) >= 340 + 375 + 60,
    `Inserted stencil should place to the right of existing elements, got x=${clonedRect.x}`
  );

  // 2. Stage 3 Component Expansion (`data-hd-component` + `data-hd-component-sha`) & version update detection
  await withIsolatedTouchpointEnv(async () => {
    const compV1 = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'component',
      name: 'Order CTA Card',
      slugHint: 'order-cta',
      textContent: '<section class="cta-card"><h4>立即自提</h4><button type="button">下单</button></section>',
    });
    const expandedHtml = expandComponentResourceForCanvas(
      compV1,
      '<section class="cta-card"><h4>立即自提</h4><button type="button">下单</button></section>'
    );
    assert.ok(expandedHtml.includes('data-hd-component="res://component/order-cta"'));
    assert.ok(expandedHtml.includes(`data-hd-component-sha="${compV1.sha256}"`));
    assert.ok(expandedHtml.includes('<h4>立即自提</h4>'), 'Inner DOM must remain real editable HTML');

    const compV2 = await updateWorkspaceResource({
      id: compV1.id,
      workspaceId: 'ws-demo',
      textContent: '<section class="cta-card"><h4>预约到店自提</h4><button type="button">立即预约</button></section>',
    });
    const notices = detectOutdatedProjectResources(
      { files: { 'index.html': `<!doctype html><html><body>${expandedHtml}</body></html>` } },
      [compV2]
    );
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.isExpandedComponent, true);
    assert.equal(notices[0]?.lockedSha256, compV1.sha256);
    assert.equal(notices[0]?.latestSha256, compV2.sha256);
  });

  // 3. Reverse Precipitation: `tokenizeHtmlColorsAgainstTokensCss` strips `data-od-*` and replaces palette hexes with `var(--*)`
  const tokensCss = `:root { --bg: #f5f4ed; --surface: #faf9f5; --fg: #141413; --accent: #c96442; --border: #f0eee6; }`;
  const rawDomOuterHtml = `<div data-od-id="od-12" data-od-edit-selected style="background:#faf9f5;color:#141413;border:1px solid #f0eee6"><button data-od-id="od-13" style="background:#C96442;color:#ffffff">点单</button></div>`;
  const tokenized = tokenizeHtmlColorsAgainstTokensCss(rawDomOuterHtml, tokensCss);
  assert.equal(tokenized.tokenizedHtml.includes('data-od-id'), false);
  assert.equal(tokenized.tokenizedHtml.includes('data-od-edit-selected'), false);
  assert.equal(tokenized.replacedCount, 4);
  assert.ok(tokenized.tokenizedHtml.includes('background:var(--surface)'));
  assert.ok(tokenized.tokenizedHtml.includes('color:var(--fg)'));
  assert.ok(tokenized.tokenizedHtml.includes('background:var(--accent)'));
  assert.ok(tokenized.consumedTokens.includes('--accent'));

  // 4. `bridge.ts` VM runtime: dropping `application/x-hidesign-resource` onto `<img>` in Direct Edit mode emits `od-edit-drop-resource`
  const bridgeScriptTag = buildManualEditBridge(true, '*');
  const jsBody = bridgeScriptTag
    .replace(/^<script[^>]*>/i, '')
    .replace(/<\/script>$/i, '');

  const postedMessages: unknown[] = [];
  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const fakeImg = {
    nodeType: 1,
    tagName: 'IMG',
    id: '',
    attributes: new Map<string, string>([['data-od-id', 'od-hero-img']]),
    getAttribute(k: string) {
      return this.attributes.get(k) ?? null;
    },
    setAttribute(k: string, v: string) {
      this.attributes.set(k, v);
    },
    hasAttribute(k: string) {
      return this.attributes.has(k);
    },
    removeAttribute(k: string) {
      this.attributes.delete(k);
    },
    getBoundingClientRect() {
      return { left: 20, top: 20, width: 120, height: 60, right: 140, bottom: 80 };
    },
    closest() {
      return null;
    },
    matches(sel: string) {
      return sel.includes('img');
    },
  };
  const fakeBody = {
    nodeType: 1,
    tagName: 'BODY',
    children: [fakeImg],
    querySelectorAll() {
      return [fakeImg];
    },
    contains() {
      return true;
    },
    getAttribute() {
      return null;
    },
  };
  (fakeImg as Record<string, unknown>).parentElement = fakeBody;

  const sandboxDocument = {
    readyState: 'complete',
    body: fakeBody,
    documentElement: {
      toggleAttribute() {},
      getAttribute() {
        return null;
      },
      clientWidth: 1280,
      clientHeight: 800,
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
    elementFromPoint() {
      return fakeImg;
    },
    elementsFromPoint() {
      return [fakeImg, fakeBody];
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [fakeImg];
    },
    createElement() {
      return {
        style: {},
        setAttribute() {},
        appendChild() {},
        remove() {},
      };
    },
  };
  const sandboxWindow: Record<string, unknown> = {
    document: sandboxDocument,
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    parent: {
      postMessage(payload: unknown) {
        postedMessages.push(payload);
      },
    },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle() {
      return {
        display: 'inline-block',
        position: 'static',
        visibility: 'visible',
        opacity: '1',
        pointerEvents: 'auto',
      };
    },
    requestAnimationFrame(cb: () => void) {
      cb();
      return 1;
    },
    cancelAnimationFrame() {},
    setTimeout() {
      return 1;
    },
    clearTimeout() {},
  };
  sandboxWindow.window = sandboxWindow;

  vm.runInNewContext(jsBody, sandboxWindow);

  const dropHandlers = docListeners.get('drop') || [];
  assert.ok(dropHandlers.length > 0, 'bridge.ts must attach capture-phase drop listener');
  for (const fn of dropHandlers) {
    fn({
      target: fakeImg,
      clientX: 40,
      clientY: 40,
      preventDefault() {},
      stopPropagation() {},
      dataTransfer: {
        types: ['application/x-hidesign-resource'],
        getData(mime: string) {
          return mime === 'application/x-hidesign-resource'
            ? JSON.stringify({
                id: 'res-logo-1',
                kind: 'vector',
                uri: 'res://vector/brand-logo',
                name: 'Brand Logo',
              })
            : '';
        },
      },
    });
  }

  const dropMsg = postedMessages.find(
    (m) => Boolean(m && typeof m === 'object' && (m as { type?: string }).type === 'od-edit-drop-resource')
  ) as { id: string; tagName: string; resource: { uri: string } } | undefined;
  assert.ok(dropMsg, 'Dropping application/x-hidesign-resource must emit od-edit-drop-resource');
  assert.equal(dropMsg.id, 'od-hero-img');
  assert.equal(dropMsg.tagName, 'img');
  assert.equal(dropMsg.resource.uri, 'res://vector/brand-logo');
});
