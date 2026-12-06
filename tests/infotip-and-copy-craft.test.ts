import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  computeInfoTipPosition,
  isTriggerClippedByAncestors,
} from '../apps/web/src/lib/infoTipLayout';
import { loadAssetCatalog } from '../packages/agent-core/src/assetsLoader';

test('computeInfoTipPosition places bottom-centered by default and aligns arrow to trigger center', () => {
  const pos = computeInfoTipPosition({
    trigger: { left: 400, top: 120, width: 18, height: 18 },
    popover: { width: 220, height: 56 },
    viewport: { width: 1280, height: 800 },
  });

  assert.equal(pos.side, 'bottom');
  assert.equal(pos.top, 120 + 18 + 7);
  assert.equal(pos.left, Math.round(409 - 110));
  assert.equal(pos.arrowLeft, 110);
  assert.equal(pos.maxWidth, 264);
});

test('computeInfoTipPosition flips vertically when preferred side overflows viewport', () => {
  // Near bottom edge: preferred bottom flips to top
  const nearBottom = computeInfoTipPosition({
    trigger: { left: 300, top: 750, width: 16, height: 16 },
    popover: { width: 200, height: 64 },
    viewport: { width: 1280, height: 800 },
    preferredSide: 'bottom',
  });
  assert.equal(nearBottom.side, 'top');
  assert.equal(nearBottom.top, 750 - 64 - 7);

  // Near top edge: preferred top flips to bottom
  const nearTop = computeInfoTipPosition({
    trigger: { left: 300, top: 20, width: 16, height: 16 },
    popover: { width: 200, height: 64 },
    viewport: { width: 1280, height: 800 },
    preferredSide: 'top',
  });
  assert.equal(nearTop.side, 'bottom');
  assert.equal(nearTop.top, 20 + 16 + 7);
});

test('computeInfoTipPosition clamps horizontally near viewport edges and inside 320px mobile viewports', () => {
  // Near left edge
  const leftEdge = computeInfoTipPosition({
    trigger: { left: 8, top: 200, width: 16, height: 16 },
    popover: { width: 240, height: 50 },
    viewport: { width: 1280, height: 800 },
  });
  assert.equal(leftEdge.left, 12);
  assert.ok(leftEdge.arrowLeft >= 12 && leftEdge.arrowLeft <= 228);

  // Near right edge (e.g., CritiqueDrawer / ManualEditPanel)
  const rightEdge = computeInfoTipPosition({
    trigger: { left: 1252, top: 100, width: 16, height: 16 },
    popover: { width: 240, height: 50 },
    viewport: { width: 1280, height: 800 },
    preferredAlign: 'end',
  });
  assert.equal(rightEdge.left, 1280 - 240 - 12);
  assert.ok(rightEdge.left + 240 <= 1280 - 12);
  assert.ok(rightEdge.arrowLeft >= 12 && rightEdge.arrowLeft <= 228);

  // Narrow 320px mobile viewport with oversized requested maxWidth
  const mobile = computeInfoTipPosition({
    trigger: { left: 290, top: 60, width: 16, height: 16 },
    popover: { width: 320, height: 60 },
    viewport: { width: 320, height: 568 },
    maxWidth: 340,
  });
  assert.equal(mobile.maxWidth, 296); // 320 - 2*12
  assert.equal(mobile.left, 12);
  assert.ok(mobile.left + mobile.maxWidth <= 320 - 12);
});

test('computeInfoTipPosition handles NaN, zero, and ultra-short viewports without NaN or clipping', () => {
  const degenerate = computeInfoTipPosition({
    trigger: { left: Number.NaN, top: Number.POSITIVE_INFINITY, width: -10, height: 0 },
    popover: { width: Number.NaN, height: -5 },
    viewport: { width: 0, height: Number.NaN },
    margin: Number.NaN,
    gap: -99,
  });

  assert.ok(Number.isFinite(degenerate.left));
  assert.ok(Number.isFinite(degenerate.top));
  assert.ok(Number.isFinite(degenerate.maxWidth));
  assert.ok(Number.isFinite(degenerate.arrowLeft));
  assert.ok(degenerate.left >= 12);
  assert.ok(degenerate.top >= 12);

  // Ultra-short viewport where neither side fits full popover height -> clamps inside [margin, vh - ph - margin]
  const shortVp = computeInfoTipPosition({
    trigger: { left: 120, top: 80, width: 16, height: 16 },
    popover: { width: 200, height: 120 },
    viewport: { width: 375, height: 180 },
  });
  assert.ok(shortVp.top >= 12);
  assert.ok(shortVp.top + 120 <= 180 - 12);
});

