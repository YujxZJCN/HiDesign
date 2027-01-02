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
  dehydrateSandboxRuntimeDomHtml,
  detectOutdatedProjectResources,
  ensureEnglishExactCatalogLoaded,
  expandComponentResourceForCanvas,
  tokenizeHtmlColorsAgainstTokensCss,
  upgradeExpandedComponentsInHtml,
  type DesignSystemCatalogItem,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import {
  createNewProject,
  closePgDb,
  createWorkspaceResource,
  flushPendingProjectStoreWrites,
  listWorkspaceResources,
  parseComponentResource,
  saveProject,
  updateWorkspaceResource,
  upsertWorkspaceBrandKit,
} from '@hidesign/db';
import { createCustomDesignSystem } from '@hidesign/agent-core';
import {
  buildFigmaPasteableSvgFromTarget,
  buildManualEditBridge,
  type ManualEditTarget,
} from '@hidesign/open-design-kit/edit-mode';
import { GET as assetsGet } from '../apps/web/app/api/assets/route';
import { POST as assetsImportPost } from '../apps/web/app/api/assets/import/route';
import { PATCH as patchResourceRoute } from '../apps/web/app/api/resources/[id]/route';
import {
  isDefaultResourceTextTemplate,
  ResourceLibraryView,
  shouldReplaceResourceDraftWithDefaultTemplate,
} from '../apps/web/src/components/od/ResourceLibraryView';
import { syncLiveExcalidrawStencilLibrary } from '../apps/web/src/components/od/SketchCanvasHost';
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

  // Verify dropping onto a child <path> inside an inline <svg> climbs to <svg> with preserved targetBox geometry
  const fakeSvg: Record<string, unknown> = {
    nodeType: 1,
    tagName: 'svg',
    attributes: new Map([
      ['data-od-id', 'od-nav-svg'],
      ['class', 'h-6 w-6 shrink-0'],
      ['style', 'color:#181715'],
    ]),
    children: [],
    getAttribute(k: string) {
      return (this.attributes as Map<string, string>).get(k) ?? null;
    },
    setAttribute(k: string, v: string) {
      (this.attributes as Map<string, string>).set(k, v);
    },
    hasAttribute(k: string) {
      return (this.attributes as Map<string, string>).has(k);
    },
    removeAttribute(k: string) {
      (this.attributes as Map<string, string>).delete(k);
    },
    getBoundingClientRect() {
      return { left: 10, top: 10, width: 28, height: 28, right: 38, bottom: 38 };
    },
    closest(sel: string) {
      return sel === 'svg' ? fakeSvg : null;
    },
    matches(sel: string) {
      return sel.includes('svg');
    },
    parentElement: fakeBody,
  };
  const fakePath: Record<string, unknown> = {
    nodeType: 1,
    tagName: 'path',
    attributes: new Map(),
    children: [],
    getAttribute(k: string) {
      return (this.attributes as Map<string, string>).get(k) ?? null;
    },
    setAttribute(k: string, v: string) {
      (this.attributes as Map<string, string>).set(k, v);
    },
    hasAttribute(k: string) {
      return (this.attributes as Map<string, string>).has(k);
    },
    removeAttribute(k: string) {
      (this.attributes as Map<string, string>).delete(k);
    },
    getBoundingClientRect() {
      return { left: 12, top: 12, width: 20, height: 20, right: 32, bottom: 32 };
    },
    closest(sel: string) {
      return sel === 'svg' ? fakeSvg : null;
    },
    matches() {
      return false;
    },
    parentElement: fakeSvg,
  };
  (fakeSvg.children as unknown[]).push(fakePath);
  sandboxDocument.elementFromPoint = () => fakePath as typeof fakeImg;
  sandboxDocument.elementsFromPoint = () => [fakePath as typeof fakeImg, fakeSvg as typeof fakeImg, fakeBody];
  postedMessages.length = 0;

  for (const fn of dropHandlers) {
    fn({
      target: fakePath,
      clientX: 18,
      clientY: 18,
      preventDefault() {},
      stopPropagation() {},
      dataTransfer: {
        types: ['application/x-hidesign-resource'],
        getData(mime: string) {
          return mime === 'application/x-hidesign-resource'
            ? JSON.stringify({
                id: 'res-icon-cart',
                kind: 'icon',
                uri: 'res://icon/shop/cart',
                name: 'Cart Icon',
              })
            : '';
        },
      },
    });
  }
  const svgDropMsg = postedMessages.find(
    (m) => Boolean(m && typeof m === 'object' && (m as { type?: string }).type === 'od-edit-drop-resource')
  ) as {
    id: string;
    tagName: string;
    targetBox?: { width?: number; height?: number; className?: string; style?: string };
    resource: { uri: string };
  } | undefined;
  assert.ok(svgDropMsg, 'Dropping onto <path> inside <svg> must emit od-edit-drop-resource for owning <svg>');
  assert.equal(svgDropMsg.id, 'od-nav-svg');
  assert.equal(svgDropMsg.tagName, 'svg');
  assert.equal(svgDropMsg.targetBox?.width, 28);
  assert.equal(svgDropMsg.targetBox?.height, 28);
  assert.equal(svgDropMsg.targetBox?.className, 'h-6 w-6 shrink-0');

  // Verify Sync-to-Latest component DOM upgrade (reversed attr order + resourceLock shadow + user-edited [data-slot] preservation)
  const compResV2: WorkspaceResourceRecord = {
    id: 'res-comp-header',
    workspaceId: 'ws-demo',
    kind: 'component',
    name: 'Hero Header',
    slug: 'hero-header',
    uri: 'res://component/hero-header',
    mimeType: 'text/html',
    byteSize: 220,
    sha256: '2'.repeat(64),
    officialLocked: false,
    deprecated: false,
    licenseType: 'enterprise-licensed',
    version: 2,
    metaJson: {
      kind: 'component',
      slots: ['headline', 'cta'],
      consumedTokens: ['--surface', '--accent'],
      hasScript: true,
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const screenWithEditedSlotsAndReversedAttrs = `<main><header data-hd-component-sha="${'1'.repeat(
    64
  )}" data-hd-component="res://component/hero-header" class="v1-shell"><h2 data-od-id="od-1" data-slot="headline">手打桂花乌龙专场</h2><button data-slot="cta" class="old-btn">立即点单</button></header></main>`;
  const notices = detectOutdatedProjectResources(
    {
      id: 'proj-comp-sync',
      files: { 'index.html': screenWithEditedSlotsAndReversedAttrs },
      resourceLock: { 'res://component/hero-header': '1'.repeat(64) },
    },
    [compResV2]
  );
  assert.equal(notices.length, 1);
  assert.equal(
    notices[0]?.isExpandedComponent,
    true,
    'detectOutdatedProjectResources must flag isExpandedComponent=true even when resourceLock also tracks component URI and attributes are reversed'
  );

  const expandedV2 = expandComponentResourceForCanvas(
    compResV2,
    `<header class="v2-upgraded-shell"><div class="badge">NEW</div><h2 data-slot="headline">默认标题 V2</h2><button data-slot="cta" class="v2-cta-pill">默认按钮</button><script>window.__heroV2=1;</script></header>`
  );
  const upgradedScreen = upgradeExpandedComponentsInHtml(
    screenWithEditedSlotsAndReversedAttrs,
    new Map([
      [
        compResV2.uri,
        {
          sha256: compResV2.sha256,
          html: expandedV2,
        },
      ],
    ])
  );
  assert.match(upgradedScreen, /class="v2-upgraded-shell"/);
  assert.match(upgradedScreen, /window\.__heroV2=1;/);
  assert.match(upgradedScreen, new RegExp(`data-hd-component-sha="${'2'.repeat(64)}"`));
  assert.match(upgradedScreen, /<h2 data-slot="headline">手打桂花乌龙专场<\/h2>/);
  assert.match(upgradedScreen, /<button data-slot="cta" class="v2-cta-pill">立即点单<\/button>/);

  // Verify SketchCanvasHost syncLiveExcalidrawStencilLibrary Fiber bridge populates Excalidraw native libraryItems
  const libraryCalls: Array<{ blobText: string; merge?: boolean; defaultStatus?: string }> = [];
  const fakeExcalidrawStateNode = {
    library: {
      async updateLibrary(opts: {
        libraryItems: Blob;
        merge?: boolean;
        defaultStatus?: string;
      }) {
        libraryCalls.push({
          blobText: await opts.libraryItems.text(),
          merge: opts.merge,
          defaultStatus: opts.defaultStatus,
        });
      },
    },
  };
  const fakeContainer: Record<string, unknown> = {
    __reactFiber$test123: {
      stateNode: null,
      return: { stateNode: fakeExcalidrawStateNode },
    },
  };
  const fakeHostRoot = {
    querySelector(sel: string) {
      return sel === '.excalidraw-container' ? fakeContainer : null;
    },
  } as unknown as HTMLElement;
  const stencilResource: WorkspaceResourceRecord = {
    id: 'res-stencil-checkout',
    workspaceId: 'ws-demo',
    kind: 'stencil',
    name: '小程序结算卡片',
    slug: 'checkout-stencil',
    uri: 'res://stencil/checkout-stencil',
    mimeType: 'application/json',
    byteSize: 180,
    sha256: 'c'.repeat(64),
    inlinePreviewText: JSON.stringify({
      type: 'excalidrawlib',
      version: 2,
      libraryItems: [
        {
          id: 'item-1',
          status: 'published',
          name: '底部结算条',
          elements: [{ id: 'rect-1', type: 'rectangle', x: 0, y: 0, width: 375, height: 64 }],
        },
      ],
    }),
    officialLocked: false,
    deprecated: false,
    licenseType: 'enterprise-licensed',
    version: 1,
    metaJson: {
      kind: 'stencil',
      itemCount: 1,
      itemNames: ['底部结算条'],
      deviceTarget: 'mobile',
      itemsSummary: [{ id: 'item-1', name: '底部结算条', width: 375, height: 64, elementCount: 1 }],
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const syncedFirst = await syncLiveExcalidrawStencilLibrary(fakeHostRoot, [stencilResource]);
  assert.equal(syncedFirst, true);
  assert.equal(libraryCalls.length, 1);
  assert.equal(libraryCalls[0]?.merge, true);
  assert.equal(libraryCalls[0]?.defaultStatus, 'published');
  const parsedLibPayload = JSON.parse(libraryCalls[0]!.blobText);
  assert.equal(parsedLibPayload.libraryItems[0].id, 'hd-stencil-res-stencil-checkout-0');
  assert.equal(parsedLibPayload.libraryItems[0].name, '底部结算条');
  // Second sync with identical id:sha256 signature skips duplicate updateLibrary churn
  await syncLiveExcalidrawStencilLibrary(fakeHostRoot, [stencilResource]);
  assert.equal(libraryCalls.length, 1);

  // Verify Glossary forbidden term without replacement renders zero "undefined", Motion renders <canvas>, and Component compiles res://
  const glossaryNoReplacement: WorkspaceResourceRecord = {
    id: 'res-glossary-clean',
    workspaceId: 'ws-demo',
    kind: 'glossary',
    name: 'Clean Copy Glossary',
    slug: 'clean-copy',
    uri: 'res://glossary/clean-copy',
    mimeType: 'text/markdown',
    byteSize: 48,
    sha256: 'd'.repeat(64),
    officialLocked: false,
    deprecated: false,
    licenseType: 'open-commercial',
    version: 1,
    metaJson: {
      kind: 'glossary',
      preferredTerms: [{ term: 'Workspace' }],
      forbiddenTerms: [{ forbidden: 'SynergySlop' }],
      toneGuidelines: [],
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const motionSpecimen: WorkspaceResourceRecord = {
    id: 'res-motion-ring',
    workspaceId: 'ws-demo',
    kind: 'motion',
    name: 'Pulse Ring Motion',
    slug: 'pulse-ring',
    uri: 'res://motion/pulse-ring',
    mimeType: 'application/json',
    byteSize: 96,
    sha256: 'e'.repeat(64),
    inlinePreviewText: '{"v":"5.7.0","fr":30,"ip":0,"op":60,"w":160,"h":88,"layers":[{"ty":4}]}',
    officialLocked: false,
    deprecated: false,
    licenseType: 'open-commercial',
    version: 1,
    metaJson: {
      kind: 'motion',
      motionFormat: 'lottie',
      durationSec: 2,
      fps: 30,
      width: 160,
      height: 88,
      seamlessLoop: true,
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const compWithResLogo: WorkspaceResourceRecord = {
    ...compResV2,
    inlinePreviewText: '<div><img src="res://vector/brand-logo" alt="Logo" /></div>',
  };
  const specimenCheckHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(ResourceLibraryView, {
        resources: [glossaryNoReplacement, motionSpecimen, compWithResLogo],
        brandKits: [],
        designSystems: [{ slug: 'claude', name: 'Claude', category: 'Editorial', description: '', tags: [] }],
        tokensBySlug: { claude: ':root { --bg: #faf9f6; --fg: #181715; }' },
        brandFontCss: '@font-face { font-family: "BrandCustom"; src: url("data:font/woff2;base64,AA==") format("woff2"); }',
        resourceInlineMap: {
          'res://vector/brand-logo': {
            uri: 'res://vector/brand-logo',
            mimeType: 'image/svg+xml',
            sha256: 'f'.repeat(64),
            dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
          },
        },
        onCreateResource: async () => glossaryNoReplacement,
        onUpdateResource: async () => glossaryNoReplacement,
        onDeleteResource: async () => {},
        onUpsertBrandKit: async () => ({} as WorkspaceBrandKitRecord),
        onDeleteBrandKit: async () => {},
      })
    )
  );
  const visibleMarkupWithoutSrcDoc = specimenCheckHtml.replace(/\ssrcDoc="[^"]*"/gi, '');
  assert.equal(
    visibleMarkupWithoutSrcDoc.includes('undefined'),
    false,
    'Glossary card without replacement must never render "undefined" in visible DOM'
  );
  assert.match(specimenCheckHtml, /<span class="line-through">SynergySlop<\/span>/);
  assert.match(specimenCheckHtml, /<canvas[^>]+width="160"/, 'Motion specimen card must render interactive <canvas>');
  assert.match(specimenCheckHtml, /BrandCustom/, 'Component specimen iframe must receive workspace brandFontCss');
  assert.match(specimenCheckHtml, /data-hd-res/, 'Component specimen iframe must compile res:// URIs');
  assertZeroUnmarkedCjkInEnglishHtml('ResourceLibraryView regression cards EN', specimenCheckHtml);
});

test('ResourceUpsertModal preserves uploaded text files & custom code across kind switches, PATCH /api/resources/[id] preserves projectRefCount, and /resources cross-nav + Restore buttons render cleanly in ZH/EN', async () => {
  await ensureEnglishExactCatalogLoaded();

  // 1. Draft overwrite protection on kind dropdown switch
  assert.equal(
    shouldReplaceResourceDraftWithDefaultTemplate({
      editing: false,
      dataUrl: '',
      fileNameLabel: '',
      textContent: '',
    }),
    true,
    'Fresh empty draft should populate default template on kind change'
  );
  assert.equal(
    shouldReplaceResourceDraftWithDefaultTemplate({
      editing: false,
      dataUrl: '',
      fileNameLabel: 'brand-icons.svg (4.2 KB)',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="custom"/></svg>',
    }),
    false,
    'Uploaded text-backed file (fileNameLabel set, dataUrl empty) MUST NOT be overwritten when switching kind (e.g. vector -> icon-pack)'
  );
  assert.equal(
    shouldReplaceResourceDraftWithDefaultTemplate({
      editing: false,
      dataUrl: '',
      fileNameLabel: '',
      textContent: '<section class="user-authored">Custom Markup</section>',
    }),
    false,
    'User-authored custom code MUST NOT be overwritten by default demo templates on kind switch'
  );
  assert.equal(isDefaultResourceTextTemplate('   '), true);
  assert.equal(isDefaultResourceTextTemplate('<div id="my-custom">Hi</div>'), false);

  // 2. PATCH /api/resources/[id] live projectRefCount enrichment + soft-deprecated Restore button visibility
  await withIsolatedTouchpointEnv(async () => {
    const logo = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'vector',
      name: 'Referenced Brand Seal',
      slugHint: 'ref-brand-seal',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>',
    });

    const proj = await createNewProject('Consumer App', 'Uses brand seal', {
      workspaceId: 'ws-demo',
      designSystemSlug: 'claude',
    });
    await saveProject({
      ...proj,
      activeStage: 'prototype',
      files: {
        'index.html': `<!doctype html><html><body><img src="${logo.uri}" alt="seal"></body></html>`,
      },
    });

    const patchReq = new Request(`http://127.0.0.1:3000/api/resources/${logo.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deprecated: true }),
    });
    const patchResp = await patchResourceRoute(patchReq, {
      params: Promise.resolve({ id: logo.id }),
    });
    assert.equal(patchResp.status, 200);
    const patchJson = (await patchResp.json()) as { resource: WorkspaceResourceRecord };
    assert.equal(patchJson.resource.deprecated, true);
    assert.equal(
      patchJson.resource.projectRefCount,
      1,
      'PATCH /api/resources/[id] must return live projectRefCount so Restore button and usage badge remain intact'
    );

    const unreferencedDeprecated: WorkspaceResourceRecord = {
      ...patchJson.resource,
      id: 'res-unref-dep',
      slug: 'unref-dep-seal',
      uri: 'res://vector/unref-dep-seal',
      projectRefCount: 0,
      deprecated: true,
    };

    for (const loc of ['zh', 'en'] as const) {
      const writerHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: loc },
          React.createElement(ResourceLibraryView, {
            resources: [patchJson.resource, unreferencedDeprecated],
            brandKits: [],
            designSystems: [],
            tokensBySlug: {},
            canWriteResources: true,
            onOpenDesignSystems: () => {},
            onOpenExtractUrl: () => {},
            onOpenImport: () => {},
            onCreateResource: async () => logo,
            onUpdateResource: async () => logo,
            onDeleteResource: async () => {},
            onUpsertBrandKit: async () => ({} as WorkspaceBrandKitRecord),
            onDeleteBrandKit: async () => {},
          })
        )
      );
      assert.match(writerHtml, /data-hidesign-jump-design-systems="true"/);
      assert.match(writerHtml, /data-hidesign-resources-extract-url="true"/);
      assert.match(writerHtml, /data-hidesign-resources-import="true"/);

      const viewerHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: loc },
          React.createElement(ResourceLibraryView, {
            resources: [],
            brandKits: [],
            designSystems: [],
            tokensBySlug: {},
            canWriteResources: false,
            onOpenDesignSystems: () => {},
            onOpenExtractUrl: () => {},
            onOpenImport: () => {},
            onCreateResource: async () => logo,
            onUpdateResource: async () => logo,
            onDeleteResource: async () => {},
            onUpsertBrandKit: async () => ({} as WorkspaceBrandKitRecord),
            onDeleteBrandKit: async () => {},
          })
        )
      );
      assert.match(
        viewerHtml,
        /data-hidesign-jump-design-systems="true"/,
        'Read-only Viewer must still see Design Systems cross-navigation button on /resources'
      );
      assert.doesNotMatch(
        viewerHtml,
        /data-hidesign-resources-extract-url="true"/,
        'Read-only Viewer must not see Extract URL write action on /resources'
      );
      assert.doesNotMatch(
        viewerHtml,
        /data-hidesign-resources-import="true"/,
        'Read-only Viewer must not see Import write action on /resources'
      );

      if (loc === 'en') {
        assertZeroUnmarkedCjkInEnglishHtml('ResourceLibraryView cross-nav writer EN', writerHtml);
        assertZeroUnmarkedCjkInEnglishHtml('ResourceLibraryView cross-nav viewer EN', viewerHtml);
      }
    }
  });
});

test('Stage 3 canvas round-trip regressions: Figma SVG copy resolves raster res://image/* & dark paired logos, reverse precipitation dehydrates blob:/dual-Base64 DOM, data-hd-slot survives v1->v2 sync, Brand Kit mount resets tweaks, and ProjectResourceDrawer handles Escape', async () => {
  // 1. Figma SVG copy on blob-hydrated raster `res://image/*` resolves self-contained `data:image/...`
  const rasterTarget: ManualEditTarget = {
    id: 'od-1',
    kind: 'image',
    label: 'Hero Banner',
    tagName: 'img',
    className: '',
    text: '',
    rect: { x: 0, y: 0, width: 120, height: 80 },
    fields: { src: 'res://image/hero-small', alt: 'Hero Banner' },
    attributes: {},
    styles: {},
    outerHtml:
      '<img id="hero-small" src="blob:null/df5bab9a-3e61-4147-958e-1f96a94a1bcf" data-hd-res="res://image/hero-small" alt="Hero Banner" width="120" height="80">',
  };
  const rasterSvg = buildFigmaPasteableSvgFromTarget(
    rasterTarget,
    undefined,
    undefined,
    { 'res://image/hero-small': 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
  );
  assert.doesNotMatch(rasterSvg, /href="res:\/\//, 'Figma SVG must never emit unresolvable res:// href');
  assert.doesNotMatch(rasterSvg, /href="blob:/, 'Figma SVG must never emit iframe-local blob: href');
  assert.match(rasterSvg, /href="data:image\/png;base64,iVBORw0KGgo/, 'Figma SVG must embed raster data:image/png URI');

  // 2. Figma SVG copy on dual-polarity paired `res://vector/*` in dark prototype polarity preserves active dark SVG paths
  const lightLogoSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 36"><rect width="120" height="36" rx="6" fill="#181715"/><circle cx="18" cy="18" r="8" fill="#111111"/></svg>';
  const darkLogoSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 36"><rect width="120" height="36" rx="6" fill="#F5F4EF"/><circle cx="18" cy="18" r="8" fill="#38BDF8"/></svg>';
  const darkB64 = `data:image/svg+xml;base64,${Buffer.from(darkLogoSvg, 'utf8').toString('base64')}`;
  const lightB64 = `data:image/svg+xml;base64,${Buffer.from(lightLogoSvg, 'utf8').toString('base64')}`;

  const darkLogoTarget: ManualEditTarget = {
    id: 'od-2',
    kind: 'image',
    label: 'Dual Brand',
    tagName: 'img',
    className: '',
    text: '',
    rect: { x: 0, y: 0, width: 120, height: 36 },
    fields: { src: 'res://vector/dual-brand', alt: 'Dual Brand' },
    attributes: {},
    styles: {},
    outerHtml: `<img id="brand-logo" src="${darkB64}" data-hd-res="res://vector/dual-brand" data-hd-light-src="${lightB64}" data-hd-dark-src="${darkB64}" alt="Dual Brand" width="120" height="36">`,
  };
  const copiedDarkLogoSvg = buildFigmaPasteableSvgFromTarget(
    darkLogoTarget,
    undefined,
    undefined,
    { 'res://vector/dual-brand': lightLogoSvg }
  );
  assert.match(copiedDarkLogoSvg, /#38BDF8/i, 'Dark-polarity paired logo copy must emit active dark variant paths');
  assert.doesNotMatch(copiedDarkLogoSvg, /#111111/i, 'Dark-polarity paired logo copy must not revert to light variant');

  // 3. Stage 3 reverse precipitation (`入库`) dehydrates `blob:null/...` & dual-Base64 attrs back to clean `src="res://..."`
  const hydratedLiveCardDom = `<div id="precip-card" data-od-id="od-card-9" data-od-edit-selected data-od-edit-touch-draggable="true" style="padding:16px">
    <img id="card-logo" src="${darkB64}" data-hd-res="res://vector/dual-brand" data-hd-light-src="${lightB64}" data-hd-dark-src="${darkB64}" alt="Card Logo">
    <img id="card-large" src="blob:null/154ab161-ea17-4a55-94b4-88e09eeb9901" data-hd-res="res://image/hero-large" alt="Card Large">
    <video poster="data:image/png;base64,AAAA" data-hd-res-poster="res://image/video-cover" src="blob:null/999" data-hd-res="res://video-loop/intro"></video>
    <h4 data-hd-slot="headline">Seasonal Oolong</h4>
  </div>`;
  const dehydrated = dehydrateSandboxRuntimeDomHtml(hydratedLiveCardDom);
  const parsedComp = parseComponentResource(hydratedLiveCardDom);
  for (const cleaned of [dehydrated, parsedComp.sanitizedHtml]) {
    assert.equal(cleaned.includes('blob:'), false, 'Saved component HTML must never retain dead blob: URLs');
    assert.equal(cleaned.includes('data-hd-light-src'), false, 'Saved component HTML must strip pre-inlined dual Base64');
    assert.equal(cleaned.includes('data-hd-dark-src'), false);
    assert.equal(cleaned.includes('data-od-id'), false);
    assert.equal(cleaned.includes('data-od-edit-touch-draggable'), false);
    assert.match(cleaned, /src="res:\/\/vector\/dual-brand"/);
    assert.match(cleaned, /src="res:\/\/image\/hero-large"/);
    assert.match(cleaned, /poster="res:\/\/image\/video-cover"/);
    assert.match(cleaned, /src="res:\/\/video-loop\/intro"/);
  }
  assert.ok(parsedComp.meta.slots.includes('headline'), 'parseComponentResource must recognize data-hd-slot');

  // 4. `upgradeExpandedComponentsInHtml` preserves BOTH `data-hd-slot` and `data-slot` across v1 -> v2 sync
  const v1OnCanvas =
    '<div data-hd-component="res://component/slot-card" data-hd-component-sha="1111"><article class="v1"><h3 data-hd-slot="title">Custom HD Title</h3><p data-slot="desc">Custom Std Desc</p></article></div>';
  const v2Expanded = expandComponentResourceForCanvas(
    { uri: 'res://component/slot-card', sha256: '2222', name: 'Slot Card' },
    '<article class="v2-upgraded"><h3 data-hd-slot="title">Template V2 Title</h3><p data-slot="desc">Template V2 Desc</p><span>V2 Badge</span></article>'
  );
  const upgraded = upgradeExpandedComponentsInHtml(
    v1OnCanvas,
    new Map([['res://component/slot-card', { sha256: '2222', html: v2Expanded }]])
  );
  assert.match(upgraded, /v2-upgraded/);
  assert.match(upgraded, /Custom HD Title/, 'data-hd-slot edited text must survive v1 -> v2 upgrade');
  assert.match(upgraded, /Custom Std Desc/, 'data-slot edited text must survive v1 -> v2 upgrade');

  // 5. Verify Brand Kit mount resets stale tweaks + fetches bundle + updates stageSync, ProjectResourceDrawer handles Escape, and handleDeleteFeed surfaces errors
  const [appSrc, drawerSrc, libViewSrc] = await Promise.all([
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/ProjectResourceDrawer.tsx'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/ResourceLibraryView.tsx'), 'utf8'),
  ]);
  const kitHandlerStart = appSrc.indexOf('const handleChangeProjectBrandKit = useCallback(');
  assert.ok(kitHandlerStart > 0);
  const kitHandlerBlock = appSrc.slice(kitHandlerStart, kitHandlerStart + 2400);
  assert.match(
    kitHandlerBlock,
    /fetchDesignSystemBundle\(nextDsSlug,\s*\{\s*forceActive:\s*true\s*\}\)/
  );
  assert.match(
    kitHandlerBlock,
    /applyDesignTweaksPatch\([\s\S]+?replaceOptionalIfOmitted:\s*true/
  );
  assert.match(
    kitHandlerBlock,
    /prepareStageSyncBeforeDesignSystemMutation\(latest,\s*nextDsSlug\)/
  );
  assert.match(drawerSrc, /if\s*\(!open\s*\|\|\s*uploadOpen\)\s*return;[\s\S]{0,200}e\.key\s*===\s*'Escape'/);
  assert.match(libViewSrc, /handleDeleteFeed[\s\S]{0,400}setError\(json\.error\s*\|\|\s*'移除品牌套装发布源失败'\)/);
});
