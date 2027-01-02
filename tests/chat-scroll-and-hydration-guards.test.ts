import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  evaluateStageWorkflow,
  normalizeProjectScreens,
  resolveEntryScreenFilePath,
  stripProjectForListSummary,
  toProjectListSummary,
  type AssetCatalog,
  type ByokProviderConfig,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import { getProjectById, saveProject } from '../packages/db/src/repository.ts';
import {
  buildManualEditBridge,
} from '../packages/open-design-kit/src/edit-mode/bridge.ts';
import {
  injectHiDesignPreviewBridges,
  stampSourceIds,
} from '../packages/open-design-kit/src/edit-mode/inject.ts';
import {
  CHAT_NEAR_BOTTOM_THRESHOLD_PX,
  CHAT_PREPAINT_SCROLL_SCRIPT,
  CHAT_TAIL_VISIBLE_TURNS,
  ProjectChatPane,
  type StreamingChatState,
} from '../apps/web/src/components/od/ProjectChatPane.tsx';
import { ProjectRightWorkspace } from '../apps/web/src/components/od/ProjectRightWorkspace.tsx';
import { SketchCanvasHost } from '../apps/web/src/components/od/SketchCanvasHost.tsx';
import { CommandPaletteModal } from '../apps/web/src/components/od/CommandPaletteModal.tsx';
import { CritiqueDrawer, ShareHandoffModal } from '../apps/web/src/components/StudioModals.tsx';
import { VersionTreeModal } from '../apps/web/src/components/od/VersionTreeModal.tsx';

const EMPTY_STREAMING: StreamingChatState = {
  active: false,
  thinking: '',
  toolSteps: [],
  text: '',
};

const UNCONFIGURED_BYOK: ByokProviderConfig = {
  provider: 'openrouter',
  apiKey: '',
  model: '',
  baseUrl: '',
};

const SAMPLE_CATALOG: AssetCatalog = {
  generatedAt: '2026-01-01T00:00:00.000Z',
  counts: { designSystems: 1, wireframeTemplates: 1 },
  designSystems: [
    {
      slug: 'linear.app',
      name: 'Linear',
      category: 'SaaS',
      tagline: 'Precision dark productivity',
      sourceKind: 'curated',
      swatch: {
        bg: '#0b0b0d',
        surface: '#141417',
        ink: '#f5f5f7',
        accent: '#5e6ad2',
      },
    },
  ],
  wireframeTemplates: [
    {
      slug: 'wireframe-sketch',
      name: 'Wireframe Sketch',
      category: 'wireframe',
      description: 'Hand-drawn low-fi wireframe',
    },
  ],
};