test('isTriggerClippedByAncestors detects triggers scrolled behind sticky headers or modal scroll bounds', () => {
  const scrollPane = { left: 410, top: 82, width: 1030, height: 760 };

  // Fully visible inside scroll pane
  assert.equal(
    isTriggerClippedByAncestors({ left: 520, top: 240, width: 18, height: 18 }, [scrollPane]),
    false
  );

  // Scrolled behind top 82px chrome (still > 0 in viewport, so viewport check alone would miss it!)
  assert.equal(
    isTriggerClippedByAncestors({ left: 520, top: 34, width: 18, height: 18 }, [scrollPane]),
    true
  );

  // Scrolled below bottom docked bar
  assert.equal(
    isTriggerClippedByAncestors({ left: 520, top: 850, width: 18, height: 18 }, [scrollPane]),
    true
  );

  // Degenerate zero-size / NaN container boxes are safely ignored
  assert.equal(
    isTriggerClippedByAncestors({ left: 520, top: 240, width: 18, height: 18 }, [
      { left: 0, top: 0, width: 0, height: 0 },
      { left: Number.NaN, top: 0, width: 100, height: 100 },
      scrollPane,
    ]),
    false
  );
});

test('InfoTip component invariants and de-AI redundant-copy cleanup across workspace surfaces', async () => {
  const root = process.cwd();
  const read = (rel: string) => fs.readFile(path.join(root, rel), 'utf8');

  const [
    infoTipSrc,
    homeSrc,
    thumbSrc,
    workspaceSrc,
    chatSrc,
    manualSrc,
    modalsSrc,
    dsModalsSrc,
    versionModalSrc,
    versionStageSrc,
    shareSrc,
    cmdSrc,
    genuiSrc,
    appSrc,
  ] = await Promise.all([
    read('apps/web/src/components/od/InfoTip.tsx'),
    read('apps/web/src/components/od/EntryHomeView.tsx'),
    read('apps/web/src/components/od/ProjectThumbnailCover.tsx'),
    read('apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    read('apps/web/src/components/od/ProjectChatPane.tsx'),
    read('apps/web/src/components/od/ManualEditPanel.tsx'),
    read('apps/web/src/components/StudioModals.tsx'),
    read('apps/web/src/components/od/DesignSystemModals.tsx'),
    read('apps/web/src/components/od/VersionTreeModal.tsx'),
    read('apps/web/src/components/od/VersionVisualStage.tsx'),
    read('apps/web/app/share/[slug]/page.tsx'),
    read('apps/web/src/components/od/CommandPaletteModal.tsx'),
    read('packages/open-design-kit/src/genui/GenUISurfaceCard.tsx'),
    read('apps/web/src/components/od/OpenDesignApp.tsx'),
  ]);

  // 1. InfoTip portal, accessibility, capture-phase Escape priority, scroll clipping, touch guard & single-active contracts
  assert.match(infoTipSrc, /createPortal\(/);
  assert.match(infoTipSrc, /role="tooltip"/);
  assert.match(infoTipSrc, /type="button"/);
  assert.match(infoTipSrc, /hidesign-infotip-open/);
  assert.match(infoTipSrc, /data-hidesign-infotip-trigger="true"/);
  assert.match(infoTipSrc, /data-hidesign-infotip-popover="true"/);
  assert.match(infoTipSrc, /__hidesign_infotip_escape_slot__/);
  assert.match(infoTipSrc, /stopImmediatePropagation/);
  assert.match(infoTipSrc, /isTriggerClippedByAncestors/);
  assert.match(infoTipSrc, /pointerType === 'touch'/);

  // 2. Redundant AI-brochure / self-explanatory subtitles & jargon removed cleanly
  assert.equal(homeSrc.includes('从简报、线框草图到可交互网页'), false);
  assert.equal(homeSrc.includes('每个项目完整保留想法文档'), false);
  assert.equal(homeSrc.includes('附带真实组件预览页、DESIGN.md 与 CSS 变量'), false);
  assert.match(homeSrc, /ds\.isCustom && ds\.description/);
  assert.equal(thumbSrc.includes('尚未创建页面'), false);
  assert.equal(workspaceSrc.includes('选定 1 个主定位方向，作为草图与原型的信息重心'), false);
  assert.equal(workspaceSrc.includes('独立于平台字体'), false);
  assert.equal(workspaceSrc.includes('完成后将自动呈现'), false);
  assert.equal(workspaceSrc.includes('草图已就绪'), false);
  assert.equal(workspaceSrc.includes('建议先同步上方想法更新'), false);
  assert.equal(workspaceSrc.includes('可在左侧补充想法，或直接生成定位方向与首版范围'), false);
  assert.equal(manualSrc.includes('点选画布内任意元素'), false);
  assert.equal(chatSrc.includes('改简报/方向/范围/规范'), false);
  assert.equal(modalsSrc.includes('公开评审链接、ZIP 工程包'), false);
  assert.equal(modalsSrc.includes('无壳纯净视图'), false);
  assert.equal(dsModalsSrc.includes('可视化组件预览'), false);
  assert.equal(versionModalSrc.includes('直观视觉对比、分支探索与无损回溯'), false);
  assert.equal(versionModalSrc.includes('支持并排实时画面对比、卷帘滑块透视'), false);
  assert.equal(versionModalSrc.includes('正在独立预览此快照'), false);
  assert.equal(versionModalSrc.includes('↑/↓ 切换 · ESC 关闭'), false);
  assert.equal(versionStageSrc.includes('可交互历史预览'), false);
  assert.equal(versionStageSrc.includes('源码精确 Diff (LCS)'), false);
  assert.equal(versionStageSrc.includes('点击标签或按空格切换'), false);
  assert.equal(shareSrc.includes('公开可交互原型评审'), false);
  assert.equal(cmdSrc.includes('视图（仅查看/修改方案）'), false);
  assert.equal(genuiSrc.includes('自动同步至草图与原型'), false);
  assert.equal(appSrc.includes('已插入 DOM 锚点评论图钉'), false);
  assert.equal(appSrc.includes('空白页面画布已就绪'), false);
  assert.equal(appSrc.includes('保存至保险箱'), false);

  // 3. InfoTip (`ⓘ`) is wired into every primary explanatory surface
  for (const [name, src] of [
    ['EntryHomeView', homeSrc],
    ['ProjectRightWorkspace', workspaceSrc],
    ['ProjectChatPane', chatSrc],
    ['ManualEditPanel', manualSrc],
    ['StudioModals', modalsSrc],
    ['DesignSystemModals', dsModalsSrc],
    ['VersionTreeModal', versionModalSrc],
    ['VersionVisualStage', versionStageSrc],
    ['PublicSharePage', shareSrc],
  ]) {
    assert.match(src, /<InfoTip\b/, `${name} should use InfoTip for tucked explanations`);
  }
});

test('loadAssetCatalog strips boilerplate Bundled OpenDesign package descriptions while keeping real descriptions', async () => {
  const cat = await loadAssetCatalog('ws-nonexistent-test');
  assert.ok(cat.designSystems.length >= 30);
  for (const ds of cat.designSystems) {
    assert.equal(
      /^Bundled\s+OpenDesign\s+package\b/i.test(ds.description || ''),
      false,
      `Design system "${ds.slug}" leaked boilerplate description`
    );
  }
  const kumo = cat.designSystems.find((d) => d.slug === 'cloudflare-kumo');
  assert.ok(kumo && kumo.description.length > 20, 'Curated non-boilerplate description should be preserved');
});