function buildRichMultiStageProject(id = 'proj-scroll-rich', imageUrl?: string): ProjectRecord {
  const longBrief =
    '面向跨职能产品设计团队的一体化 AI 协作设计工作台，覆盖从早期产品定位简报、多方向张力对比、功能模块取舍，到低保真多屏线框流程编排与高保真可交互多页面 HTML 原型交付。' +
    '支持实时多人光标协同、DOM 锚定评审批注、多分支版本树可视化对比与一键导出独立 React/HTML 工程包。'.repeat(10);

  const sampleSketchJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      {
        id: 'frame-home',
        type: 'rectangle',
        x: 40,
        y: 40,
        width: 480,
        height: 360,
        strokeColor: '#1e1e1e',
        backgroundColor: '#ffffff',
        isDeleted: false,
      },
      {
        id: 'frame-pricing',
        type: 'rectangle',
        x: 580,
        y: 40,
        width: 480,
        height: 360,
        strokeColor: '#1e1e1e',
        backgroundColor: '#ffffff',
        isDeleted: false,
      },
      {
        id: 'txt-home',
        type: 'text',
        x: 64,
        y: 64,
        width: 200,
        height: 28,
        text: '01 首页工作台',
        originalText: '01 首页工作台',
        strokeColor: '#1e1e1e',
        isDeleted: false,
      },
    ],
    appState: { viewBackgroundColor: '#ffffff', gridModeEnabled: true },
    files: {},
  });

  const makePageHtml = (title: string, extraBottomSection = false) =>
    stampSourceIds(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>${title}</title></head>
<body style="margin:0;font-family:sans-serif;background:#fcfbf9;color:#181715;">
  <header style="padding:24px;border-bottom:1px solid rgba(0,0,0,0.08);display:flex;gap:16px;">
    <strong>${title}</strong>
    <nav style="display:flex;gap:12px;">
      <a href="index.html" data-nav-target="index.html">首页</a>
      <a href="pricing.html" data-nav-target="pricing.html">定价</a>
      <a href="checkout.html" data-nav-target="checkout.html">结账</a>
      <a href="settings.html" data-nav-target="settings.html">设置</a>
    </nav>
  </header>
  <main style="padding:32px;">
    <section style="height:900px;background:#f4f3ef;border-radius:12px;padding:24px;">
      <h1>${title} · 首屏核心指标</h1>
      <p>高密度工作台主视图内容区域。</p>
    </section>
    <section style="height:1100px;margin-top:32px;background:#ffffff;border:1px solid rgba(0,0,0,0.08);border-radius:12px;padding:24px;">
      <h2>中段深度模块分析</h2>
      <p>转化漏斗与留存矩阵。</p>
    </section>
    ${
      extraBottomSection
        ? `<footer id="deep-pricing-faq" data-od-id="od-el-deep-faq" style="margin-top:40px;padding:32px;background:#ebe9e3;border-radius:12px;">
            <h3>企业版私有化部署常见问题（页面底部 2200px 锚点）</h3>
            <p>支持本地密钥托管、SSO 单点登录与细粒度角色权限审计。</p>
          </footer>`
        : ''
    }
  </main>
</body>
</html>`);

  const wideMarkdownTable = [
    '| 模块编号 | 功能域 | 目标角色 | 核心交互指标 | 响应延迟预算 | 离线降级策略 | 权限要求 | 验收状态 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    '| M-01 | 想法简报与产品方向张力矩阵 | 产品负责人 / 设计师 | 单选主方向并实时联动下游漂移检测 | < 16ms 本地状态响应 | 支持完全离线手动增删改查 | Editor+ | 已通过 |',
    '| M-02 | Excalidraw 120Hz 线框草图画布 | 交互设计师 / 架构师 | 多屏流程图与规范印章零掉帧拖拽 | <= 8.3ms 帧预算 | 本地静态骨骼与快照对比 | Editor+ | 已通过 |',
    '| M-03 | 多页可交互 HTML 原型与图钉评审 | 全员角色含只读访客 | 跨页路由跳转、四态切换与锚点定位 | 首屏瞬时挂载 | 独立 HTML / React 离线包导出 | Viewer+ 留评 | 已通过 |',
  ].join('\n');

  const messages: ProjectRecord['messages'] = [];
  const stages: Array<'idea' | 'sketch' | 'prototype'> = ['idea', 'sketch', 'prototype'];
  for (let i = 0; i < 36; i += 1) {
    const turnStage = stages[i < 12 ? 0 : i < 24 ? 1 : 2];
    const hasAttachment = Boolean(imageUrl && (i === 33 || i === 35));
    messages.push({
      id: `msg-u-${i}`,
      role: 'user',
      stage: turnStage,
      content: `第 ${i + 1} 轮设计迭代需求：请围绕「${turnStage}」阶段深化布局层次、信息密度、边界状态与跨模块一致性，确保所有关键指标清晰可验证。`,
      ...(hasAttachment
        ? {
            attachments: [
              {
                name: `ref-${i}.png`,
                dataUrl: imageUrl!,
              },
            ],
          }
        : {}),
      createdAt: new Date(1_760_000_000_000 + i * 60_000).toISOString(),
    });
    messages.push({
      id: `msg-a-${i}`,
      role: 'assistant',
      stage: turnStage,
      modelUsed: 'claude-sonnet-4',
      thinking:
        i % 3 === 0
          ? '梳理当前页面信息架构层级，校对主次操作按钮视觉权重与表格列宽自适应约束。'
          : undefined,
      toolSteps: [
        { id: `step-${i}-1`, label: '分析产品图谱与上下文规范', status: 'done', durationMs: 120 },
        { id: `step-${i}-2`, label: '更新阶段产物与校验排版对比度', status: 'done', durationMs: 340 },
      ],
      content:
        i % 2 === 1
          ? `已完成第 **${i + 1}** 轮深化更新，关键模块规格矩阵如下：\n\n${wideMarkdownTable}\n\n- 已同步更新响应式断点间距与键盘焦点环\n- 已复核空态、加载态与异常报错兜底文案`
          : `已完成第 **${i + 1}** 轮结构优化：\n\n1. 强化顶部主导航与多屏切换标签的视觉锚点，消除冗余边框噪音。\n2. 补充核心数据卡片的对比基准、状态徽章与悬停快捷操作。\n3. 保持整体留白呼吸感与可读性。`,
      ...(i === 35
        ? {
            stageProposal: {
              targetStage: 'prototype',
              reason: '当前四页流程结构已稳定，可同步刷新全站暗色主题细节对比度。',
              prompt: '同步优化全站暗色对比度',
              buttonLabel: '执行原型精修',
              executed: false,
            },
          }
        : {}),
      createdAt: new Date(1_760_000_000_000 + i * 60_000 + 20_000).toISOString(),
    });
  }

  const versions: ProjectRecord['versions'] = Array.from({ length: 15 }, (_, idx) => ({
    id: `ver-${idx + 1}`,
    kind: 'prototype_html',
    filePath: idx % 2 === 0 ? 'pricing.html' : 'index.html',
    label: `第 ${idx + 1} 版快照 · 页面结构与交互精修`,
    branchName: 'main',
    content: idx % 2 === 0 ? makePageHtml('定价方案', true) : makePageHtml('工作台首页', false),
    createdAt: new Date(1_760_000_000_000 + idx * 120_000).toISOString(),
  }));

  return {
    id,
    workspaceId: 'ws-demo',
    name: '企业级协作设计中台',
    slug: 'enterprise-design-hub',
    activeStage: 'prototype',
    activeScreenFilePath: 'pricing.html',
    sketchSceneJson: sampleSketchJson,
    files: {
      'index.html': makePageHtml('工作台首页', false),
      'pricing.html': makePageHtml('定价方案', true),
      'checkout.html': makePageHtml('升级结账', false),
      'settings.html': makePageHtml('空间设置', false),
    },
    productGraph: {
      brief: longBrief,
      designSystemSlug: 'linear.app',
      wireframeTemplateSlug: 'wireframe-sketch',
      activeTensionId: 'ten-2',
      tensionCards: Array.from({ length: 5 }, (_, idx) => ({
        id: `ten-${idx + 1}`,
        title: `产品方向 0${idx + 1} · 高效审阅优先`,
        tagline: `围绕高频多角色设计评审构建极速上下文切换工作流（方向 ${idx + 1} 完整定位说明文本）。`.repeat(4),
        persona: '跨职能产品经理、设计师与前端负责人',
        differentiator: `首屏聚焦实时画布状态与差异对比，主动弱化次要配置层级（方向 ${idx + 1} 完整核心差异阐述）。`.repeat(4),
        recommendedDesignSystem: 'linear.app',
      })),
      genuiSurfaces: [
        {
          id: 'surface-idea-scope',
          stage: 'idea',
          kind: 'multi-select',
          title: '核心产品功能范围',
          description: '勾选本阶段纳入线框与原型的功能模块',
          options: Array.from({ length: 7 }, (_, idx) => ({
            id: `opt-${idx + 1}`,
            label: `核心模块 0${idx + 1}`,
            description: `模块 0${idx + 1} 的完整交互边界、数据流向与验收标准详述。`,
          })),
          defaultSelected: ['opt-1', 'opt-2', 'opt-3'],
          resolvedValue: ['opt-1', 'opt-2', 'opt-3'],
        },
        {
          id: 'surface-proto-clarify',
          stage: 'prototype',
          kind: 'single-select',
          title: '定价页计费周期默认态',
          description: '选择首屏默认高亮的计费展示方案',
          options: [
            { id: 'annual', label: '按年计费（省 20%）', description: '突出企业年度订阅折扣' },
            { id: 'monthly', label: '按月灵活计费', description: '降低中小团队试用门槛' },
          ],
          defaultSelected: ['annual'],
        },
      ],
      screens: [
        { id: 'scr-1', code: '01', title: '工作台首页', route: '/index', filePath: 'index.html', purpose: '核心概览' },
        { id: 'scr-2', code: '02', title: '定价方案', route: '/pricing', filePath: 'pricing.html', purpose: '套餐对比与企业 FAQ' },
        { id: 'scr-3', code: '03', title: '升级结账', route: '/checkout', filePath: 'checkout.html', purpose: '账单确认' },
        { id: 'scr-4', code: '04', title: '空间设置', route: '/settings', filePath: 'settings.html', purpose: '成员与密钥管理' },
      ],
      prototypeConfig: {
        architecture: 'multi-page',
        entryFilePath: 'index.html',
      },
      tweaks: {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
        themePolarity: 'auto',
      },
    },
    versions,
    activeVersionByKey: {
      'pricing.html': 'ver-9',
    },
    comments: [
      {
        id: 'cmt-deep-faq',
        filePath: 'pricing.html',
        author: '李架构',
        elementId: 'od-el-deep-faq',
        elementLabel: '<footer> 企业版私有化部署常见问题',
        selector: 'footer#deep-pricing-faq',
        xPct: 54,
        yPct: 92,
        body: '这里需要补充私有化离线镜像与 SLA 响应时效条款。',
        status: 'open',
        createdAt: '2026-01-02T10:00:00.000Z',
      },
    ],
    critiques: [
      {
        id: 'crit-1',
        filePath: 'pricing.html',
        personaName: '设计总监',
        personaRole: '视觉层级走查',
        severity: 'warning',
        title: '企业版对比列行动按钮可进一步拉开主次层级',
        comment: '建议将旗舰方案 CTA 与基础版边框按钮做更明确区分。',
        resolved: false,
      },
    ],
    messages,
    shareSlug: `share-${id}`,
    shareEnabled: true,
    updatedAt: '2026-01-02T12:00:00.000Z',
  };
}

test('1. listSummaryOnly metadata preserves screenCount, messageCount, hasSketchSummary, full screens & workflow status across all stages without persisting transient fields', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-hydration-guards-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  try {
    const full = buildRichMultiStageProject('proj-meta-check');
    assert.equal(full.messages.length, 72);
    assert.equal(Object.keys(full.files).length, 4);

    for (const activeStage of ['idea', 'sketch', 'prototype'] as const) {
      const stageVariant: ProjectRecord = { ...full, activeStage };
      const summary = toProjectListSummary(stageVariant);
      assert.equal(summary.screenCount, 4, `${activeStage}: summary must preserve screenCount=4`);
      assert.equal(summary.messageCount, 72, `${activeStage}: summary must preserve messageCount=72`);
      assert.equal(summary.hasSketch, true, `${activeStage}: summary must preserve hasSketch=true`);
      assert.equal(summary.sketchElementCount, 3, `${activeStage}: summary must preserve sketchElementCount=3`);
      assert.equal(summary.versionCount, 15, `${activeStage}: summary must preserve versionCount=15`);
      assert.equal(summary.openCritiqueCount, 1, `${activeStage}: summary must preserve openCritiqueCount=1`);

      const shell = stripProjectForListSummary(summary);
      assert.equal(shell.listSummaryOnly, true);
      assert.equal(shell.screenCount, 4);
      assert.equal(shell.messageCount, 72);
      assert.equal(shell.hasSketchSummary, true);
      assert.equal(shell.sketchElementCountSummary, 3);
      assert.equal(shell.versionCountSummary, 15);
      assert.equal(shell.openCritiqueCountSummary, 1);
      assert.equal(shell.messages.length, 0);

      // normalizeProjectScreens MUST NOT prune the 4 screens against the 0-file or 1-file summary stub!
      const normalizedShell = normalizeProjectScreens(shell);
      assert.equal(
        normalizedShell.productGraph.screens.length,
        4,
        `${activeStage}: normalizeProjectScreens must not prune screens on listSummaryOnly shell`
      );
      assert.equal(normalizedShell.activeScreenFilePath, 'pricing.html');
      assert.equal(resolveEntryScreenFilePath(normalizedShell), 'index.html');

      // evaluateStageWorkflow MUST report true hasSketch + hasPrototype + 4 screens without false drift banners!
      const wf = evaluateStageWorkflow(normalizedShell);
      assert.equal(wf.hasSketch, true, `${activeStage}: workflow.hasSketch must remain true on summary shell`);
      assert.equal(wf.sketchElementCount, 3, `${activeStage}: workflow.sketchElementCount must remain 3 on summary shell`);
      assert.equal(wf.hasPrototype, true, `${activeStage}: workflow.hasPrototype must remain true on summary shell`);
      assert.equal(wf.prototypeScreenCount, 4);
      assert.equal(wf.stageStatus.sketch, 'synced');
      assert.equal(wf.stageStatus.prototype, 'synced');
      assert.equal(wf.showSketchSyncBanner, false);
      assert.equal(wf.showPrototypeSyncBanner, false);
    }

    // Persistence guard: saveProject rejects unhydrated summary shells & strips transient summary keys on hydrated save
    const protoShell = stripProjectForListSummary(full);
    await assert.rejects(() => saveProject(protoShell), /listSummaryOnly/);

    const saved = await saveProject({
      ...full,
      listSummaryOnly: false,
      screenCount: 4,
      messageCount: 72,
      hasSketchSummary: true,
      sketchElementCountSummary: 3,
      versionCountSummary: 15,
      openCritiqueCountSummary: 1,
    });
    assert.equal('listSummaryOnly' in saved, false);
    assert.equal('screenCount' in saved, false);
    assert.equal('messageCount' in saved, false);
    assert.equal('hasSketchSummary' in saved, false);
    assert.equal('sketchElementCountSummary' in saved, false);
    assert.equal('versionCountSummary' in saved, false);
    assert.equal('openCritiqueCountSummary' in saved, false);

    const reloaded = await getProjectById(full.id);
    assert.ok(reloaded);
    assert.equal(reloaded!.listSummaryOnly, undefined);
    assert.equal(reloaded!.screenCount, undefined);
    assert.equal(reloaded!.messageCount, undefined);
    assert.equal(reloaded!.hasSketchSummary, undefined);
    assert.equal(reloaded!.sketchElementCountSummary, undefined);
    assert.equal(reloaded!.versionCountSummary, undefined);
    assert.equal(reloaded!.openCritiqueCountSummary, undefined);
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('2. ProjectChatPane SSR contracts: zero empty-state flash & stable header/composer during listSummaryOnly, tail pre-layout classes, unified threshold, and prepaint script safety', () => {
  assert.equal(CHAT_NEAR_BOTTOM_THRESHOLD_PX, 80);

  const full = buildRichMultiStageProject('proj-chat-ssr');
  const summaryShell = stripProjectForListSummary(full);
  const wfSummary = evaluateStageWorkflow(summaryShell);

  const summaryHtml = renderToStaticMarkup(
    React.createElement(ProjectChatPane, {
      project: summaryShell,
      stage: 'prototype',
      workflow: wfSummary,
      activeFilePath: 'pricing.html',
      catalog: SAMPLE_CATALOG,
      byok: UNCONFIGURED_BYOK,
      streaming: EMPTY_STREAMING,
      queuedItems: [],
      quotedContext: null,
      onClearQuote: () => {},
      onSetQuote: () => {},
      onCollapse: () => {},
      onSelectDesignSystem: () => {},
      onOpenDesignSystemPreview: () => {},
      onOpenCreateDesignSystem: () => {},
      onRespondGenUI: () => {},
      onSendMessage: async () => {},
      onEnqueueMessage: () => {},
      onRemoveQueuedItem: () => {},
      onStopStreaming: () => {},
      onSelectSavedModel: () => {},
      onOpenModelSettings: () => {},
    })
  );

  // 1. Must NOT flash empty-chat dashed box ("输入想法开始" or dashed "配置模型" card) while listSummaryOnly is true
  assert.equal(
    summaryHtml.includes('输入想法开始'),
    false,
    'listSummaryOnly shell must never flash empty-chat prompt'
  );
  assert.equal(
    summaryHtml.includes('离线编辑说明'),
    false,
    'listSummaryOnly shell must never flash empty-chat unconfigured-model dashed card'
  );
  // 2. Top bar filter ("全部" / "本阶段") & compact unconfigured-model strip MUST already be rendered on frame 0
  assert.equal(
    summaryHtml.includes('全部') && summaryHtml.includes('本阶段'),
    true,
    'header stageFilter toggle must render on frame 0 via messageCount to eliminate header jump'
  );
  assert.equal(
    summaryHtml.includes('未配置模型或本地 CLI'),
    true,
    'compact unconfigured-model strip must render consistently on frame 0 via messageCount'
  );
  // 3. Truncated summary GenUI surface must not flash inside chat before hydration
  assert.equal(
    summaryHtml.includes('定价页计费周期默认态'),
    false,
    'truncated summary GenUI surface must wait for full hydration'
  );

  // 4. Hydrated ProjectChatPane applies chat-turn-cv to all 72 turns and chat-turn-tail ONLY to the last 10 turns
  const wfFull = evaluateStageWorkflow(full);
  const hydratedHtml = renderToStaticMarkup(
    React.createElement(ProjectChatPane, {
      project: full,
      stage: 'prototype',
      workflow: wfFull,
      activeFilePath: 'pricing.html',
      catalog: SAMPLE_CATALOG,
      byok: UNCONFIGURED_BYOK,
      streaming: EMPTY_STREAMING,
      queuedItems: [],
      quotedContext: null,
      onClearQuote: () => {},
      onSetQuote: () => {},
      onCollapse: () => {},
      onSelectDesignSystem: () => {},
      onOpenDesignSystemPreview: () => {},
      onOpenCreateDesignSystem: () => {},
      onRespondGenUI: () => {},
      onSendMessage: async () => {},
      onEnqueueMessage: () => {},
      onRemoveQueuedItem: () => {},
      onStopStreaming: () => {},
      onSelectSavedModel: () => {},
      onOpenModelSettings: () => {},
    })
  );

  const cvMatches = hydratedHtml.match(/class="chat-turn-cv\b/g) || [];
  const tailMatches = hydratedHtml.match(/class="chat-turn-cv chat-turn-tail\b/g) || [];
  assert.equal(cvMatches.length, 72, 'all 72 turns must preserve .chat-turn-cv');
  assert.equal(
    tailMatches.length,
    CHAT_TAIL_VISIBLE_TURNS,
    `only the bottom ${CHAT_TAIL_VISIBLE_TURNS} tail turns must carry .chat-turn-tail`
  );
  assert.equal(
    hydratedHtml.includes('定价页计费周期默认态'),
    true,
    'hydrated chat must render unresolved Stage 3 GenUI surface'
  );

  // 5. Execute CHAT_PREPAINT_SCROLL_SCRIPT in VM across growing scrollHeight frames + user upward wheel abort
  const listeners = new Map<string, (ev: { deltaY?: number }) => void>();
  const mockScrollEl = {
    scrollTop: 0,
    scrollHeight: 4200,
    __odReactMounted: false,
    addEventListener(type: string, cb: (ev: { deltaY?: number }) => void) {
      listeners.set(type, cb);
    },
  };
  const rafCbs: Array<() => void> = [];
  const prepaintFn = new Function('document', 'requestAnimationFrame', CHAT_PREPAINT_SCROLL_SCRIPT);
  prepaintFn(
    {
      querySelector: (sel: string) =>
        sel === '[data-hidesign-chat-scroll="true"]' ? mockScrollEl : null,
    },
    (cb: () => void) => {
      rafCbs.push(cb);
      return rafCbs.length;
    }
  );
  assert.equal(mockScrollEl.scrollTop, 4200, 'prepaint script must snap scrollTop synchronously before paint');
  assert.equal(rafCbs.length, 1);

  // Simulate post-paint .chat-turn-cv expansion growing scrollHeight to 6800 on frame 1
  mockScrollEl.scrollHeight = 6800;
  rafCbs.shift()!();
  assert.equal(mockScrollEl.scrollTop, 6800, 'pre-hydration rAF follow-up must absorb .chat-turn-cv expansion');

  // Simulate user wheeling upward before frame 2 -> must stop overriding scrollTop
  mockScrollEl.scrollTop = 5100;
  mockScrollEl.scrollHeight = 7400;
  listeners.get('wheel')?.({ deltaY: -40 });
  rafCbs.shift()?.();
  assert.equal(mockScrollEl.scrollTop, 5100, 'upward wheel must immediately abort prepaint follow-up snaps');
});

test('3. ProjectRightWorkspace, SketchCanvasHost, CommandPaletteModal, CritiqueDrawer, ShareHandoffModal, and VersionTreeModal guard listSummaryOnly shells cleanly', () => {
  const full = buildRichMultiStageProject('proj-ws-guards');
  const ideaSummaryShell = stripProjectForListSummary({ ...full, activeStage: 'idea' });
  const wfIdeaSummary = evaluateStageWorkflow(ideaSummaryShell);

  const commonWsProps = {
    catalog: SAMPLE_CATALOG,
    designMd: '# Linear Design',
    tokensCss: ':root { --accent: #5e6ad2; }',
    saving: false,
    agentBusy: false,
    isLiveModel: true,
    openCritiqueCount: 0,
    chatCollapsed: false,
    onExpandChat: () => {},
    onChangeStage: () => {},
    onSelectTension: () => {},
    onUpdateTension: () => {},
    onShuffleTension: () => {},
    onSelectDesignSystem: () => {},
    onPreviewDesignSystem: () => {},
    onOpenCreateDesignSystem: () => {},
    onSelectWireframeTemplate: () => {},
    onUpdateBrief: () => {},
    onUpdateIdeaScope: () => {},
    onUpdateIdeaScopeOption: () => {},
    onAddIdeaScopeOption: () => {},
    onDeleteIdeaScopeOption: () => {},
    onSyncSketchFromIdea: async () => {},
    onSyncPrototypeFromIdea: async () => {},
    onSyncPrototypeFromSketch: async () => {},
    onDismissSketchDrift: () => {},
    onDismissPrototypeDrift: () => {},
    onGenerateWireframeSketch: async () => {},
    onSketchSceneChange: () => {},
    onSaveSketch: async () => {},
    onSelectScreenFile: () => {},
    onAddScreenFile: () => {},
    onRenameScreenFile: () => {},
    onDeleteScreenFile: () => {},
    onUpdateTweaks: () => {},
    onCommitManualEdit: () => {},
    onSubmitDrawAnnotation: async () => {},
    onCreateCanvasComment: async () => {},
    onResolveComment: async () => {},
    onDeleteComment: async () => {},
    onQuoteToChat: () => {},
    onDigestAllComments: () => {},
    onToggleCritique: () => {},
    onToggleVersions: () => {},
    onOpenShare: () => {},
  };

  // 1. Stage 1 (Idea) on listSummaryOnly shell: hides "编辑简报", renders Step 03 skeleton instead of truncated options,
  //    and shows "查看草图" / "查看原型" instead of false empty CTAs
  const ideaHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...commonWsProps,
      project: ideaSummaryShell,
      stage: 'idea',
      workflow: wfIdeaSummary,
    })
  );
  assert.equal(
    ideaHtml.includes('编辑简报'),
    false,
    'Stage 1 must hide inline Brief edit trigger until full non-truncated brief hydrates'
  );
  assert.equal(
    ideaHtml.includes('产品方向 01'),
    false,
    'Stage 1 must render Step 02 skeleton rather than flashing 4-of-5 truncated tension cards'
  );
  assert.equal(
    ideaHtml.includes('重新梳理方向与功能'),
    false,
    'Stage 1 must hide regenerate trigger until full non-truncated brief hydrates'
  );
  assert.equal(
    ideaHtml.includes('>15</span>'),
    true,
    'Top workspace header must display real versionCountSummary (15) rather than flashing 0 during hydration'
  );
  assert.equal(
    ideaHtml.includes('核心模块 01'),
    false,
    'Stage 1 must render Step 03 skeleton rather than flashing 4 description-stripped options'
  );
  assert.equal(
    ideaHtml.includes('前往草图') && ideaHtml.includes('前往已有原型'),
    true,
    'Stage 1 writer mode must recognize existing sketch & prototype screens via hasSketchSummary/screenCount on summary shell'
  );
  assert.equal(
    ideaHtml.includes('跳过草图，直接生成原型'),
    false,
    'Stage 1 must not misreport existing multi-page project as having zero prototype files during summary hydration'
  );

  const readOnlyIdeaHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...commonWsProps,
      canWriteProject: false,
      project: ideaSummaryShell,
      stage: 'idea',
      workflow: wfIdeaSummary,
    })
  );
  assert.equal(
    readOnlyIdeaHtml.includes('查看草图') && readOnlyIdeaHtml.includes('查看原型'),
    true,
    'Stage 1 read-only mode must recognize existing sketch & prototype screens on summary shell'
  );

  // 2. Stage 3 (Prototype) when files={} on summary shell (e.g. switched from Idea before hydration resolved):
  //    renders all 4 screen tabs and "正在加载页面..." instead of flashing "空白原型画布"!
  const protoFromIdeaShellHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...commonWsProps,
      project: { ...ideaSummaryShell, activeStage: 'prototype' },
      stage: 'prototype',
      workflow: wfIdeaSummary,
    })
  );
  assert.equal(
    protoFromIdeaShellHtml.includes('空白原型画布'),
    false,
    'Stage 3 must NEVER flash "空白原型画布" while hydrating an existing multi-page project'
  );
  assert.equal(protoFromIdeaShellHtml.includes('正在加载页面...'), true);
  assert.equal(protoFromIdeaShellHtml.includes('工作台首页'), true);
  assert.equal(protoFromIdeaShellHtml.includes('定价方案'), true);
  assert.equal(protoFromIdeaShellHtml.includes('升级结账'), true);
  assert.equal(protoFromIdeaShellHtml.includes('空间设置'), true);

  // 3. SketchCanvasHost & Stage 2 on listSummaryOnly shell: preserves real element count (3, never 0)
  //    even when sketchSceneJson was omitted on a Stage 1/3 summary shell
  const sketchFromIdeaShellHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...commonWsProps,
      project: { ...ideaSummaryShell, activeStage: 'sketch' },
      stage: 'sketch',
      workflow: wfIdeaSummary,
    })
  );
  assert.equal(
    sketchFromIdeaShellHtml.includes('草图画布 (3)'),
    true,
    'Stage 2 stamp bar must preserve sketchElementCountSummary (3) rather than flashing 草图画布 (0)'
  );
  assert.equal(
    sketchFromIdeaShellHtml.includes('草图 · 3 元素'),
    true,
    'Stage 2 bottom dock must preserve sketchElementCountSummary (3) rather than flashing 0 元素'
  );

  const deferredSketchHtml = renderToStaticMarkup(
    React.createElement(SketchCanvasHost, {
      projectId: 'proj-ws-guards',
      deferCanvasMount: true,
      summaryElementCount: 3,
      scene: { elements: [], appState: {}, files: {} },
    })
  );
  assert.equal(deferredSketchHtml.includes('data-hidesign-sketch-backdrop="true"'), true);
  assert.equal(deferredSketchHtml.includes('草图画布 (3)'), true);

  // 4. CommandPaletteModal with listSummaryOnly projects shows real screenCount ("4 页") and all 4 screen commands
  const cmdHtml = renderToStaticMarkup(
    React.createElement(CommandPaletteModal, {
      open: true,
      projects: [ideaSummaryShell],
      activeProject: ideaSummaryShell,
      designSystems: SAMPLE_CATALOG.designSystems,
      onClose: () => {},
      onOpenProject: () => {},
      onNewProject: () => {},
      onChangeStage: () => {},
      onSelectDesignSystem: () => {},
      onOpenModelSettings: () => {},
      onOpenShare: () => {},
      onToggleCritique: () => {},
      onToggleVersions: () => {},
      onSelectScreenFile: () => {},
    })
  );
  assert.equal(cmdHtml.includes('4 页'), true, 'CommandPaletteModal must display screenCount (4 页), never 0 页');
  assert.equal(cmdHtml.includes('0 页'), false);
  assert.equal(cmdHtml.includes('1 待处理'), true);
  assert.equal(cmdHtml.includes('15 个快照'), true);
  assert.equal(cmdHtml.includes('0 待处理'), false);
  assert.equal(cmdHtml.includes('0 个快照'), false);
  assert.equal(cmdHtml.includes('打开页面：定价方案'), true);

  // 5. CritiqueDrawer, ShareHandoffModal, and VersionTreeModal show loading indicators instead of false empty states
  const critiqueHydratingHtml = renderToStaticMarkup(
    React.createElement(CritiqueDrawer, {
      open: true,
      hydrating: true,
      critiques: [],
      hasPrototypeFiles: true,
      onClose: () => {},
      onFixCritique: () => {},
    })
  );
  assert.equal(critiqueHydratingHtml.includes('正在加载审查记录...'), true);
  assert.equal(critiqueHydratingHtml.includes('暂无走查记录'), false);

  const shareHydratingHtml = renderToStaticMarkup(
    React.createElement(ShareHandoffModal, {
      open: true,
      project: ideaSummaryShell,
      hydrating: true,
      designMd: '# Linear',
      tokensCss: ':root {}',
      onClose: () => {},
      onDigestComments: () => {},
    })
  );
  assert.equal(shareHydratingHtml.includes('正在加载批注...'), true);
  assert.equal(shareHydratingHtml.includes('暂无批注'), false);

  const versionHydratingHtml = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      open: true,
      projectId: ideaSummaryShell.id,
      hydrating: true,
      projectName: ideaSummaryShell.name,
      versions: [],
      currentFiles: ideaSummaryShell.files,
      currentSketchJson: '',
      activeStage: 'prototype',
      activeScreenFilePath: 'pricing.html',
      tokensCss: ':root {}',
      tweaks: ideaSummaryShell.productGraph.tweaks,
      onClose: () => {},
      onRestore: () => {},
      onFork: () => {},
    })
  );
  assert.equal(versionHydratingHtml.includes('正在加载版本历史...'), true);
  assert.equal(versionHydratingHtml.includes('暂无快照'), false);
});

test('4. inject.ts HIDESIGN_SCROLL_TO_ANCHOR scrolls both inner containers and iframe window to offscreen anchors without calling scrollIntoView', () => {
  const html = injectHiDesignPreviewBridges(
    `<!doctype html><html><head><title>Anchor Scroll</title></head><body><footer data-od-id="od-el-deep-faq">FAQ</footer></body></html>`,
    {
      editModeEnabled: false,
      stateMode: 'populated',
      filePath: 'pricing.html',
      alreadyStamped: true,
    }
  );
  const scripts: string[] = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m[1]?.trim()) scripts.push(m[1]);
  }
  const runtimeBridgeScript = scripts[scripts.length - 1];
  assert.ok(runtimeBridgeScript && runtimeBridgeScript.includes('HIDESIGN_SCROLL_TO_ANCHOR'));

  let winScrollY = 0;
  let innerScrollTop = 0;
  let scrollIntoViewCalled = false;
  const postedToParent: Array<Record<string, unknown>> = [];
  const msgListeners: Array<(ev: { data: unknown }) => void> = [];

  const innerScroller: Record<string, unknown> = {
    tagName: 'DIV',
    nodeType: 1,
    scrollHeight: 900,
    clientHeight: 300,
    get scrollTop() {
      return innerScrollTop;
    },
    set scrollTop(v: number) {
      innerScrollTop = v;
    },
    scrollTo(opts: { top?: number }) {
      if (typeof opts?.top === 'number') innerScrollTop = opts.top;
    },
    getBoundingClientRect() {
      return {
        left: 0,
        top: 1200 - winScrollY,
        right: 900,
        bottom: 1500 - winScrollY,
        width: 900,
        height: 300,
      };
    },
    parentElement: null as unknown,
    closest() {
      return null;
    },
  };

  const targetEl: Record<string, unknown> = {
    tagName: 'FOOTER',
    nodeType: 1,
    textContent: 'Enterprise FAQ',
    outerHTML: '<footer data-od-id="od-el-deep-faq">Enterprise FAQ</footer>',
    className: '',
    parentElement: innerScroller,
    getAttribute(name: string) {
      return name === 'data-od-id' ? 'od-el-deep-faq' : null;
    },
    setAttribute() {},
    removeAttribute() {},
    closest() {
      return null;
    },
    scrollIntoView() {
      scrollIntoViewCalled = true;
    },
    getBoundingClientRect() {
      const top = 1200 - winScrollY + (640 - innerScrollTop);
      return { left: 40, top, right: 840, bottom: top + 80, width: 800, height: 80 };
    },
  };

  const bodyEl: Record<string, unknown> = {
    tagName: 'BODY',
    nodeType: 1,
    scrollHeight: 2600,
    clientHeight: 700,
    children: [],
    firstElementChild: null,
    appendChild() {},
    insertBefore() {},
  };
  innerScroller.parentElement = bodyEl;
  const docEl: Record<string, unknown> = {
    tagName: 'HTML',
    nodeType: 1,
    clientWidth: 1000,
    clientHeight: 700,
    scrollHeight: 2600,
    setAttribute() {},
    getAttribute() {
      return 'populated';
    },
    removeAttribute() {},
    addEventListener() {},
  };

  const rafQueue: Array<() => void> = [];
  const mockWin: Record<string, unknown> = {
    innerWidth: 1000,
    innerHeight: 700,
    get scrollY() {
      return winScrollY;
    },
    get pageYOffset() {
      return winScrollY;
    },
    scrollTo(arg1: unknown, arg2?: number) {
      if (typeof arg1 === 'object' && arg1 && typeof (arg1 as { top?: number }).top === 'number') {
        winScrollY = (arg1 as { top: number }).top;
      } else if (typeof arg2 === 'number') {
        winScrollY = arg2;
      }
    },
    parent: {
      postMessage(payload: Record<string, unknown>) {
        postedToParent.push(payload);
      },
    },
    getComputedStyle(el: unknown) {
      if (el === innerScroller) {
        return { overflowY: 'auto', getPropertyValue: () => '' };
      }
      return { overflowY: 'visible', getPropertyValue: () => '' };
    },
    addEventListener(type: string, fn: (ev: { data: unknown }) => void) {
      if (type === 'message') msgListeners.push(fn);
    },
    requestAnimationFrame(cb: () => void) {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
  };
  mockWin.window = mockWin;

  const mockDoc: Record<string, unknown> = {
    readyState: 'complete',
    documentElement: docEl,
    scrollingElement: docEl,
    body: bodyEl,
    head: { appendChild() {} },
    getElementById() {
      return null;
    },
    createElement() {
      return {
        style: {},
        setAttribute() {},
        appendChild() {},
      };
    },
    querySelector(sel: string) {
      if (sel === 'footer#deep-pricing-faq') return targetEl;
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel === '[data-od-id]') {
        return Object.assign([targetEl], { forEach: Array.prototype.forEach });
      }
      return Object.assign([], { forEach: Array.prototype.forEach });
    },
    addEventListener() {},
  };

  vm.runInNewContext(runtimeBridgeScript, {
    window: mockWin,
    document: mockDoc,
    MutationObserver: undefined,
    WeakMap,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
    RegExp,
    isFinite,
    setTimeout: () => 1,
    clearTimeout: () => {},
  });

  postedToParent.length = 0;
  for (const listener of msgListeners) {
    listener({
      data: {
        type: 'HIDESIGN_SCROLL_TO_ANCHOR',
        filePath: 'pricing.html',
        elementId: 'od-el-deep-faq',
        selector: 'footer#deep-pricing-faq',
        yPct: 92,
        behavior: 'instant',
      },
    });
  }

  assert.equal(scrollIntoViewCalled, false, 'must never call Element.scrollIntoView inside iframe');
  assert.ok(innerScrollTop > 400, `expected inner scrollable container to scroll, got ${innerScrollTop}`);
  assert.ok(winScrollY > 900, `expected iframe window.scrollY to scroll to deep anchor, got ${winScrollY}`);
  const finalRect = (targetEl.getBoundingClientRect as () => { top: number })();
  assert.ok(
    finalRect.top >= 28 && finalRect.top <= 656,
    `expected target element inside comfortable viewport bounds after scroll, got top=${finalRect.top}`
  );
  const anchorMsg = postedToParent.find((p) => p.type === 'HIDESIGN_ANCHOR_SNAPSHOTS');
  assert.ok(anchorMsg, 'must immediately emit updated HIDESIGN_ANCHOR_SNAPSHOTS after scrolling');

  // Verify HIDESIGN_NAV_PARAMS with #hash ALSO scrolls via container-local scrollTo without calling scrollIntoView
  winScrollY = 0;
  innerScrollTop = 0;
  (mockDoc as { getElementById: (id: string) => unknown }).getElementById = (id: string) =>
    id === 'deep-pricing-faq' ? targetEl : null;
  for (const listener of msgListeners) {
    listener({
      data: {
        type: 'HIDESIGN_NAV_PARAMS',
        query: '',
        hash: '#deep-pricing-faq',
      },
    });
  }
  assert.equal(scrollIntoViewCalled, false, 'HIDESIGN_NAV_PARAMS #hash must never call Element.scrollIntoView');
  assert.ok(innerScrollTop > 400 && winScrollY > 900, 'HIDESIGN_NAV_PARAMS #hash must scroll inner & iframe containers');

  // Verify bridge.ts od-edit-selected-target with scrollIntoView: true never calls Element.prototype.scrollIntoView
  const bridgeHtml = buildManualEditBridge(true);
  assert.equal(
    bridgeHtml.includes('.scrollIntoView('),
    false,
    'bridge.ts must never invoke Element.prototype.scrollIntoView inside preview iframe'
  );
  assert.equal(
    runtimeBridgeScript.includes('.scrollIntoView('),
    false,
    'inject.ts runtime bridge must never invoke Element.prototype.scrollIntoView inside preview iframe'
  );
});

// ============================================================================
// Opt-in Real Headless Chrome Full-Stack E2E Verification (RUN_CHROME_E2E=1)
// ============================================================================

function findLocalChromeBinary(): string | null {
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
      fsSync.accessSync(p, fsSync.constants.X_OK);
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

function buildSolidPngBuffer(width: number, height: number): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowLen;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = 235;
      raw[px + 1] = 233;
      raw[px + 2] = 227;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

class SimpleCdpPage {
  private ws: WebSocket;
  private seq = 0;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  private events = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result || {});
        return;
      }
      if (msg.method) {
        const set = this.events.get(msg.method);
        if (set) {
          for (const cb of set) cb(msg.params || {});
        }
      }
    };
  }

  static async connect(wsUrl: string): Promise<SimpleCdpPage> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error(`Failed to open CDP WebSocket: ${wsUrl}`));
    });
    return new SimpleCdpPage(ws);
  }

  on(method: string, cb: (params: Record<string, unknown>) => void): () => void {
    let set = this.events.get(method);
    if (!set) {
      set = new Set();
      this.events.set(method, set);
    }
    set.add(cb);
    return () => set?.delete(cb);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const exception = res.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (exception) {
      throw new Error(
        `Browser eval exception: ${exception.exception?.description || exception.text || 'unknown'}`
      );
    }
    const resultObj = (res.result || {}) as { value?: T };
    return resultObj.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

const SHOULD_RUN_CHROME_E2E = process.env.RUN_CHROME_E2E === '1';

test(
  '5. Real Headless Chrome full-stack E2E: all chat scroll & listSummaryOnly hydration paths land at distFromBottom <= 1px with zero smooth-scroll flash',
  { skip: !SHOULD_RUN_CHROME_E2E },
  async () => {
    const chromeBin = findLocalChromeBinary();
    assert.ok(chromeBin, 'Expected local Google Chrome / Chromium binary for RUN_CHROME_E2E=1');

    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-chrome-e2e-data-'));
    const chromeProfileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-chrome-profile-'));
    const imgPort = await getFreePort();
    const appPort = await getFreePort();
    const pngBytes = buildSolidPngBuffer(320, 240);

    // Delayed image server (220ms latency) to exercise async <img> height expansion inside chat turns
    const imgServer = http.createServer((req, res) => {
      setTimeout(() => {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(pngBytes);
      }, 220);
    });
    await new Promise<void>((resolve) => imgServer.listen(imgPort, '127.0.0.1', () => resolve()));

    // Seed isolated temporary HIDESIGN_DATA_DIR with 2 heavy 64-72 turn projects (ZERO touch on .hidesign-data!)
    const prevDataDir = process.env.HIDESIGN_DATA_DIR;
    process.env.HIDESIGN_DATA_DIR = tmpDataDir;
    let projAId = '';
    let projBId = '';
    try {
      const richA = buildRichMultiStageProject(
        'proj-e2e-alpha',
        `http://127.0.0.1:${imgPort}/delayed-ref.png`
      );
      await saveProject(richA);
      projAId = richA.id;

      const richB: ProjectRecord = {
        ...buildRichMultiStageProject('proj-e2e-beta'),
        name: '多页移动电商概念版',
        slug: 'mobile-commerce-concept',
        activeStage: 'idea',
      };
      await saveProject(richB);
      projBId = richB.id;

      const richSketchC: ProjectRecord = {
        ...buildRichMultiStageProject('proj-e2e-gamma-sketch'),
        name: '高密线框流程工作台',
        slug: 'sketch-flow-studio',
        activeStage: 'sketch',
        stageSync: {
          prototypeSyncedSketchRev: 'stale-old-sketch-rev',
        },
      };
      await saveProject(richSketchC);
      await globalThis.__hidesignFlushPendingProjectStoreWrites?.(tmpDataDir);
    } finally {
      if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
      else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    }

    let serverProc: ChildProcess | null = null;
    let chromeProc: ChildProcess | null = null;
    let cdp: SimpleCdpPage | null = null;

    try {
      const webCwd = path.join(process.cwd(), 'apps/web');
      serverProc = spawn(
        process.execPath,
        ['server.mjs', '--prod', '--port', String(appPort)],
        {
          cwd: webCwd,
          env: {
            ...process.env,
            NODE_ENV: 'production',
            NODE_OPTIONS: '--no-experimental-webstorage',
            HIDESIGN_DATA_DIR: tmpDataDir,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );

      // Wait for isolated production server to pass /api/health
      const baseUrl = `http://127.0.0.1:${appPort}`;
      let ready = false;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        try {
          const r = await fetch(`${baseUrl}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.equal(ready, true, 'Isolated production server failed to boot on ephemeral port');

      const debugPort = await getFreePort();
      chromeProc = spawn(
        chromeBin,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--window-size=1440,900',
          `--user-data-dir=${chromeProfileDir}`,
          `--remote-debugging-port=${debugPort}`,
          'about:blank',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );

      let pageWsUrl = '';
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
          if (listRes.ok) {
            const targets = (await listRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
            const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
            if (pageTarget?.webSocketDebuggerUrl) {
              pageWsUrl = pageTarget.webSocketDebuggerUrl;
              break;
            }
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(pageWsUrl, 'Failed to obtain CDP page WebSocket URL from headless Chrome');

      cdp = await SimpleCdpPage.connect(pageWsUrl);
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 2,
        mobile: false,
      });

      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async <T>(
        label: string,
        fn: () => Promise<T | null | false>,
        timeoutMs = 8000
      ): Promise<T> => {
        const deadline = Date.now() + timeoutMs;
        let lastVal: unknown = null;
        while (Date.now() < deadline) {
          lastVal = await fn();
          if (lastVal) return lastVal as T;
          await sleep(40);
        }
        throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(lastVal)})`);
      };

      const readChatScrollMetrics = () =>
        cdp!.eval<{
          exists: boolean;
          scrollTop: number;
          scrollHeight: number;
          clientHeight: number;
          distFromBottom: number;
          turnCount: number;
          showBackToBottomBtn: boolean;
          hasEmptyFlash: boolean;
          hasFilterToggle: boolean;
        } | null>(`(() => {
          const el = document.querySelector('[data-hidesign-chat-scroll="true"]');
          if (!el) return null;
          const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
          const btns = Array.from(document.querySelectorAll('button'));
          const showBackToBottomBtn = btns.some((b) => (b.textContent || '').includes('回到底部'));
          const txt = el.textContent || '';
          const hasEmptyFlash = txt.includes('输入想法开始') || txt.includes('离线编辑说明');
          const header = document.querySelector('[data-hidesign-top-region="chat-header"]');
          const headerTxt = header ? (header.textContent || '') : '';
          const hasFilterToggle = headerTxt.includes('全部') && headerTxt.includes('本阶段');
          return {
            exists: true,
            scrollTop: el.scrollTop,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            distFromBottom,
            turnCount: el.querySelectorAll('.chat-turn-cv').length,
            showBackToBottomBtn,
            hasEmptyFlash,
            hasFilterToggle,
          };
        })()`);

      // ======================================================================
      // PATH 1: Home `/` -> enter unhydrated `listSummaryOnly: true` Project A
      //         with 180ms artificially throttled hydration response!
      // ======================================================================
      await cdp.send('Page.navigate', { url: `${baseUrl}/` });
      await waitFor('Home project card rendered', () =>
        cdp!.eval<boolean>(`Boolean(document.body && (document.body.innerText || '').includes('企业级协作设计中台'))`)
      );

      // Test CommandPaletteModal (⌘K) on Home `/` with unhydrated listSummaryOnly projects!
      await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }))`);
      const homeCmdCheck = await waitFor('CommandPaletteModal open on Home', () =>
        cdp!.eval<{ has4Pages: boolean; has0Pages: boolean } | null>(`(() => {
          const dlg = document.querySelector('[role="dialog"][aria-label="命令面板"]');
          if (!dlg) return null;
          const t = dlg.textContent || '';
          return { has4Pages: t.includes('4 页'), has0Pages: t.includes('0 页') };
        })()`)
      );
      assert.equal(homeCmdCheck.has4Pages, true, 'Home CommandPalette must display 4 页 for listSummaryOnly project');
      assert.equal(homeCmdCheck.has0Pages, false, 'Home CommandPalette must never display 0 页');
      await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await sleep(80);

      // Install in-page fetch delay (180ms) on `/api/projects/proj-e2e-alpha` + frame-by-frame observer BEFORE clicking card!
      await cdp.eval(`(() => {
        const origFetch = window.fetch.bind(window);
        window.__hydrationDelayActive = true;
        window.fetch = async (...args) => {
          const url = String(args[0] instanceof Request ? args[0].url : args[0]);
          if (window.__hydrationDelayActive && url.includes('/api/projects/${projAId}')) {
            await new Promise((r) => setTimeout(r, 180));
          }
          return origFetch(...args);
        };
        window.__entryObserverLog = {
          sawSummaryFrame: false,
          sawEmptyFlash: false,
          summaryHadFilterToggle: true,
          summaryScreenTabCount: 0,
          hydratedScrollSamples: [],
        };
        const sample = () => {
          const el = document.querySelector('[data-hidesign-chat-scroll="true"]');
          if (el) {
            const turns = el.querySelectorAll('.chat-turn-cv').length;
            const txt = el.textContent || '';
            if (txt.includes('输入想法开始') || txt.includes('离线编辑说明')) {
              window.__entryObserverLog.sawEmptyFlash = true;
            }
            const hdr = document.querySelector('[data-hidesign-top-region="chat-header"]');
            const hasToggle = hdr ? ((hdr.textContent || '').includes('全部') && (hdr.textContent || '').includes('本阶段')) : false;
            if (turns === 0) {
              window.__entryObserverLog.sawSummaryFrame = true;
              if (!hasToggle) window.__entryObserverLog.summaryHadFilterToggle = false;
              const screenTabs = document.querySelectorAll('[aria-current="page"], [data-screen-tab]');
              window.__entryObserverLog.summaryScreenTabCount = Math.max(
                window.__entryObserverLog.summaryScreenTabCount,
                (document.body?.innerText || '').includes('工作台首页') &&
                  (document.body?.innerText || '').includes('定价方案') &&
                  (document.body?.innerText || '').includes('升级结账') &&
                  (document.body?.innerText || '').includes('空间设置')
                  ? 4
                  : screenTabs.length
              );
            } else if (window.__entryObserverLog.hydratedScrollSamples.length < 10) {
              window.__entryObserverLog.hydratedScrollSamples.push({
                turns,
                scrollTop: el.scrollTop,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
                dist: el.scrollHeight - el.scrollTop - el.clientHeight,
              });
            }
          }
          if (!window.__stopEntryObserver) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      })()`);

      // Click Project A card on Home `/`
      await cdp.eval(`(() => {
        const heading = Array.from(document.querySelectorAll('h3, span, div')).find(
          (n) => n.childElementCount === 0 && (n.textContent || '').trim() === '企业级协作设计中台'
        );
        const clickable = heading?.closest('[role="button"], button, article, div[class*="cursor-pointer"]') || heading;
        clickable?.click();
      })()`);

      await waitFor('72 turns hydrated on Path 1', async () => {
        const m = await readChatScrollMetrics();
        return m && m.turnCount === 72 ? m : null;
      });
      // Wait 380ms for the 220ms delayed <img> inside tail turns + MarkdownTableBlock overflow bars to settle
      await sleep(380);
      await cdp.eval(`window.__stopEntryObserver = true; window.__hydrationDelayActive = false;`);

      const path1Metrics = await readChatScrollMetrics();
      const entryLog = await cdp.eval<{
        sawSummaryFrame: boolean;
        sawEmptyFlash: boolean;
        summaryHadFilterToggle: boolean;
        summaryScreenTabCount: number;
        hydratedScrollSamples: Array<{ scrollTop: number; scrollHeight: number; dist: number }>;
      }>(`window.__entryObserverLog`);

      assert.ok(path1Metrics);
      assert.equal(entryLog.sawSummaryFrame, true, 'Path 1 must exercise real listSummaryOnly pre-hydration frames');
      assert.equal(entryLog.sawEmptyFlash, false, 'Path 1 must have ZERO frames of empty-state dashed box flash');
      assert.equal(entryLog.summaryHadFilterToggle, true, 'Path 1 must render 全部/本阶段 header pill during summary shell');
      assert.equal(entryLog.summaryScreenTabCount, 4, 'Path 1 must render all 4 Stage 3 screen tabs during summary shell');
      assert.ok(
        entryLog.hydratedScrollSamples.length > 0 && entryLog.hydratedScrollSamples[0].dist <= 1,
        `Path 1 first hydrated painted frame must snap instantaneously to bottom (no smooth ramp!), got samples=${JSON.stringify(entryLog.hydratedScrollSamples.slice(0, 4))}`
      );
      assert.ok(
        path1Metrics!.distFromBottom <= 1,
        `Path 1 settled distFromBottom (after delayed 240px <img> load & wide tables) must be <= 1px, got ${path1Metrics!.distFromBottom}`
      );
      assert.equal(path1Metrics!.showBackToBottomBtn, false);

      // Test ArrowDown keyboard scroll inside CommandPaletteModal's max-h-[340px] 14-item list while inside Project A
      await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }))`);
      await waitFor('CommandPaletteModal open inside Project A', () =>
        cdp!.eval<boolean>(`Boolean(document.querySelector('[role="dialog"][aria-label="命令面板"] input'))`)
      );
      const cmdScrollTopAfterArrows = await cdp.eval<number>(`(async () => {
        const input = document.querySelector('[role="dialog"][aria-label="命令面板"] input');
        for (let i = 0; i < 13; i++) {
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
          await new Promise((r) => requestAnimationFrame(r));
        }
        const scroller = document.querySelector('[role="dialog"][aria-label="命令面板"] .overflow-y-auto');
        return scroller ? scroller.scrollTop : -1;
      })()`);
      assert.ok(
        cmdScrollTopAfterArrows > 0,
        `Expected CommandPaletteModal 14-item list to scroll on ArrowDown traversal, got scrollTop=${cmdScrollTopAfterArrows}`
      );
      await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await sleep(80);

      // ======================================================================
      // PATH 2: Back to Home `/` -> Re-enter already-hydrated Project A
      // ======================================================================
      await cdp.eval(`(() => {
        const homeBtn = Array.from(document.querySelectorAll('header button')).find((b) =>
          (b.textContent || '').includes('首页')
        );
        homeBtn?.click();
      })()`);
      await waitFor('Returned to Home view', () =>
        cdp!.eval<boolean>(`!document.querySelector('[data-hidesign-chat-scroll="true"]')`)
      );

      await cdp.eval(`(() => {
        const heading = Array.from(document.querySelectorAll('h3, span, div')).find(
          (n) => n.childElementCount === 0 && (n.textContent || '').trim() === '企业级协作设计中台'
        );
        const clickable = heading?.closest('[role="button"], button, article, div[class*="cursor-pointer"]') || heading;
        clickable?.click();
      })()`);
      const path2FirstFrame = await waitFor('Re-entered hydrated Project A', async () => {
        const m = await readChatScrollMetrics();
        return m && m.turnCount === 72 ? m : null;
      });
      assert.ok(
        path2FirstFrame.distFromBottom <= 1,
        `Path 2 immediate distFromBottom must be <= 1px without smooth animation, got ${path2FirstFrame.distFromBottom}`
      );
      await sleep(150);
      const path2Settled = await readChatScrollMetrics();
      assert.ok(path2Settled!.distFromBottom <= 1, `Path 2 settled distFromBottom=${path2Settled!.distFromBottom}`);

      // ======================================================================
      // PATH 3: Open unhydrated Project B (Stage 1 Idea) + verify briefDraft &
      //         top WorkspaceChrome multi-project Tab switching A <-> B
      // ======================================================================
      await cdp.eval(`(() => {
        const homeBtn = Array.from(document.querySelectorAll('header button')).find((b) =>
          (b.textContent || '').includes('首页')
        );
        homeBtn?.click();
      })()`);
      await waitFor('Home before opening Project B', () =>
        cdp!.eval<boolean>(`!document.querySelector('[data-hidesign-chat-scroll="true"]')`)
      );
      await cdp.eval(`(() => {
        const heading = Array.from(document.querySelectorAll('h3, span, div')).find(
          (n) => n.childElementCount === 0 && (n.textContent || '').trim() === '多页移动电商概念版'
        );
        const clickable = heading?.closest('[role="button"], button, article, div[class*="cursor-pointer"]') || heading;
        clickable?.click();
      })()`);
      await waitFor('Project B 72 turns hydrated', async () => {
        const m = await readChatScrollMetrics();
        return m && m.turnCount === 72 ? m : null;
      });
      await sleep(160);
      const projBChatMetrics = await readChatScrollMetrics();
      assert.ok(
        projBChatMetrics!.distFromBottom <= 1,
        `Path 3 Project B entry distFromBottom=${projBChatMetrics!.distFromBottom}`
      );

      // Verify Stage 1 Brief edit draft hydrated full >800-char brief (NOT 420-char '…' summary stub!)
      const briefDraftLen = await cdp.eval<number>(`(async () => {
        const editBtn = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('编辑简报')
        );
        editBtn?.click();
        await new Promise((r) => requestAnimationFrame(r));
        const briefForm = Array.from(document.querySelectorAll('form')).find((f) =>
          (f.textContent || '').includes('保存简报')
        );
        const ta = briefForm?.querySelector('textarea');
        const val = ta ? ta.value : '';
        const cancelBtn = Array.from(briefForm?.querySelectorAll('button') || []).find((b) =>
          (b.textContent || '').includes('取消')
        );
        cancelBtn?.click();
        return val.endsWith('…') ? -1 : val.length;
      })()`);
      assert.ok(
        briefDraftLen > 500,
        `Stage 1 briefDraft must contain full hydrated brief (>500 chars, not ending in '…'), got ${briefDraftLen}`
      );

      // Switch top tab Project B -> Project A -> Project B
      for (const targetTabName of ['企业级协作设计中台', '多页移动电商概念版', '企业级协作设计中台']) {
        await cdp.eval(`(() => {
          const tabs = Array.from(document.querySelectorAll('header div[class*="cursor-pointer"]'));
          const tab = tabs.find((t) => (t.textContent || '').includes(${JSON.stringify(targetTabName)}));
          tab?.click();
        })()`);
        await sleep(120);
        const tabMetrics = await readChatScrollMetrics();
        assert.ok(
          tabMetrics && tabMetrics.distFromBottom <= 1,
          `Path 3 top tab switch to "${targetTabName}" expected distFromBottom <= 1, got ${tabMetrics?.distFromBottom}`
        );
      }

      // ======================================================================
      // PATH 4: Direct `/p/[id]` SSR load & hot refresh on 72-turn Project A
      // ======================================================================
      await cdp.send('Page.navigate', { url: `${baseUrl}/p/${projAId}` });
      await waitFor('/p/[id] SSR loaded 72 turns', async () => {
        const m = await readChatScrollMetrics();
        return m && m.turnCount === 72 ? m : null;
      });
      await sleep(380);
      const ssrDirectMetrics = await readChatScrollMetrics();
      assert.ok(
        ssrDirectMetrics!.distFromBottom <= 1,
        `Path 4 direct /p/[id] distFromBottom=${ssrDirectMetrics!.distFromBottom}`
      );

      await cdp.send('Page.reload', { ignoreCache: false });
      await waitFor('/p/[id] hot reload 72 turns', async () => {
        const m = await readChatScrollMetrics();
        return m && m.turnCount === 72 ? m : null;
      });
      await sleep(380);
      const reloadMetrics = await readChatScrollMetrics();
      assert.ok(
        reloadMetrics!.distFromBottom <= 1,
        `Path 4 hot reload /p/[id] distFromBottom=${reloadMetrics!.distFromBottom}`
      );

      // ======================================================================
      // PATH 5: Collapse Chat Pane -> Expand Chat Pane (Desktop) AND
      //         Mobile 390x844 Canvas Tab -> Chat Tab
      // ======================================================================
      await cdp.eval(`document.querySelector('button[title="收起对话栏"]')?.click()`);
      await waitFor('Chat pane collapsed to hidden', async () => {
        const m = await readChatScrollMetrics();
        return m && m.clientHeight === 0 ? true : false;
      });
      await cdp.eval(`(() => {
        const expandBtn = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.getAttribute('title') || '').includes('展开对话') || (b.textContent || '').includes('对话')
        );
        expandBtn?.click();
      })()`);
      await waitFor('Chat pane expanded back to visible', async () => {
        const m = await readChatScrollMetrics();
        return m && m.clientHeight > 200 ? m : null;
      });
      await sleep(160);
      const afterExpandMetrics = await readChatScrollMetrics();
      assert.ok(
        afterExpandMetrics!.distFromBottom <= 1,
        `Path 5a desktop collapse->expand distFromBottom=${afterExpandMetrics!.distFromBottom}`
      );

      // Mobile 390x844 Canvas Tab -> Chat Tab
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await sleep(140);
      await cdp.eval(`(() => {
        const canvasTab = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.textContent || '').trim() === '画布'
        );
        canvasTab?.click();
      })()`);
      await sleep(120);
      await cdp.eval(`(() => {
        const chatTab = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.textContent || '').trim() === '对话'
        );
        chatTab?.click();
      })()`);
      await waitFor('Mobile chat tab visible', async () => {
        const m = await readChatScrollMetrics();
        return m && m.clientHeight > 200 ? m : null;
      });
      await sleep(160);
      const mobileChatMetrics = await readChatScrollMetrics();
      assert.ok(
        mobileChatMetrics!.distFromBottom <= 1,
        `Path 5b mobile Canvas->Chat tab distFromBottom=${mobileChatMetrics!.distFromBottom}`
      );

      // Restore Desktop 1440x900
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await sleep(160);

      // ======================================================================
      // PATH 6: stageFilter ('全部' -> '本阶段' -> '全部') & bottom stage switcher
      // ======================================================================
      await cdp.eval(`(() => {
        const hdr = document.querySelector('[data-hidesign-top-region="chat-header"]');
        const curBtn = Array.from(hdr?.querySelectorAll('button') || []).find(
          (b) => (b.textContent || '').trim() === '本阶段'
        );
        curBtn?.click();
      })()`);
      await waitFor('Filtered to current stage (24 turns)', async () => {
        const m = await readChatScrollMetrics();
        return m && m.turnCount === 24 ? m : null;
      });
      await sleep(120);
      const currentFilterMetrics = await readChatScrollMetrics();
      assert.ok(
        currentFilterMetrics!.distFromBottom <= 1,
        `Path 6a stageFilter='current' distFromBottom=${currentFilterMetrics!.distFromBottom}`
      );

      // Switch stage under '本阶段': 3 原型 -> 1 想法
      await cdp.eval(`(() => {
        const switcher = document.querySelector('[data-hidesign-chat-stage-switcher="true"]');
        const ideaBtn = Array.from(switcher?.querySelectorAll('button') || []).find((b) =>
          (b.textContent || '').includes('1 想法')
        );
        ideaBtn?.click();
      })()`);
      await sleep(140);
      const stageSwitchUnderCurrent = await readChatScrollMetrics();
      assert.ok(
        stageSwitchUnderCurrent!.distFromBottom <= 1,
        `Path 6b stage switch under '本阶段' distFromBottom=${stageSwitchUnderCurrent!.distFromBottom}`
      );

      // Switch '本阶段' -> '全部' (24 turns -> 72 turns!)
      await cdp.eval(`(() => {
        const hdr = document.querySelector('[data-hidesign-top-region="chat-header"]');
        const allBtn = Array.from(hdr?.querySelectorAll('button') || []).find(
          (b) => (b.textContent || '').trim() === '全部'
        );
        allBtn?.click();
      })()`);
      await waitFor('Restored all 72 turns', async () => {
        const m = await readChatScrollMetrics();
        return m && m.turnCount === 72 ? m : null;
      });
      await sleep(160);
      const backToAllMetrics = await readChatScrollMetrics();
      assert.ok(
        backToAllMetrics!.distFromBottom <= 1,
        `Path 6c stageFilter '本阶段 -> 全部' distFromBottom=${backToAllMetrics!.distFromBottom}`
      );

      // Switch back to '3 原型' under '全部'
      await cdp.eval(`(() => {
        const switcher = document.querySelector('[data-hidesign-chat-stage-switcher="true"]');
        const protoBtn = Array.from(switcher?.querySelectorAll('button') || []).find((b) =>
          (b.textContent || '').includes('3 原型')
        );
        protoBtn?.click();
      })()`);
      await sleep(140);
      const stageSwitchUnderAll = await readChatScrollMetrics();
      assert.ok(
        stageSwitchUnderAll!.distFromBottom <= 1,
        `Path 6d stage switch under '全部' distFromBottom=${stageSwitchUnderAll!.distFromBottom}`
      );

      // ======================================================================
      // PATH 7: [80px, 180px] dead zone elimination + 1-click `↓ 回到底部`
      //         on 72-turn conversation with zero button flicker
      // ======================================================================
      await cdp.eval(`(() => {
        const el = document.querySelector('[data-hidesign-chat-scroll="true"]');
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
        el.scrollTop = el.scrollHeight - el.clientHeight - 120;
        el.dispatchEvent(new Event('scroll'));
      })()`);
      await sleep(80);
      const deadZoneMetrics = await readChatScrollMetrics();
      assert.equal(
        deadZoneMetrics!.showBackToBottomBtn,
        true,
        'distFromBottom=120px must show ↓ 回到底部 button (zero [80, 180] dead zone)'
      );

      // Scroll all the way to scrollTop = 0, click `↓ 回到底部` ONCE, monitor button flicker during flight
      await cdp.eval(`(() => {
        const el = document.querySelector('[data-hidesign-chat-scroll="true"]');
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -500, bubbles: true }));
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));
      })()`);
      await waitFor('Back to bottom button visible at scrollTop=0', async () => {
        const m = await readChatScrollMetrics();
        return m && m.showBackToBottomBtn && m.scrollTop === 0 ? m : null;
      });

      await cdp.eval(`(() => {
        window.__backBtnReappearedDuringFlight = false;
        const btn = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('回到底部')
        );
        btn?.click();
        let checks = 0;
        const watch = () => {
          const reappeared = Array.from(document.querySelectorAll('button')).some((b) =>
            (b.textContent || '').includes('回到底部')
          );
          if (reappeared) window.__backBtnReappearedDuringFlight = true;
          if (++checks < 25) requestAnimationFrame(watch);
        };
        requestAnimationFrame(watch);
      })()`);

      await waitFor(
        'Single click on ↓ 回到底部 reaches distFromBottom <= 1',
        async () => {
          const m = await readChatScrollMetrics();
          return m && m.distFromBottom <= 1 ? m : null;
        },
        5000
      );
      const backBtnFlickered = await cdp.eval<boolean>(`Boolean(window.__backBtnReappearedDuringFlight)`);
      assert.equal(
        backBtnFlickered,
        false,
        '↓ 回到底部 button must never flicker back via onScroll backlash during smooth scroll flight'
      );

      // Path 7b: Mid-flight upward wheel abort cancels smooth scroll & immediately restores ↓ 回到底部 button
      await cdp.eval(`(() => {
        const el = document.querySelector('[data-hidesign-chat-scroll="true"]');
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -500, bubbles: true }));
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));
      })()`);
      await waitFor('Back at scrollTop=0 for mid-flight abort check', async () => {
        const m = await readChatScrollMetrics();
        return m && m.scrollTop === 0 && m.showBackToBottomBtn ? m : null;
      });
      await cdp.eval(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('回到底部')
        );
        btn?.click();
        setTimeout(() => {
          const el = document.querySelector('[data-hidesign-chat-scroll="true"]');
          el?.dispatchEvent(new WheelEvent('wheel', { deltaY: -140, bubbles: true }));
        }, 60);
      })()`);
      await sleep(220);
      const abortedFlightMetrics = await readChatScrollMetrics();
      assert.equal(
        abortedFlightMetrics!.showBackToBottomBtn,
        true,
        'Upward wheel mid-flight must cancel smooth scroll and re-show ↓ 回到底部 button'
      );
      assert.ok(
        abortedFlightMetrics!.distFromBottom > 200,
        `Upward wheel mid-flight must halt smooth scroll before bottom, got distFromBottom=${abortedFlightMetrics!.distFromBottom}`
      );

      // ======================================================================
      // PATH 8: Scroll chat to scrollTop=0, then initiate AI run from Right
      //         Workspace (CritiqueDrawer -> "采纳并修改") -> auto-scrolls to bottom!
      // ======================================================================
      await cdp.eval(`(() => {
        const el = document.querySelector('[data-hidesign-chat-scroll="true"]');
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, bubbles: true }));
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));
      })()`);
      await waitFor('Scrolled back to top before Right Workspace trigger', async () => {
        const m = await readChatScrollMetrics();
        return m && m.scrollTop === 0 && m.showBackToBottomBtn ? m : null;
      });

      // Configure fake BYOK key in memory so Right Workspace triggers real runAgentStream -> setStreaming({ active: true, pendingUser })
      // (or trigger stageProposal execute in chat / right workspace critique fix via localvault save or model mock)
      // Even simpler: save a dummy BYOK config via PUT /api/settings/byok or intercept /api/agent/stream in browser!
      await cdp.eval(`(async () => {
        const origFetch = window.fetch.bind(window);
        window.fetch = async (...args) => {
          const url = String(args[0] instanceof Request ? args[0].url : args[0]);
          if (url.includes('/api/agent/stream')) {
            const encoder = new TextEncoder();
            const stream = new ReadableStream({
              async start(controller) {
                controller.enqueue(encoder.encode('data: ' + JSON.stringify({ type: 'thinking', delta: '正在同步右侧工作区发起的修改...' }) + '\\n\\n'));
                await new Promise((r) => setTimeout(r, 120));
                controller.enqueue(encoder.encode('data: ' + JSON.stringify({ type: 'text', delta: '已从右侧工作区触发并自动吸底。' }) + '\\n\\n'));
                await new Promise((r) => setTimeout(r, 80));
                controller.enqueue(encoder.encode('data: ' + JSON.stringify({ type: 'error', code: 'MODEL_ERROR', message: '模拟流结束' }) + '\\n\\n'));
                controller.close();
              }
            });
            return new Response(stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' }
            });
          }
          return origFetch(...args);
        };
      })()`);

      // Trigger AI action from Right Workspace: open CritiqueDrawer ("审查") -> click "采纳并修改"
      // Wait: CritiqueDrawer "采纳并修改" checks isLiveModel; let's set a local CLI model via /api/settings/byok or click stageProposal / send via right workspace comment digest!
      // Let's check: handleDigestComments (ShareHandoffModal -> "批量消化批注") or CritiqueDrawer after setting byok!
      // Wait: let's check if /api/settings/byok accepts a dummy openrouter key in our isolated temp data dir!
      const byokSaveStatus = await cdp.eval<number>(`(async () => {
        const r = await fetch('/api/settings/byok', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'openrouter',
            model: 'anthropic/claude-sonnet-4',
            apiKey: 'sk-or-v1-isolated-e2e-test-dummy-key-1234567890',
          }),
        });
        return r.status;
      })()`);
      assert.equal(byokSaveStatus, 200, 'Expected dummy BYOK save in isolated temp dir to succeed');

      // Reload once so OpenDesignApp boots with isLiveModel=true, then re-install SSE mock & scroll chat to top
      await cdp.send('Page.reload', { ignoreCache: false });
      await waitFor('Reloaded with dummy BYOK', async () => {
        const m = await readChatScrollMetrics();
        return m && m.turnCount === 72 && m.distFromBottom <= 1 ? m : null;
      });
      await cdp.eval(`(() => {
        const origFetch = window.fetch.bind(window);
        window.fetch = async (...args) => {
          const url = String(args[0] instanceof Request ? args[0].url : args[0]);
          if (url.includes('/api/agent/stream')) {
            const encoder = new TextEncoder();
            const stream = new ReadableStream({
              async start(controller) {
                controller.enqueue(encoder.encode('data: ' + JSON.stringify({ type: 'thinking', delta: '正在执行右侧画布工作区任务...' }) + '\\n\\n'));
                await new Promise((r) => setTimeout(r, 150));
                controller.enqueue(encoder.encode('data: ' + JSON.stringify({ type: 'text', delta: '右侧工作区任务响应内容。' }) + '\\n\\n'));
                await new Promise((r) => setTimeout(r, 100));
                controller.enqueue(encoder.encode('data: ' + JSON.stringify({ type: 'error', code: 'MODEL_ERROR', message: '模拟流完成' }) + '\\n\\n'));
                controller.close();
              }
            });
            return new Response(stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' }
            });
          }
          return origFetch(...args);
        };
        const el = document.querySelector('[data-hidesign-chat-scroll="true"]');
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, bubbles: true }));
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));
      })()`);
      await waitFor('Chat scrolled to top (scrollTop=0)', async () => {
        const m = await readChatScrollMetrics();
        return m && m.scrollTop === 0 ? m : null;
      });

      // Click Right Workspace "审查" button -> click "采纳并修改" inside CritiqueDrawer!
      await cdp.eval(`(() => {
        const reviewBtn = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.textContent || '').includes('审查')
        );
        reviewBtn?.click();
      })()`);
      await waitFor('CritiqueDrawer opened', () =>
        cdp!.eval<boolean>(`Boolean(document.querySelector('[data-hidesign-drawer="critique"]'))`)
      );
      await cdp.eval(`(() => {
        const drawer = document.querySelector('[data-hidesign-drawer="critique"]');
        const fixBtn = Array.from(drawer?.querySelectorAll('button') || []).find((b) =>
          (b.textContent || '').includes('采纳并修改')
        );
        fixBtn?.click();
      })()`);

      const afterRightWsTrigger = await waitFor(
        'Right workspace AI run auto-scrolls chat to bottom (distFromBottom <= 1)',
        async () => {
          const m = await readChatScrollMetrics();
          return m && m.turnCount >= 74 && m.distFromBottom <= 1 ? m : null;
        },
        6000
      );
      assert.ok(afterRightWsTrigger.distFromBottom <= 1);
      assert.equal(afterRightWsTrigger.showBackToBottomBtn, false);

      // ======================================================================
      // PATH 9: Comment Pin jump from ShareHandoffModal onto below-the-fold
      //         2200px footer anchor on pricing.html + VersionTreeModal center scroll
      // ======================================================================
      // Switch to index.html first so jumping to cmt-deep-faq on pricing.html tests cross-screen + deep scroll!
      await cdp.eval(`(() => {
        const homeTab = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('工作台首页')
        );
        homeTab?.click();
      })()`);
      await sleep(140);

      // Open ShareHandoffModal ("分享" / "导出") -> record HIDESIGN_ANCHOR_SNAPSHOTS & click "跳转" on cmt-deep-faq
      await cdp.eval(`(() => {
        window.__latestFaqAnchorSnapshot = null;
        window.addEventListener('message', (e) => {
          const d = e.data;
          if (d && d.type === 'HIDESIGN_ANCHOR_SNAPSHOTS' && d.filePath === 'pricing.html' && Array.isArray(d.snapshots)) {
            const faq = d.snapshots.find((s) => s && s.elementId === 'od-el-deep-faq');
            if (faq && faq.position && d.viewport) {
              window.__latestFaqAnchorSnapshot = {
                anchorY: faq.position.y,
                viewportHeight: d.viewport.height,
              };
            }
          }
        });
        const shareBtn = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.textContent || '').includes('分享')
        );
        shareBtn?.click();
      })()`);
      await waitFor('ShareHandoffModal opened', () =>
        cdp!.eval<boolean>(`Boolean(document.body && (document.body.innerText || '').includes('画布与访客批注'))`)
      );
      await cdp.eval(`(() => {
        const jumpBtn = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.textContent || '').trim() === '跳转'
        );
        jumpBtn?.click();
      })()`);

      const commentScrollCheck = await waitFor(
        'Prototype iframe scrolled 2200px footer comment anchor into viewport without scrolling host window',
        () =>
          cdp!.eval<{
            anchorY: number;
            viewportHeight: number;
            hostScrollY: number;
            hasPinPopover: boolean;
          } | null>(`(() => {
            const snap = window.__latestFaqAnchorSnapshot;
            const hasPinPopover = Boolean(document.querySelector('[data-floating-popover="pin-detail"]'));
            if (!snap || !hasPinPopover) return null;
            if (snap.anchorY < 20 || snap.anchorY > snap.viewportHeight - 30) return null;
            return {
              anchorY: snap.anchorY,
              viewportHeight: snap.viewportHeight,
              hostScrollY: window.scrollY || 0,
              hasPinPopover,
            };
          })()`),
        5000
      );
      assert.ok(
        commentScrollCheck.anchorY >= 20 &&
          commentScrollCheck.anchorY <= commentScrollCheck.viewportHeight - 30,
        `Expected 2200px footer anchor inside iframe viewport, got y=${commentScrollCheck.anchorY} (vh=${commentScrollCheck.viewportHeight})`
      );
      assert.equal(commentScrollCheck.hostScrollY, 0, 'Parent host window must NEVER scroll');
      assert.equal(commentScrollCheck.hasPinPopover, true);

      // Dismiss pin popover & open VersionTreeModal ("版本") -> verify treeListRef scrolled to center active ver-9!
      await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await sleep(60);
      await cdp.eval(`(() => {
        const verBtn = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.getAttribute('title') || '').includes('版本') || (b.textContent || '').includes('版本')
        );
        verBtn?.click();
      })()`);
      const versionTreeCheck = await waitFor('VersionTreeModal centered active version ver-9', () =>
        cdp!.eval<{ selectedRowText: string; listScrollTop: number } | null>(`(() => {
          const selected = document.querySelector('[data-selected-row="true"]');
          if (!selected) return null;
          const scroller = selected.closest('.overflow-y-auto');
          if (!scroller) return null;
          return {
            selectedRowText: (selected.textContent || '').trim(),
            listScrollTop: scroller.scrollTop,
          };
        })()`)
      );
      assert.equal(
        versionTreeCheck.selectedRowText.includes('第 9 版快照'),
        true,
        `Expected VersionTreeModal to select & center ver-9, got "${versionTreeCheck.selectedRowText}"`
      );

      // ======================================================================
      // PATH 10: Public `/share/[slug]` enforces internal-comment privacy by
      //          default, then cross-screen comment card click (after explicit
      //          exposeInternalComments opt-in) scrolls shared prototype iframe
      //          to below-the-fold 2200px footer anchor
      // ======================================================================
      await cdp.send('Page.navigate', { url: `${baseUrl}/share/share-${projAId}` });
      await waitFor('Public /share/[slug] shell rendered', () =>
        cdp!.eval<boolean>(
          `Boolean(document.body && (document.body.innerText || '').includes('企业级协作设计中台'))`
        )
      );
      const leakedBeforeOptIn = await cdp.eval<boolean>(
        `Boolean(document.body && (document.body.innerText || '').includes('SLA 响应时效条款'))`
      );
      assert.equal(
        leakedBeforeOptIn,
        false,
        'Internal team comments must stay hidden on /share/[slug] until exposeInternalComments is opted in'
      );

      const optInRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projAId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ action: 'update-share', exposeInternalComments: true }),
      });
      assert.equal(optInRes.status, 200);

      await cdp.send('Page.navigate', { url: `${baseUrl}/share/share-${projAId}` });
      await waitFor('Public /share/[slug] loaded comment sidebar', () =>
        cdp!.eval<boolean>(
          `Boolean(document.body && (document.body.innerText || '').includes('SLA 响应时效条款'))`
        )
      );
      await cdp.eval(`(() => {
        window.__shareFaqAnchorSnapshot = null;
        window.addEventListener('message', (e) => {
          const d = e.data;
          if (d && d.type === 'HIDESIGN_ANCHOR_SNAPSHOTS' && d.filePath === 'pricing.html' && Array.isArray(d.snapshots)) {
            const faq = d.snapshots.find((s) => s && s.elementId === 'od-el-deep-faq');
            if (faq && faq.position && d.viewport) {
              window.__shareFaqAnchorSnapshot = {
                anchorY: faq.position.y,
                viewportHeight: d.viewport.height,
              };
            }
          }
        });
        const card = Array.from(document.querySelectorAll('div[class*="cursor-pointer"]')).find((n) =>
          (n.textContent || '').includes('SLA 响应时效条款')
        );
        card?.click();
      })()`);
      const shareScrollCheck = await waitFor(
        'Public /share/[slug] cross-screen comment jump scrolled 2200px footer into viewport',
        () =>
          cdp!.eval<{ anchorY: number; viewportHeight: number; hostScrollY: number } | null>(`(() => {
            const snap = window.__shareFaqAnchorSnapshot;
            if (!snap) return null;
            if (snap.anchorY < 20 || snap.anchorY > snap.viewportHeight - 30) return null;
            return {
              anchorY: snap.anchorY,
              viewportHeight: snap.viewportHeight,
              hostScrollY: window.scrollY || 0,
            };
          })()`),
        5000
      );
      assert.ok(
        shareScrollCheck.anchorY >= 20 && shareScrollCheck.anchorY <= shareScrollCheck.viewportHeight - 30
      );
      assert.equal(shareScrollCheck.hostScrollY, 0, 'Public share host window must NEVER scroll');

      // ======================================================================
      // PATH 11: Attack Review Case #2 — Open Stage 2 (`activeStage: 'sketch'`)
      //          unhydrated `listSummaryOnly` project under slow network (550ms)
      //          and immediately trigger "按草图更新原型" BEFORE hydration completes!
      // ======================================================================
      await cdp.send('Page.navigate', { url: `${baseUrl}/` });
      await waitFor('Home loaded & hydrated with Stage 2 Project C', () =>
        cdp!.eval<boolean>(
          `Boolean(window.__odEarlyHydrated && document.body && (document.body.innerText || '').includes('高密线框流程工作台'))`
        )
      );
      await cdp.eval(`(() => {
        const origFetch = window.fetch.bind(window);
        window.__capturedAgentStreamBody = null;
        window.fetch = async (...args) => {
          const url = String(args[0] instanceof Request ? args[0].url : args[0]);
          if (url.includes('/api/projects/proj-e2e-gamma-sketch')) {
            await new Promise((r) => setTimeout(r, 550));
          }
          if (url.includes('/api/agent/stream')) {
            const init = args[1] || {};
            window.__capturedAgentStreamBody = typeof init.body === 'string' ? JSON.parse(init.body) : null;
            const encoder = new TextEncoder();
            const stream = new ReadableStream({
              async start(controller) {
                for (let lineIdx = 0; lineIdx < 18; lineIdx++) {
                  controller.enqueue(encoder.encode('data: ' + JSON.stringify({ type: 'text', delta: '第 ' + (lineIdx + 1) + ' 行高频流式输出验证\\n\\n' }) + '\\n\\n'));
                  await new Promise((r) => setTimeout(r, 30));
                }
                controller.enqueue(encoder.encode('data: ' + JSON.stringify({ type: 'error', code: 'MODEL_ERROR', message: '模拟流完成' }) + '\\n\\n'));
                controller.close();
              }
            });
            return new Response(stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' }
            });
          }
          return origFetch(...args);
        };
        const heading = Array.from(document.querySelectorAll('h3, span, div')).find(
          (n) => n.childElementCount === 0 && (n.textContent || '').trim() === '高密线框流程工作台'
        );
        const clickable = heading?.closest('[role="button"], button, article, div[class*="cursor-pointer"]') || heading;
        clickable?.click();
      })()`);

      // While still inside the 550ms hydration window, verify SketchCanvasHost deferred Excalidraw mount
      // (static stamp bar buttons are disabled so user strokes cannot be silently lost) AND click "生成线框"/"按当前配置重新生成"
      // or switch to Stage 3 / trigger handleSyncPrototypeFromSketch before hydration completes!
      const preHydrationStage2 = await waitFor('Stage 2 summary shell mounted', () =>
        cdp!.eval<{ hasDeferredShell: boolean; stampText: string } | null>(`(() => {
          const stampBar = document.querySelector('[data-hidesign-top-region="sketch-stamp-bar"]');
          const dock = document.querySelector('[data-hidesign-bottom-dock="sketch-action-bar"]');
          if (!stampBar || !dock) return null;
          const stampBtns = Array.from(stampBar.querySelectorAll('button'));
          const allStampBtnsDisabled = stampBtns.length > 0 && stampBtns.every((b) => b.disabled);
          return {
            hasDeferredShell: allStampBtnsDisabled,
            stampText: (stampBar.textContent || '').trim(),
          };
        })()`)
      );
      assert.equal(
        preHydrationStage2.hasDeferredShell,
        true,
        'Stage 2 must keep SketchCanvasHost deferred static shell while listSummaryOnly hydration is in flight'
      );
      assert.equal(
        preHydrationStage2.stampText.includes('草图画布 (3)'),
        true,
        `Stage 2 summary shell must display accurate element count (3), got "${preHydrationStage2.stampText}"`
      );

      // Wait for hydration + interactive Excalidraw mount, scroll chat to scrollTop=0, then click "按最新草图更新原型"
      // to exercise 18-line high-frequency SSE streaming handoff from smooth-to-bottom -> 0-lag instant bottom pin!
      await waitFor('Project C 72 turns hydrated & Excalidraw mounted', async () => {
        const m = await readChatScrollMetrics();
        if (!m || m.turnCount < 72) return null;
        const hasSyncBtn = await cdp!.eval<boolean>(`(() => {
          const dock = document.querySelector('[data-hidesign-bottom-dock="sketch-action-bar"]');
          return Array.from(dock?.querySelectorAll('button') || []).some((b) =>
            (b.textContent || '').includes('更新原型')
          );
        })()`);
        return hasSyncBtn ? m : null;
      });
      await cdp.eval(`(() => {
        const el = document.querySelector('[data-hidesign-chat-scroll="true"]');
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));
        const dock = document.querySelector('[data-hidesign-bottom-dock="sketch-action-bar"]');
        const syncBtn = Array.from(dock?.querySelectorAll('button') || []).find((b) =>
          (b.textContent || '').includes('更新原型')
        );
        syncBtn?.click();
      })()`);
      const afterFastStream = await waitFor(
        'Project C 18-line fast stream finished pinned to bottom (distFromBottom <= 1)',
        async () => {
          const m = await readChatScrollMetrics();
          return m && m.turnCount >= 74 && m.distFromBottom <= 1 ? m : null;
        },
        8000
      );
      assert.ok(afterFastStream.distFromBottom <= 1);
      const capturedPrompt = await cdp.eval<string>(
        `String((window.__capturedAgentStreamBody && window.__capturedAgentStreamBody.prompt) || '')`
      );
      assert.equal(
        capturedPrompt.includes('index.html') &&
          capturedPrompt.includes('pricing.html') &&
          capturedPrompt.includes('checkout.html') &&
          capturedPrompt.includes('settings.html'),
        true,
        `Expected handleSyncPrototypeFromSketch prompt to include all 4 hydrated files, got "${capturedPrompt}"`
      );

      // Test macOS 16px right-edge overlay scrollbar thumb pointerdown (clientX = rect.right - 8, target === el)
      const overlayScrollbarCancelled = await cdp.eval<boolean>(`(async () => {
        const el = document.querySelector('[data-hidesign-chat-scroll="true"]');
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));
        await new Promise((r) => requestAnimationFrame(r));
        const btn = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('回到底部')
        );
        btn?.click();
        await new Promise((r) => setTimeout(r, 45));
        const rect = el.getBoundingClientRect();
        el.dispatchEvent(new PointerEvent('pointerdown', {
          clientX: rect.right - 8,
          clientY: rect.top + 120,
          bubbles: true,
        }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 180));
        return (el.scrollHeight - el.scrollTop - el.clientHeight) > 150;
      })()`);
      assert.equal(
        overlayScrollbarCancelled,
        true,
        'Pointerdown on 16px macOS overlay scrollbar thumb zone (rect.right - 8) must cancel smooth flight'
      );

      // ======================================================================
      // PATH 12: Attack Review Case #3 — Cold-Iframe Comment Jump from Stage 1
      //          (`idea`) on a <768px Mobile Viewport (390x844)!
      //          (mobilePane: 'chat' -> 'canvas', stage: 'idea' -> 'prototype',
      //           cold pricing.html srcDoc load -> 2200px footer anchor scroll!)
      // ======================================================================
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await cdp.send('Page.navigate', { url: `${baseUrl}/p/${projBId}?pane=chat` });
      await waitFor('Mobile Stage 1 Project B loaded on Chat tab', async () => {
        const hydrated = await cdp!.eval<boolean>(`Boolean(window.__odEarlyHydrated)`);
        if (!hydrated) return null;
        const m = await readChatScrollMetrics();
        return m && m.turnCount === 72 && m.clientHeight > 200 ? m : null;
      });
      // Switch to mobile Canvas tab so top Stage 1 header "分享" button is clickable, open ShareHandoffModal,
      // switch back to mobile Chat tab behind modal (or trigger jump from Stage 1 where ZERO Stage 3 iframes exist!)
      await cdp.eval(`(() => {
        window.__mobileColdAnchorSnapshot = null;
        window.addEventListener('message', (e) => {
          const d = e.data;
          if (d && d.type === 'HIDESIGN_ANCHOR_SNAPSHOTS' && d.filePath === 'pricing.html' && Array.isArray(d.snapshots)) {
            const faq = d.snapshots.find((s) => s && s.elementId === 'od-el-deep-faq');
            if (faq && faq.position && d.viewport) {
              window.__mobileColdAnchorSnapshot = {
                anchorY: faq.position.y,
                viewportHeight: d.viewport.height,
              };
            }
          }
        });
        const canvasTab = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.textContent || '').trim() === '画布'
        );
        canvasTab?.click();
      })()`);
      await sleep(100);
      // Confirm ZERO prototype iframes exist while on Stage 1 ('idea')!
      const preJumpIframeCount = await cdp.eval<number>(
        `document.querySelectorAll('iframe').length`
      );
      assert.equal(preJumpIframeCount, 0, 'Stage 1 must have zero mounted prototype iframes before cold jump');

      await cdp.eval(`(() => {
        const shareBtn = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.textContent || '').includes('分享')
        );
        shareBtn?.click();
      })()`);
      await waitFor('ShareHandoffModal opened on mobile Stage 1', () =>
        cdp!.eval<boolean>(`Boolean(document.body && (document.body.innerText || '').includes('画布与访客批注'))`)
      );
      await cdp.eval(`(() => {
        const jumpBtn = Array.from(document.querySelectorAll('button')).find(
          (b) => (b.textContent || '').trim() === '跳转'
        );
        jumpBtn?.click();
      })()`);

      const mobileColdJumpCheck = await waitFor(
        'Mobile cold-iframe jump from Stage 1 -> Stage 3 pricing.html scrolled 2200px footer into viewport',
        () =>
          cdp!.eval<{ anchorY: number; viewportHeight: number; hostScrollY: number } | null>(`(() => {
            const snap = window.__mobileColdAnchorSnapshot;
            if (!snap) return null;
            if (snap.anchorY < 20 || snap.anchorY > snap.viewportHeight - 30) return null;
            return {
              anchorY: snap.anchorY,
              viewportHeight: snap.viewportHeight,
              hostScrollY: window.scrollY || 0,
            };
          })()`),
        6000
      );
      assert.ok(
        mobileColdJumpCheck.anchorY >= 20 &&
          mobileColdJumpCheck.anchorY <= mobileColdJumpCheck.viewportHeight - 30,
        `Cold-iframe jump from Stage 1 on mobile must scroll 2200px footer into viewport, got ${JSON.stringify(mobileColdJumpCheck)}`
      );
      assert.equal(mobileColdJumpCheck.hostScrollY, 0);
    } finally {
      cdp?.close();
      if (chromeProc) {
        try {
          chromeProc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      if (serverProc) {
        try {
          serverProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => imgServer.close(() => resolve()));
      await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(chromeProfileDir, { recursive: true, force: true }).catch(() => {});
    }
  }
);
