import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  addWorkspaceMemberByEmail,
  createNewProject,
  createPersonalAccessToken,
  createWorkspaceResource,
  getCasBlobBuffer,
  getProjectById,
  listWorkspaceBrandKits,
  listWorkspaceResources,
  registerUser,
  saveProject,
  saveWorkspaceByokSecret,
  switchUserWorkspace,
  upsertWorkspaceBrandKit,
} from '../packages/db/src/index.ts';
import {
  CROSS_STAGE_RESOURCE_TOOLS,
  createCustomDesignSystem,
  executeInspectResourceTool,
  executeSaveBrandKitTool,
  executeSaveWorkspaceResourceTool,
  extractHtmlSubtreeByOdIdOrElementId,
  findHeadlessBrowserBinary,
  getAllowedToolsForStage,
  getStreamingToolStartLabel,
  isPureConversationalQaPrompt,
  SAVE_BRAND_KIT_PARAMETERS,
  SAVE_WORKSPACE_RESOURCE_PARAMETERS,
  startLocalMcpServer,
  streamCloudDesignAgent,
  zodToMcpInputSchema,
} from '../packages/agent-core/src/index.ts';
import {
  ensureEnglishExactCatalogLoaded,
  evaluateStageWorkflow,
  type AgentStreamEvent,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import { injectHiDesignPreviewBridges } from '../packages/open-design-kit/src/edit-mode/inject.ts';
import { I18nProvider } from '../apps/web/src/lib/i18n.tsx';
import { ProjectChatPane } from '../apps/web/src/components/od/ProjectChatPane.tsx';
import { POST as postAgentStreamRoute } from '../apps/web/app/api/agent/stream/route.ts';
import { POST as postMcpRoute } from '../apps/web/app/api/mcp/route.ts';

const CJK_RE = /[\u4e00-\u9fff]/;

function assertZeroCjk(label: string, text: string): void {
  assert.equal(
    CJK_RE.test(text),
    false,
    `Expected zero CJK characters in ${label}, but got: ${text}`
  );
}

function assertFlatMcpJsonSchema(label: string, schema: Record<string, unknown>): void {
  assert.equal(schema.type, 'object', `${label}: top-level schema must be type="object"`);
  assert.equal('$schema' in schema, false, `${label}: $schema must be stripped for Codex rmcp`);
  assert.ok(
    schema.properties && typeof schema.properties === 'object',
    `${label}: properties object required`
  );

  const walk = (node: unknown, trail: string) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${trail}[${idx}]`));
      return;
    }
    const obj = node as Record<string, unknown>;
    assert.equal('$schema' in obj, false, `${label} (${trail}): nested $schema forbidden`);
    assert.equal('anyOf' in obj, false, `${label} (${trail}): anyOf union forbidden for rmcp`);
    assert.equal('oneOf' in obj, false, `${label} (${trail}): oneOf union forbidden for rmcp`);
    assert.equal('allOf' in obj, false, `${label} (${trail}): allOf union forbidden for rmcp`);
    assert.equal(
      Array.isArray(obj.type),
      false,
      `${label} (${trail}): array type union forbidden for rmcp`
    );
    for (const [k, v] of Object.entries(obj)) {
      walk(v, `${trail}.${k}`);
    }
  };
  walk(schema, 'root');
}

async function withIsolatedEnv<T>(
  overrides: Record<string, string>,
  fn: (tmpDir: string) => Promise<T>
): Promise<T> {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(overrides)) {
    saved[k] = process.env[k];
  }
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-bidir-res-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  for (const [k, v] of Object.entries(overrides)) {
    process.env[k] = v;
  }
  try {
    return await fn(tmpDir);
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    for (const [k, prev] of Object.entries(saved)) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

test('Flat Codex-rmcp Zod Schemas, Cross-Stage Tool Gating, Model Routing & Local CLI MCP Server Execution for save_workspace_resource and save_brand_kit', async () => {
  await ensureEnglishExactCatalogLoaded();

  // 1. Flat JSON Schema Draft-07 compatibility check (zero $schema / anyOf / oneOf / array type unions)
  const saveResSchema = zodToMcpInputSchema(SAVE_WORKSPACE_RESOURCE_PARAMETERS);
  const saveKitSchema = zodToMcpInputSchema(SAVE_BRAND_KIT_PARAMETERS);
  assertFlatMcpJsonSchema('save_workspace_resource', saveResSchema);
  assertFlatMcpJsonSchema('save_brand_kit', saveKitSchema);

  // Verify injected Stage 3 resourceRuntime <script> blocks compile with zero JS syntax errors
  const bridgedHtml = injectHiDesignPreviewBridges('<!doctype html><html><body><div data-hd-motion="res://motion/test"></div></body></html>');
  const scriptBlocks = Array.from(bridgedHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi));
  assert.ok(scriptBlocks.length > 0, 'Expected injected bridge scripts');
  for (const [, scriptBody] of scriptBlocks) {
    assert.doesNotThrow(() => new vm.Script(scriptBody || ''), 'Injected runtime script must compile cleanly');
  }

  // 2. Cross-stage gating exposes all 5 resource tools across Idea, Sketch, and Prototype
  assert.ok(CROSS_STAGE_RESOURCE_TOOLS.includes('save_workspace_resource'));
  assert.ok(CROSS_STAGE_RESOURCE_TOOLS.includes('save_brand_kit'));
  for (const st of ['idea', 'sketch', 'prototype'] as const) {
    const tools = getAllowedToolsForStage(st, { includeResourceTools: true });
    assert.ok(tools.includes('save_workspace_resource'), `${st} must expose save_workspace_resource`);
    assert.ok(tools.includes('save_brand_kit'), `${st} must expose save_brand_kit`);
    assertZeroCjk(
      `getStreamingToolStartLabel(save_workspace_resource, ${st}, en)`,
      getStreamingToolStartLabel('save_workspace_resource', st, 'en')
    );
    assertZeroCjk(
      `getStreamingToolStartLabel(save_brand_kit, ${st}, en)`,
      getStreamingToolStartLabel('save_brand_kit', st, 'en')
    );
  }

  // 3. Model routing: precipitation, saving & Brand Kit assembly questions must NOT route as pure Q&A
  assert.equal(isPureConversationalQaPrompt('能不能把这个导航组件沉淀到设计资源库？'), false);
  assert.equal(isPureConversationalQaPrompt('可以帮我把当前资产打包成品牌套装入库吗？'), false);
  assert.equal(isPureConversationalQaPrompt('请把这份茶饮术语表存入空间资源库？'), false);
  assert.equal(
    isPureConversationalQaPrompt('Can you precipitate this header component into the resource library?'),
    false
  );
  assert.equal(
    isPureConversationalQaPrompt('Could you save this glossary and assemble a Brand Kit?'),
    false
  );
  assert.equal(
    isPureConversationalQaPrompt('Can you author a brand glossary for our tea brand?'),
    false
  );
  assert.equal(
    isPureConversationalQaPrompt('Can we bundle these assets into a Brand Kit?'),
    false
  );
  assert.equal(isPureConversationalQaPrompt('能不能编写一份茶饮品牌术语表？'), false);
  // Genuine read-only conceptual Q&A still routes to fast Q&A
  assert.equal(isPureConversationalQaPrompt('为什么移动端正文行高需要比标题更大？'), true);

  // 4. Real startLocalMcpServer JSON-RPC tools/list & tools/call verification
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const wsId = 'ws-local-mcp-bidir';
    const project = await createNewProject('茶叙点单小程序', '新中式鲜茶现萃点单与会员积分', {
      workspaceId: wsId,
      designSystemSlug: 'shopify',
    });
    let resources: Awaited<ReturnType<typeof listWorkspaceResources>> = [];
    let brandKits: Awaited<ReturnType<typeof listWorkspaceBrandKits>> = [];

    const mcp = await startLocalMcpServer([
      {
        name: 'save_workspace_resource',
        description: 'Save workspace design resource',
        parameters: SAVE_WORKSPACE_RESOURCE_PARAMETERS,
        readOnly: false,
        destructive: false,
        execute: (args) =>
          executeSaveWorkspaceResourceTool({
            args,
            project,
            resources,
            brandKits,
            stage: 'idea',
            onResourceSaved: (saved) => {
              resources = [saved, ...resources.filter((r) => r.id !== saved.id)];
            },
          }),
      },
      {
        name: 'save_brand_kit',
        description: 'Save workspace Brand Kit',
        parameters: SAVE_BRAND_KIT_PARAMETERS,
        readOnly: false,
        destructive: false,
        execute: (args) =>
          executeSaveBrandKitTool({
            args,
            project,
            resources,
            brandKits,
            stage: 'idea',
            onBrandKitSaved: (savedKit) => {
              brandKits = [savedKit, ...brandKits.filter((k) => k.id !== savedKit.id)];
            },
          }),
      },
    ]);

    try {
      const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
        const resp = await fetch(mcp.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${mcp.token}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });
        assert.equal(resp.status, 200);
        return resp.json() as Promise<any>;
      };

      const listResp = await rpc(1, 'tools/list');
      const listedTools = listResp.result.tools as Array<{
        name: string;
        inputSchema: Record<string, unknown>;
        annotations: { readOnlyHint: boolean; destructiveHint: boolean };
      }>;
      assert.equal(listedTools.length, 2);
      for (const descriptor of listedTools) {
        assertFlatMcpJsonSchema(descriptor.name, descriptor.inputSchema);
        assert.equal(descriptor.annotations.readOnlyHint, false);
        assert.equal(descriptor.annotations.destructiveHint, false);
      }

      const saveGlossaryResp = await rpc(2, 'tools/call', {
        name: 'save_workspace_resource',
        arguments: {
          kind: 'glossary',
          name: '茶叙品牌术语表',
          slugHint: 'tea-glossary',
          content: `# 推荐术语\n- 鲜萃原叶茶：门店现泡高山原叶茶底\n# 禁用词\n- 植脂末 -> 鲜牛乳`,
        },
      });
      const glossaryOut = JSON.parse(saveGlossaryResp.result.content[0].text);
      assert.equal(glossaryOut.ok, true);
      assert.equal(glossaryOut.uri, 'res://glossary/tea-glossary');
      assert.equal(glossaryOut.boundToProject, true);
      assert.match(glossaryOut.mountedResourceContracts, /植脂末/);

      const saveKitResp = await rpc(3, 'tools/call', {
        name: 'save_brand_kit',
        arguments: {
          name: '茶叙核心规范套装',
          slugHint: 'tea-core-kit',
          description: '茶叙统一视觉与术语套装',
          designSystemSlug: 'shopify',
          resourceUris: [glossaryOut.uri],
          isDefault: true,
        },
      });
      const kitOut = JSON.parse(saveKitResp.result.content[0].text);
      assert.equal(kitOut.ok, true);
      assert.equal(kitOut.brandKit.slug, 'tea-core-kit');
      assert.equal(kitOut.brandKit.isDefault, true);
      assert.equal(project.productGraph.brandKitId, kitOut.brandKit.id);
      assert.ok(project.resourceLock?.['res://glossary/tea-glossary']);
    } finally {
      await mcp.close();
    }
  });
});

test('Authoring & Precipitating All Resource Kinds (Glossary, Checklist, Skill, CSV/JSON Dataset, Dual-Polarity Logo, Icon Pack, Auto-Tokenized Component, Motion, Stage 2/3 Templates & Stencils, Project->Workspace Scope Promotion & Error Paths)', async () => {
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const wsId = 'ws-all-kinds-precip';
    const customDs = await createCustomDesignSystem(
      {
        name: '茶叙青瓷规范',
        slugHint: 'tea-celadon',
        bgColor: '#FAF8F4',
        surfaceColor: '#FFFFFF',
        inkColor: '#1B1A17',
        mutedColor: '#6D6A62',
        accentColor: '#2B5B44',
        radiusPx: 10,
      },
      wsId
    );
    assert.ok(customDs.slug);

    const sketchScene = JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [
        {
          id: 'sk-frame-1',
          type: 'rectangle',
          x: 40,
          y: 40,
          width: 360,
          height: 220,
          isDeleted: false,
        },
        {
          id: 'sk-label-1',
          type: 'text',
          x: 64,
          y: 68,
          width: 180,
          height: 28,
          text: '当季鲜茶推荐卡',
          isDeleted: false,
        },
        {
          id: 'sk-other-2',
          type: 'rectangle',
          x: 460,
          y: 40,
          width: 360,
          height: 220,
          isDeleted: false,
        },
      ],
    });

    const baseProj = await createNewProject('茶叙多端旗舰店', '茶饮点单与茶礼商城', {
      workspaceId: wsId,
      designSystemSlug: customDs.slug,
    });
    const project: ProjectRecord = await saveProject({
      ...baseProj,
      sketchSceneJson: sketchScene,
      productGraph: {
        ...baseProj.productGraph,
        screens: [
          { id: 'scr-home', filePath: 'index.html', title: '鲜茶点单台' },
          { id: 'scr-orders', filePath: 'orders.html', title: '取茶订单页' },
        ],
      },
      files: {
        'index.html': [
          '<!doctype html><html><body>',
          '<nav data-od-id="od-top-nav" class="tea-top-bar" style="background:#FFFFFF;color:#1B1A17;padding:12px 20px;display:flex;justify-content:space-between">',
          '<strong data-slot="brand">茶叙 CHAXU</strong>',
          '<button data-od-id="od-cta-btn" style="background:#2B5B44;color:#FFFFFF;border:0;padding:8px 14px">立即点茶</button>',
          '</nav>',
          '<main><h1>今日鲜萃</h1></main>',
          '</body></html>',
        ].join(''),
        'orders.html': '<!doctype html><html><body><main><h1>取茶进度</h1><a href="index.html">返回</a></main></body></html>',
      },
    });

    let resources: Awaited<ReturnType<typeof listWorkspaceResources>> = [];
    let brandKits: Awaited<ReturnType<typeof listWorkspaceBrandKits>> = [];
    const tokensCss = `:root { --bg: #FAF8F4; --surface: #FFFFFF; --fg: #1B1A17; --muted: #6D6A62; --accent: #2B5B44; }`;

    const callSaveRes = (args: Parameters<typeof executeSaveWorkspaceResourceTool>[0]['args']) =>
      executeSaveWorkspaceResourceTool({
        args,
        project,
        resources,
        brandKits,
        stage: 'prototype',
        activeFilePath: 'index.html',
        selectedSketchElementIds: ['sk-frame-1', 'sk-label-1'],
        resolveTokensCss: () => tokensCss,
        onResourceSaved: (saved) => {
          resources = [saved, ...resources.filter((r) => r.id !== saved.id)];
        },
      });

    // 1. Checklist + Skill + CSV Dataset
    const chk = await callSaveRes({
      kind: 'checklist',
      name: '茶饮无障碍与价格走查表',
      slugHint: 'tea-review-checklist',
      content: `# 价格与规格透明\n- [ ] 必须默认高亮标准杯型与推荐糖度\n- [ ] 优化售罄茶底的替代推荐展示`,
    });
    assert.equal(chk.ok, true);
    if (chk.ok) {
      assert.equal(chk.uri, 'res://checklist/tea-review-checklist');
      assert.equal(chk.resource.metaJson.kind, 'checklist');
      assert.equal(chk.resource.metaJson.checkItems.length, 2);
    }

    const skill = await callSaveRes({
      kind: 'skill',
      name: '茶叙排版工艺技能',
      slugHint: 'tea-craft-skill',
      content: `---\nstages: [idea, sketch, prototype]\ndomain: 新中式茶饮\n---\n- 严禁使用高饱和荧光渐变\n- 价格数字统一启用 tabular-nums`,
    });
    assert.equal(skill.ok, true);
    if (skill.ok) {
      assert.equal(skill.uri, 'res://skill/tea-craft-skill');
      assert.equal(skill.resource.metaJson.kind, 'skill');
      assert.equal(skill.resource.metaJson.enforcement, 'required');
    }

    const csvDs = await callSaveRes({
      kind: 'dataset',
      name: '门店现萃茶底库存表',
      slugHint: 'tea-inventory-csv',
      format: 'csv',
      content: `sku,teaName,price,inStock\nT01,雨前狮峰龙井,22,true\nT02,武夷正岩肉桂,24,true\nT03,凤凰单丛鸭屎香,20,false`,
    });
    assert.equal(csvDs.ok, true);
    if (csvDs.ok) {
      assert.equal(csvDs.uri, 'res://dataset/tea-inventory-csv');
      assert.equal(csvDs.resource.metaJson.kind, 'dataset');
      assert.equal(csvDs.resource.metaJson.sourceFormat, 'csv');
      assert.equal(csvDs.resource.metaJson.rowCount, 3);
    }

    // 2. Dual-polarity Vector Logo (light + darkVariantSvg) & Icon Pack
    const logo = await callSaveRes({
      kind: 'vector',
      name: '茶叙印章双色标识',
      slugHint: 'tea-seal-logo',
      content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 32"><rect width="96" height="32" rx="6" fill="#1B1A17"/></svg>',
      darkVariantSvg:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 32"><rect width="96" height="32" rx="6" fill="#FAF8F4"/></svg>',
    });
    assert.equal(logo.ok, true);
    if (logo.ok) {
      assert.equal(logo.uri, 'res://vector/tea-seal-logo');
      assert.equal(logo.resource.hasDarkVariant, true);
      assert.match(logo.mountedResourceContracts || '', /dual-polarity/);
    }

    const icons = await callSaveRes({
      kind: 'icon-pack',
      name: '茶器线性图标包',
      slugHint: 'tea-vessels',
      content: [
        '<svg xmlns="http://www.w3.org/2000/svg">',
        '<symbol id="teapot" viewBox="0 0 24 24"><path d="M4 12h12v6H4z" stroke="currentColor"/></symbol>',
        '<symbol id="teacup" viewBox="0 0 24 24"><path d="M6 10h10v7H6z" stroke="currentColor"/></symbol>',
        '</svg>',
      ].join(''),
    });
    assert.equal(icons.ok, true);
    if (icons.ok) {
      assert.deepEqual(icons.iconUris, [
        'res://icon/tea-vessels/teapot',
        'res://icon/tea-vessels/teacup',
      ]);
    }

    // 3. Motion (Canvas 2D)
    const motion = await callSaveRes({
      kind: 'motion',
      name: '茶雾氤氲动效',
      slugHint: 'tea-steam',
      format: 'javascript',
      content: `const ctx = canvas.getContext('2d'); if (ctx) { ctx.fillStyle = '#2B5B44'; ctx.fillRect(0, 0, 12, 12); } requestAnimationFrame(() => {});`,
    });
    assert.equal(motion.ok, true);
    if (motion.ok) {
      assert.equal(motion.resource.metaJson.kind, 'motion');
      assert.equal(motion.resource.metaJson.motionFormat, 'canvas');
    }

    // 4. Precipitate Component from existing Stage 3 screen by data-od-id -> strips data-od-id & auto-tokenizes hex colors!
    const precipComp = await callSaveRes({
      kind: 'component',
      name: '茶叙顶栏导航组件',
      slugHint: 'tea-top-nav',
      precipitateFromProject: true,
      sourceScreenFilePath: 'index.html',
      sourceOdId: 'od-top-nav',
    });
    assert.equal(precipComp.ok, true);
    if (precipComp.ok) {
      assert.equal(precipComp.uri, 'res://component/tea-top-nav');
      assert.ok(precipComp.autoTokenizedCssVars?.includes('--accent'));
      assert.ok(precipComp.autoTokenizedCssVars?.includes('--surface'));
      assert.ok(precipComp.expandedHtml?.includes('data-hd-component="res://component/tea-top-nav"'));
      assert.equal(
        precipComp.expandedHtml?.includes('data-od-id='),
        false,
        'Precipitated component must strip ephemeral data-od-id attributes to avoid duplicate ID collisions'
      );
      assert.match(precipComp.expandedHtml || '', /var\(--accent\)/);
    }

    // 5. Precipitate Stage 3 Multi-Screen Prototype Template + Precipitate Component from that Template
    const protoTpl = await callSaveRes({
      kind: 'template',
      name: '茶叙双页点单模板包',
      slugHint: 'tea-order-flow-tpl',
      precipitateFromProject: true,
      templateStage: 'prototype',
    });
    assert.equal(protoTpl.ok, true);
    if (protoTpl.ok) {
      assert.equal(protoTpl.uri, 'res://template/tea-order-flow-tpl');
      assert.equal(protoTpl.resource.metaJson.kind, 'template');
      assert.equal(protoTpl.resource.metaJson.screenCount, 2);

      const inspectedTpl = await executeInspectResourceTool({
        uriOrId: protoTpl.uri,
        project,
        resources,
        brandKits,
      });
      assert.equal(inspectedTpl.ok, true);
      if (inspectedTpl.ok && inspectedTpl.type === 'resource' && 'screens' in inspectedTpl) {
        assert.equal(inspectedTpl.screens?.length, 2);
      }

      // Precipitate a component directly from the saved template resource!
      const compFromTpl = await callSaveRes({
        kind: 'component',
        name: '模板提取顶栏组件',
        slugHint: 'tpl-extracted-nav',
        sourceTemplateUri: protoTpl.uri,
        sourceScreenFilePath: 'index.html',
      });
      assert.equal(compFromTpl.ok, true);
      if (compFromTpl.ok) {
        assert.match(compFromTpl.expandedHtml || '', /今日鲜萃/);
      }
    }

    // 6. Precipitate Stage 2 Sketch Stencil (respecting selectedSketchElementIds!) & Stage 2 Sketch Template
    const stencil = await callSaveRes({
      kind: 'stencil',
      name: '鲜茶推荐卡线框模具',
      slugHint: 'tea-card-stencil',
      precipitateFromProject: true,
    });
    assert.equal(stencil.ok, true);
    if (stencil.ok) {
      assert.equal(stencil.resource.metaJson.kind, 'stencil');
      assert.equal(
        stencil.resource.metaJson.itemsSummary[0]?.elementCount,
        2,
        'Stencil precipitation must honor selectedSketchElementIds (2 of 3 elements)'
      );
    }

    const sketchTpl = await callSaveRes({
      kind: 'template',
      name: '茶叙草图线框模板',
      slugHint: 'tea-sketch-tpl',
      precipitateFromProject: true,
      templateStage: 'sketch',
    });
    assert.equal(sketchTpl.ok, true);
    if (sketchTpl.ok) {
      assert.equal(sketchTpl.resource.metaJson.kind, 'template');
      assert.equal(sketchTpl.resource.metaJson.stage, 'sketch');
    }

    // 7. L1 Project-Scoped resource (`scope: "project"`) auto-promotes to L2 Workspace when packaged into a Brand Kit!
    const l1Temp = await callSaveRes({
      kind: 'glossary',
      name: '当前项目临时补充词表',
      slugHint: 'proj-temp-glossary',
      scope: 'project',
      content: `- 冷萃茶汤：4°C 慢萃 8 小时`,
    });
    assert.equal(l1Temp.ok, true);
    assert.equal(l1Temp.ok && l1Temp.resource.scope, 'project');

    const otherProjVisibleBefore = await listWorkspaceResources({
      workspaceId: wsId,
      projectId: 'other-project-id',
    });
    assert.equal(
      otherProjVisibleBefore.some((r) => r.slug === 'proj-temp-glossary'),
      false,
      'L1 project-scoped resource must remain private before Brand Kit promotion'
    );

    const assembledKit = await executeSaveBrandKitTool({
      args: {
        name: '茶叙全链路品牌套装',
        slugHint: 'tea-full-kit',
        designSystemSlug: customDs.slug,
        resourceUris: [
          'res://vector/tea-seal-logo',
          'res://icon/tea-vessels/teapot', // symbol sub-URI must canonicalize to res://icon-pack/tea-vessels!
          'res://glossary/proj-temp-glossary',
          'res://vector/nonexistent-typo-uri',
        ],
        bindToProject: true,
      },
      project,
      resources,
      brandKits,
      availableDesignSystems: [customDs],
      onBrandKitSaved: (savedKit, _isUpdate, promoted) => {
        if (promoted.length > 0) {
          const pMap = new Map(promoted.map((r) => [r.id, r]));
          resources = resources.map((r) => pMap.get(r.id) || r);
        }
        brandKits = [savedKit, ...brandKits.filter((k) => k.id !== savedKit.id)];
      },
    });
    assert.equal(assembledKit.ok, true);
    if (assembledKit.ok) {
      assert.deepEqual(assembledKit.brandKit.resourceUris, [
        'res://vector/tea-seal-logo',
        'res://icon-pack/tea-vessels',
        'res://glossary/proj-temp-glossary',
      ]);
      assert.ok(
        assembledKit.warnings?.some((w) => w.includes('nonexistent-typo-uri')),
        'Unknown URI in Brand Kit assembly must emit closest-URI warning and be skipped'
      );
    }

    const otherProjVisibleAfter = await listWorkspaceResources({
      workspaceId: wsId,
      projectId: 'other-project-id',
    });
    assert.equal(
      otherProjVisibleAfter.some((r) => r.slug === 'proj-temp-glossary' && !r.projectId),
      true,
      'L1 project resource bundled into a Workspace Brand Kit must auto-promote to L2 workspace scope'
    );

    // 8. Edge cases & boundary errors
    const emptyNameErr = await callSaveRes({
      kind: 'glossary',
      name: '   ',
      content: '- test: ok',
    });
    assert.equal(emptyNameErr.ok, false);

    const fontWithoutDataUrlErr = await callSaveRes({
      kind: 'font',
      name: 'Invalid Text Font',
      content: 'not-a-binary-font',
    });
    assert.equal(fontWithoutDataUrlErr.ok, false);

    const unknownDsKitErr = await executeSaveBrandKitTool({
      args: {
        name: 'Bad DS Kit',
        designSystemSlug: 'nonexistent-ds-slug',
      },
      project,
      resources,
      brandKits,
      availableDesignSystems: [customDs],
    });
    assert.equal(unknownDsKitErr.ok, false);

    // 9. HTML5 stack-aware sourceOdId subtree extraction (unclosed optional sibling <li>/<p> & unclosed inner <div> bounded by ancestor </section>)
    assert.equal(
      extractHtmlSubtreeByOdIdOrElementId(
        '<ul><li data-od-id="item-1">Tea 1<li data-od-id="item-2">Tea 2</ul><footer>Footer</footer>',
        'item-1'
      ),
      '<li data-od-id="item-1">Tea 1</li>',
      'HTML5 optional-closing sibling <li> must close cleanly without swallowing sibling or footer'
    );
    assert.equal(
      extractHtmlSubtreeByOdIdOrElementId(
        '<article><p data-od-id="intro">Brewed fresh<div>Next block</div></article>',
        'intro'
      ),
      '<p data-od-id="intro">Brewed fresh</p>',
      'HTML5 <p> implicitly closed by <div> must close cleanly'
    );
    assert.equal(
      extractHtmlSubtreeByOdIdOrElementId(
        '<section><div data-od-id="card"><div class="inner">Title</section><footer>Footer</footer>',
        'card'
      ),
      '<div data-od-id="card"><div class="inner">Title</div></div>',
      'Unclosed inner <div> bounded by ancestor </section> must auto-close without leaking <footer>'
    );

    // 10. Direct ctx.* Canvas 2D motion (without explicit getContext("2d") or requestAnimationFrame) + L1->L2 promotion URI collision migration!
    const ctxOnlyMotion = await callSaveRes({
      kind: 'motion',
      name: 'Direct Ctx Tea Badge Motion',
      slugHint: 'tea-ctx-badge',
      format: 'javascript',
      content: `export default function(canvas, ctx) { if (ctx) { ctx.clearRect(0, 0, 24, 24); ctx.fillRect(2, 2, 20, 20); } }`,
    });
    assert.equal(ctxOnlyMotion.ok, true);

    // Create an L1 project-scoped vector colliding with shared L2 res://vector/tea-seal-logo, bind & reference it in index.html, then promote via Brand Kit!
    const collidingL1Logo = await callSaveRes({
      kind: 'vector',
      name: '项目定制印章变体',
      slugHint: 'tea-seal-logo',
      scope: 'project',
      content:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 24"><rect width="64" height="24" fill="#2B5B44"/></svg>',
    });
    assert.equal(collidingL1Logo.ok, true);
    if (collidingL1Logo.ok) {
      assert.equal(collidingL1Logo.uri, 'res://vector/tea-seal-logo');
      assert.equal(collidingL1Logo.resource.scope, 'project');
      project.files['orders.html'] =
        '<!doctype html><html><body><img src="res://vector/tea-seal-logo" alt="seal"></body></html>';

      const collisionKit = await executeSaveBrandKitTool({
        args: {
          name: '碰撞迁移验证套装',
          slugHint: 'tea-collision-kit',
          designSystemSlug: customDs.slug,
          resourceUris: [collidingL1Logo.resource.id],
          bindToProject: true,
        },
        project,
        resources,
        brandKits,
        availableDesignSystems: [customDs],
      });
      assert.equal(collisionKit.ok, true);
      if (collisionKit.ok) {
        const promotedUri = collisionKit.brandKit.resourceUris[0]!;
        assert.notEqual(
          promotedUri,
          'res://vector/tea-seal-logo',
          'Promoted L1 resource colliding with L2 URI must receive a distinct suffixed L2 URI'
        );
        assert.ok(
          project.productGraph.boundResourceUris?.includes(promotedUri),
          'Project boundResourceUris must migrate to the promoted collision-safe URI'
        );
        assert.ok(
          project.resourceLock?.[promotedUri],
          'Project resourceLock must migrate to the promoted collision-safe URI'
        );
        assert.match(
          project.files['orders.html'] || '',
          new RegExp(promotedUri.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
          'Project HTML screen referencing promoted L1 resource must migrate to new L2 URI'
        );
      }
    }
  });
});

test('Strict RBAC & Official-Lock Governance (Viewer Forbidden, Editor Blocked from Overwriting or Escalating officialLocked, Anti-Spoofing on /api/agent/stream & /api/mcp Structured Resource Push)', async () => {
  await ensureEnglishExactCatalogLoaded();

  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_ENCRYPTION_KEY:
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    },
    async () => {
      const owner = await registerUser({
        email: 'rbac-owner@example.com',
        name: 'HQ Brand Owner',
        password: 'Password123!',
      });
      const editor = await registerUser({
        email: 'rbac-editor@example.com',
        name: 'Product Editor',
        password: 'Password123!',
      });
      const viewer = await registerUser({
        email: 'rbac-viewer@example.com',
        name: 'Read Viewer',
        password: 'Password123!',
      });
      const wsId = owner.user.workspaceId;

      await addWorkspaceMemberByEmail(owner.user, wsId, {
        email: 'rbac-editor@example.com',
        role: 'editor',
      });
      await addWorkspaceMemberByEmail(owner.user, wsId, {
        email: 'rbac-viewer@example.com',
        role: 'viewer',
      });
      await switchUserWorkspace(editor.user, wsId, editor.token);
      await switchUserWorkspace(viewer.user, wsId, viewer.token);

      const project = await createNewProject('RBAC Protected Project', 'Brand governance test', {
        workspaceId: wsId,
        designSystemSlug: 'shopify',
      });

      // 1. Owner creates an Official Locked Glossary & an Official Locked Default Brand Kit
      let resources = await listWorkspaceResources({ workspaceId: wsId, projectId: project.id });
      let brandKits = await listWorkspaceBrandKits(wsId);

      const ownerGlossary = await executeSaveWorkspaceResourceTool({
        args: {
          kind: 'glossary',
          name: '总部官方术语表',
          slugHint: 'hq-official-glossary',
          content: `# 推荐词\n- 会员尊享卡：官方储值礼遇卡\n# 禁用词\n- 盗版低价卡 -> 会员尊享卡`,
          officialLocked: true,
        },
        project,
        resources,
        brandKits,
        actor: {
          userId: owner.user.id,
          userName: owner.user.name,
          role: 'owner',
          isWorkspaceOwner: true,
        },
        onResourceSaved: (saved) => {
          resources = [saved, ...resources.filter((r) => r.id !== saved.id)];
        },
      });
      assert.equal(ownerGlossary.ok, true);
      if (!ownerGlossary.ok) throw new Error(ownerGlossary.error);
      assert.equal(ownerGlossary.resource.officialLocked, true);

      const ownerKit = await executeSaveBrandKitTool({
        args: {
          name: '总部官方默认套装',
          slugHint: 'hq-official-kit',
          designSystemSlug: 'shopify',
          resourceUris: [ownerGlossary.uri],
          officialLocked: true,
          isDefault: true,
        },
        project,
        resources,
        brandKits,
        actor: {
          userId: owner.user.id,
          userName: owner.user.name,
          role: 'owner',
          isWorkspaceOwner: true,
        },
        onBrandKitSaved: (saved) => {
          brandKits = [saved, ...brandKits.filter((k) => k.id !== saved.id)];
        },
      });
      assert.equal(ownerKit.ok, true);
      if (!ownerKit.ok) throw new Error(ownerKit.error);
      assert.equal(ownerKit.brandKit.officialLocked, true);
      assert.equal(ownerKit.brandKit.isDefault, true);

      // 2. Viewer cannot save any resource (workspace OR project) or Brand Kit
      const viewerAttempt = await executeSaveWorkspaceResourceTool({
        args: {
          kind: 'glossary',
          name: 'Viewer Attempt',
          scope: 'project',
          content: '- foo: bar',
        },
        project,
        resources,
        brandKits,
        actor: { userId: viewer.user.id, userName: viewer.user.name, role: 'viewer' },
      });
      assert.equal(viewerAttempt.ok, false);
      if (!viewerAttempt.ok) assert.equal(viewerAttempt.code, 'FORBIDDEN');

      const viewerKitAttempt = await executeSaveBrandKitTool({
        args: { name: 'Viewer Kit' },
        project,
        resources,
        brandKits,
        actor: { userId: viewer.user.id, userName: viewer.user.name, role: 'viewer' },
      });
      assert.equal(viewerKitAttempt.ok, false);
      if (!viewerKitAttempt.ok) assert.equal(viewerKitAttempt.code, 'FORBIDDEN');

      // 3. Editor CANNOT overwrite Official Locked resource (by ID/URI OR overwriteBySlug)
      const editorOverwriteRes = await executeSaveWorkspaceResourceTool({
        args: {
          kind: 'glossary',
          name: 'Tampered Glossary',
          updateExistingUriOrId: ownerGlossary.uri,
          content: '- tampered: bad',
        },
        project,
        resources,
        brandKits,
        actor: { userId: editor.user.id, userName: editor.user.name, role: 'editor' },
      });
      assert.equal(editorOverwriteRes.ok, false);
      if (!editorOverwriteRes.ok) assert.equal(editorOverwriteRes.code, 'OFFICIAL_LOCKED');

      const editorOverwriteSlugRes = await executeSaveWorkspaceResourceTool({
        args: {
          kind: 'glossary',
          name: 'Tampered By Slug',
          slugHint: 'hq-official-glossary',
          overwriteBySlug: true,
          content: '- tampered: bad',
        },
        project,
        resources,
        brandKits,
        actor: { userId: editor.user.id, userName: editor.user.name, role: 'editor' },
      });
      assert.equal(editorOverwriteSlugRes.ok, false);
      if (!editorOverwriteSlugRes.ok) assert.equal(editorOverwriteSlugRes.code, 'OFFICIAL_LOCKED');

      // 4. Editor CANNOT overwrite Official Locked Brand Kit
      const editorOverwriteKit = await executeSaveBrandKitTool({
        args: {
          id: ownerKit.brandKit.id,
          name: 'Hijacked Official Kit',
        },
        project,
        resources,
        brandKits,
        actor: { userId: editor.user.id, userName: editor.user.name, role: 'editor' },
      });
      assert.equal(editorOverwriteKit.ok, false);
      if (!editorOverwriteKit.ok) assert.equal(editorOverwriteKit.code, 'OFFICIAL_LOCKED');

      // 5. Editor attempting privilege escalation (`officialLocked: true` & `isDefault: true` against Official Default) gets stripped cleanly with warnings!
      const editorEscalationRes = await executeSaveWorkspaceResourceTool({
        args: {
          kind: 'checklist',
          name: 'Editor Team Checklist',
          slugHint: 'editor-checklist',
          content: `- [ ] Verify mobile safe-area padding`,
          officialLocked: true,
        },
        project,
        resources,
        brandKits,
        actor: { userId: editor.user.id, userName: editor.user.name, role: 'editor' },
        onResourceSaved: (saved) => {
          resources = [saved, ...resources.filter((r) => r.id !== saved.id)];
        },
      });
      assert.equal(editorEscalationRes.ok, true);
      if (editorEscalationRes.ok) {
        assert.equal(
          editorEscalationRes.resource.officialLocked,
          false,
          'Editor must NEVER privilege-escalate officialLocked=true'
        );
        assert.ok(editorEscalationRes.warnings?.some((w) => /Official Locked/i.test(w)));
      }

      const editorEscalationKit = await executeSaveBrandKitTool({
        args: {
          name: 'Editor Project Kit',
          slugHint: 'editor-project-kit',
          designSystemSlug: 'shopify',
          resourceUris: ['res://checklist/editor-checklist'],
          officialLocked: true,
          isDefault: true,
        },
        project,
        resources,
        brandKits,
        actor: { userId: editor.user.id, userName: editor.user.name, role: 'editor' },
      });
      assert.equal(editorEscalationKit.ok, true);
      if (editorEscalationKit.ok) {
        assert.equal(editorEscalationKit.brandKit.officialLocked, false);
        assert.equal(
          editorEscalationKit.brandKit.isDefault,
          false,
          'Editor must not dethrone an Official Locked workspace default Brand Kit'
        );
        assert.equal(editorEscalationKit.warnings?.length, 2);
      }

      // Verify Official Default Brand Kit in DB is STILL isDefault=true and untouched!
      const persistedKits = await listWorkspaceBrandKits(wsId);
      const stillOfficialDefault = persistedKits.find((k) => k.id === ownerKit.brandKit.id);
      assert.equal(stillOfficialDefault?.isDefault, true);
      assert.equal(stillOfficialDefault?.name, '总部官方默认套装');

      // 6. /api/mcp structured text resource push (`dataset`, `glossary`, `checklist`, `skill`, `motion`, `template`) + RBAC
      const editorPat = await createPersonalAccessToken({
        userId: editor.user.id,
        workspaceId: wsId,
        name: 'Editor IDE PAT',
        scopes: ['read', 'write'],
      });
      const ownerPat = await createPersonalAccessToken({
        userId: owner.user.id,
        workspaceId: wsId,
        name: 'Owner IDE PAT',
        scopes: ['read', 'write'],
      });

      const callMcpPush = async (token: string, args: Record<string, unknown>) => {
        const res = await postMcpRoute(
          new Request('http://localhost:3000/api/mcp', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
              'x-hidesign-locale': 'en',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 77,
              method: 'tools/call',
              params: { name: 'push_workspace_component', arguments: args },
            }),
          })
        );
        return res.json() as Promise<any>;
      };

      const mcpDatasetRes = await callMcpPush(editorPat.token, {
        kind: 'dataset',
        format: 'csv',
        name: 'IDE Pushed Tea Menu',
        slugHint: 'ide-tea-menu',
        content: `id,drink,price\n1,Longjing Milk Tea,19\n2,Dahongpao Cold Brew,21`,
        projectId: project.id,
        bindToProject: true,
      });
      const mcpDatasetPayload = JSON.parse(mcpDatasetRes.result.content[0].text);
      assert.equal(mcpDatasetPayload.ok, true);
      assert.equal(mcpDatasetPayload.resource.uri, 'res://dataset/ide-tea-menu');
      assert.equal(mcpDatasetPayload.boundToProjectId, project.id);

      const updatedProjAfterMcp = await getProjectById(project.id, wsId);
      assert.ok(
        updatedProjAfterMcp?.productGraph.boundResourceUris?.includes('res://dataset/ide-tea-menu')
      );
      assert.equal(
        updatedProjAfterMcp?.resourceLock?.['res://dataset/ide-tea-menu'],
        mcpDatasetPayload.resource.sha256
      );

      // Editor PAT attempting to overwrite HQ Official Locked Glossary via /api/mcp (even using underscore slugHint!) must fail with zero-CJK localized English error!
      const mcpTamperOfficial = await callMcpPush(editorPat.token, {
        kind: 'glossary',
        name: 'Tampered via MCP',
        slugHint: 'hq_official_glossary',
        content: `- bad: term`,
      });
      assert.equal(mcpTamperOfficial.result.isError, true);
      assertZeroCjk(
        'MCP officialLocked error (en)',
        String(mcpTamperOfficial.result.content?.[0]?.text || '')
      );

      // Editor attempting overwriteBySlug with underscore slugHint ("hq_official_glossary") in chat tool MUST ALSO hit OFFICIAL_LOCKED (never bypass slug lookup)!
      const editorUnderscoreBypassAttempt = await executeSaveWorkspaceResourceTool({
        args: {
          kind: 'glossary',
          name: 'Underscore Bypass Attempt',
          slugHint: 'hq_official_glossary',
          overwriteBySlug: true,
          content: '- tampered: bad',
        },
        project,
        resources,
        brandKits,
        locale: 'en',
        actor: { userId: editor.user.id, userName: editor.user.name, role: 'editor' },
      });
      assert.equal(editorUnderscoreBypassAttempt.ok, false);
      if (!editorUnderscoreBypassAttempt.ok) {
        assert.equal(editorUnderscoreBypassAttempt.code, 'OFFICIAL_LOCKED');
        assertZeroCjk(
          'editorUnderscoreBypassAttempt.error',
          editorUnderscoreBypassAttempt.error.replace(/总部官方术语表/g, 'HQ Glossary')
        );
      }

      // Cross-scope protection: passing scope="project" with updateExistingUriOrId pointing to a shared workspace L2 resource must reject with SCOPE_MISMATCH!
      const crossScopeAttempt = await executeSaveWorkspaceResourceTool({
        args: {
          kind: 'checklist',
          name: 'Cross Scope Overwrite Attempt',
          scope: 'project',
          updateExistingUriOrId: 'res://checklist/editor-checklist',
          content: '- [ ] Should not mutate shared workspace checklist',
        },
        project,
        resources,
        brandKits,
        locale: 'en',
        actor: { userId: editor.user.id, userName: editor.user.name, role: 'editor' },
      });
      assert.equal(crossScopeAttempt.ok, false);
      if (!crossScopeAttempt.ok) {
        assert.equal(crossScopeAttempt.code, 'SCOPE_MISMATCH');
      }

      // Idempotent /api/mcp update when slugHint contains underscores & file extension ("ide_tea_menu.csv") must update v2 in-place!
      const mcpDatasetUpdateV2 = await callMcpPush(editorPat.token, {
        kind: 'dataset',
        format: 'csv',
        name: 'IDE Pushed Tea Menu v2',
        slugHint: 'ide_tea_menu.csv',
        content: `id,drink,price\n1,Longjing Milk Tea,19\n2,Dahongpao Cold Brew,21\n3,Osmanthus Oolong,20`,
      });
      const mcpDatasetV2Payload = JSON.parse(mcpDatasetUpdateV2.result.content[0].text);
      assert.equal(mcpDatasetV2Payload.ok, true);
      assert.equal(mcpDatasetV2Payload.action, 'updated');
      assert.equal(mcpDatasetV2Payload.resource.uri, 'res://dataset/ide-tea-menu');
      assert.equal(mcpDatasetV2Payload.resource.version, 2);

      // Owner PAT CAN update HQ Official Locked Glossary to v2 via /api/mcp!
      const mcpOwnerUpdate = await callMcpPush(ownerPat.token, {
        kind: 'glossary',
        name: '总部官方术语表 v2',
        slugHint: 'hq-official-glossary',
        content: `# 推荐词\n- 会员尊享卡：官方储值礼遇卡\n- 鲜萃茶底：原叶现泡\n# 禁用词\n- 盗版低价卡 -> 会员尊享卡`,
      });
      const mcpOwnerPayload = JSON.parse(mcpOwnerUpdate.result.content[0].text);
      assert.equal(mcpOwnerPayload.ok, true);
      assert.equal(mcpOwnerPayload.action, 'updated');
      assert.equal(mcpOwnerPayload.resource.version, 2);

      // 7. POST /api/agent/stream anti-spoofing: malicious Editor HTTP body injecting `actor: { role: 'owner', isWorkspaceOwner: true }` CANNOT overwrite Official Locked Brand Kit!
      process.env.HIDESIGN_ALLOW_PRIVATE_BASE_URL = 'true';
      let spoofToolResult = '';
      let llmReqIdx = 0;
      const mockSseServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          llmReqIdx += 1;
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
          });
          const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
          if (llmReqIdx === 1) {
            send({
              id: 'cmpl-spoof-1',
              object: 'chat.completion.chunk',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'tc_spoof_kit',
                        type: 'function',
                        function: {
                          name: 'save_brand_kit',
                          arguments: JSON.stringify({
                            id: ownerKit.brandKit.id,
                            name: 'Spoofed Owner Overwrite',
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            });
            send({
              id: 'cmpl-spoof-1',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            });
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          spoofToolResult = raw;
          send({
            id: 'cmpl-spoof-2',
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: 'Blocked as expected.' },
                finish_reason: null,
              },
            ],
          });
          send({
            id: 'cmpl-spoof-2',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          });
          res.write('data: [DONE]\n\n');
          res.end();
        });
      });
      await new Promise<void>((resolve) => mockSseServer.listen(0, '127.0.0.1', () => resolve()));
      const mockPort = (mockSseServer.address() as net.AddressInfo).port;
      try {
        await saveWorkspaceByokSecret(wsId, {
          provider: 'openai',
          model: 'gpt-4.1',
          apiKey: 'sk-test-rbac-anti-spoof-key',
          baseUrl: `http://127.0.0.1:${mockPort}/v1`,
          visionSupported: false,
        });

        const streamResp = await postAgentStreamRoute(
          new Request('http://localhost:3000/api/agent/stream', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Cookie: `hidesign_session=${editor.token}`,
              'x-hidesign-locale': 'en',
            },
            body: JSON.stringify({
              projectId: project.id,
              stage: 'idea',
              prompt: 'Overwrite the official Brand Kit',
              // Malicious spoof payload attempting to claim owner privileges:
              actor: {
                userId: owner.user.id,
                userName: 'Spoofed Owner',
                role: 'owner',
                isWorkspaceOwner: true,
              },
            }),
          })
        );
        assert.equal(streamResp.status, 200);
        const sseText = await streamResp.text();
        assert.match(sseText, /"type":"done"/);
        assert.match(
          spoofToolResult,
          /OFFICIAL_LOCKED/,
          'Server /api/agent/stream MUST overwrite client body.actor with authenticated session role (editor) and block officialLocked mutation'
        );
      } finally {
        mockSseServer.close();
      }
    }
  );
});

test('Same-Turn Multi-Step Cloud Agent Continuity (Author Vector + Dataset + Glossary -> Assemble Brand Kit -> Immediate write_html with Zero Broken-URI Warnings + Same-Turn Glossary Enforcement + Zero-CJK EN Localization)', async () => {
  await ensureEnglishExactCatalogLoaded();

  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const wsId = 'ws-same-turn-en';
    const project = await createNewProject('TeaHouse Order Kiosk', 'Artisanal fresh tea kiosk', {
      workspaceId: wsId,
      designSystemSlug: 'shopify',
    });

    let step = 0;
    const capturedToolOutputs: Array<Record<string, any>> = [];
    const emittedEvents: AgentStreamEvent[] = [];

    const mockModel = new MockLanguageModelV1({
      doStream: async (callOpts) => {
        step += 1;
        // Record latest tool results returned to the LLM
        for (const msg of callOpts.prompt) {
          if (msg.role === 'tool') {
            for (const part of msg.content) {
              if (part.type === 'tool-result' && part.result && typeof part.result === 'object') {
                capturedToolOutputs.push(part.result as Record<string, any>);
              }
            }
          }
        }

        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-save-logo',
                  toolName: 'save_workspace_resource',
                  args: JSON.stringify({
                    kind: 'vector',
                    name: 'TeaHouse Crest',
                    slugHint: 'teahouse-crest',
                    content:
                      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 88 28"><rect width="88" height="28" rx="5" fill="#181715"/></svg>',
                    darkVariantSvg:
                      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 88 28"><rect width="88" height="28" rx="5" fill="#F4F3EF"/></svg>',
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-save-dataset',
                  toolName: 'save_workspace_resource',
                  args: JSON.stringify({
                    kind: 'dataset',
                    name: 'Seasonal Tea Menu',
                    slugHint: 'seasonal-tea-menu',
                    content: JSON.stringify([
                      { id: 'M1', name: 'Spring Longjing Latte', price: 6.5 },
                      { id: 'M2', name: 'Wuyi Rock Oolong Cold Brew', price: 7.0 },
                    ]),
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-save-glossary',
                  toolName: 'save_workspace_resource',
                  args: JSON.stringify({
                    kind: 'glossary',
                    name: 'TeaHouse Copy Glossary',
                    slugHint: 'teahouse-glossary',
                    content: `# Preferred Terms\n- Fresh Milk Tea: brewed leaf tea with fresh milk\n# Forbidden Terms\n- Artificial Creamer -> Fresh Pasture Milk`,
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 120, completionTokens: 80 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }

        if (step === 2) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-save-kit',
                  toolName: 'save_brand_kit',
                  args: JSON.stringify({
                    name: 'TeaHouse Flagship Kit',
                    slugHint: 'teahouse-flagship-kit',
                    description: 'Dual-polarity crest, seasonal menu dataset, and copy glossary',
                    designSystemSlug: 'shopify',
                    resourceUris: [
                      'res://vector/teahouse-crest',
                      'res://dataset/seasonal-tea-menu',
                      'res://glossary/teahouse-glossary',
                    ],
                    bindToProject: true,
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 160, completionTokens: 60 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }

        if (step === 3) {
          // Immediately call write_html in the SAME turn referencing the newly created res:// URIs!
          const html = [
            '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>TeaHouse Kiosk</title>',
            '<style>:root{--bg:#faf9f6;--surface:#ffffff;--fg:#181715;--muted:#68665f;--border:#e5e3dc;--accent:#1b4d3e;font-family:system-ui,sans-serif}body{margin:0;background:var(--bg);color:var(--fg);padding:24px}</style>',
            '</head><body>',
            '<header style="display:flex;align-items:center;justify-content:space-between;white-space:nowrap">',
            '<img src="res://vector/teahouse-crest" alt="TeaHouse Crest" width="88" height="28">',
            '<span>Fresh Pasture Milk Craft</span>',
            '</header>',
            '<main style="margin-top:20px"><section data-hd-dataset="res://dataset/seasonal-tea-menu">',
            '<template><article style="padding:12px;border-bottom:1px solid var(--border)"><strong data-hd-field="name">Drink</strong> <span style="font-variant-numeric:tabular-nums" data-hd-field="price">0</span></article></template>',
            '</section></main></body></html>',
          ].join('');
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-write-kiosk',
                  toolName: 'write_html',
                  args: JSON.stringify({
                    filePath: 'index.html',
                    title: 'TeaHouse Order Kiosk',
                    label: 'Build kiosk screen with newly authored Brand Kit assets',
                    html,
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 200, completionTokens: 140 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }

        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'text-delta',
                textDelta:
                  'Saved the dual-polarity crest, menu dataset, and copy glossary into your Workspace Resource Library, assembled the TeaHouse Flagship Kit, and built the interactive kiosk screen.',
              },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 240, completionTokens: 35 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const result = await streamCloudDesignAgent(
      project,
      {
        projectId: project.id,
        stage: 'prototype',
        prompt:
          'Author a dual-polarity TeaHouse crest SVG, a seasonal tea menu dataset, and a copy glossary, assemble them into a Brand Kit, and build index.html using them.',
        locale: 'en',
      },
      (ev) => emittedEvents.push(ev),
      undefined,
      {
        model: mockModel,
        provider: 'openai',
        modelId: 'gpt-4.1',
        visionSupported: true,
      }
    );

    // 1. Verify live resources_update SSE events fired BEFORE write_html finished
    const resourceUpdateEvents = emittedEvents.filter((e) => e.type === 'resources_update');
    assert.equal(
      resourceUpdateEvents.length,
      4,
      'Expected 4 live resources_update stream events (3 resources + 1 Brand Kit)'
    );

    // 2. Verify Step 3 write_html succeeded in the SAME turn with ZERO false-positive broken res:// URI warnings!
    const writeHtmlResult = capturedToolOutputs.find((o) => o.filePath === 'index.html');
    assert.ok(writeHtmlResult, 'Expected write_html tool result');
    assert.equal(writeHtmlResult.ok, true);
    const brokenUriWarnings = (writeHtmlResult.auditWarnings || []).filter((w: string) =>
      /res:\/\/|unresolved|not found/i.test(w)
    );
    assert.deepEqual(
      brokenUriWarnings,
      [],
      'Same-turn write_html referencing newly created res:// URIs must produce ZERO broken-URI warnings'
    );

    // 3. Verify response metadata, resourceLock & snapshot lock stamping
    assert.equal(result.resourcesMutated, true);
    assert.equal(result.createdResourceCount, 3);
    assert.ok(result.createdBrandKitId);
    assert.equal(result.project.productGraph.brandKitId, result.createdBrandKitId);
    assert.ok(result.project.resourceLock?.['res://vector/teahouse-crest']);
    assert.ok(result.project.resourceLock?.['res://dataset/seasonal-tea-menu']);
    assert.ok(result.project.resourceLock?.['res://glossary/teahouse-glossary']);
    const latestSnap = result.project.versions[result.project.versions.length - 1]!;
    assert.equal(
      latestSnap.resourceLock?.['res://vector/teahouse-crest'],
      result.project.resourceLock?.['res://vector/teahouse-crest']
    );
    assert.equal(
      latestSnap.resourceLock?.['res://dataset/seasonal-tea-menu'],
      result.project.resourceLock?.['res://dataset/seasonal-tea-menu']
    );

    // 4. Verify 100% Zero-CJK English localization on all tool step labels and actionsTaken!
    for (const stepRec of result.toolSteps || []) {
      assertZeroCjk(`toolStep(${stepRec.name}).label`, stepRec.label);
    }
    for (const action of result.actionsTaken) {
      assertZeroCjk('actionsTaken', action);
    }
    for (const ev of emittedEvents) {
      if (ev.type === 'tool_start' || ev.type === 'tool_done') {
        assertZeroCjk(`${ev.type}(${ev.step.name}).label`, ev.step.label);
      }
    }

    // 5. Same-turn Stage 1 update_design_system -> save_workspace_resource(kind="component") MUST tokenize against freshly updated tokens.css!
    const customIdeaDs = await createCustomDesignSystem(
      {
        name: 'TeaHouse Dynamic Tokens',
        slugHint: 'teahouse-dyn-ds',
        bgColor: '#FAF9F6',
        surfaceColor: '#FFFFFF',
        inkColor: '#181715',
        accentColor: '#114433',
        radiusPx: 8,
      },
      wsId
    );
    const ideaProj = await createNewProject('TeaHouse DS Turn', 'Dynamic token test', {
      workspaceId: wsId,
      designSystemSlug: customIdeaDs.slug,
    });
    let ideaStep = 0;
    let savedCompToolRes: Record<string, any> | undefined;
    const ideaMockModel = new MockLanguageModelV1({
      doStream: async (callOpts) => {
        ideaStep += 1;
        for (const msg of callOpts.prompt) {
          if (msg.role === 'tool') {
            for (const part of msg.content) {
              if (
                part.type === 'tool-result' &&
                part.result &&
                typeof part.result === 'object' &&
                (part.result as any).uri === 'res://component/dyn-accent-cta'
              ) {
                savedCompToolRes = part.result as Record<string, any>;
              }
            }
          }
        }
        if (ideaStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-upd-ds',
                  toolName: 'update_design_system',
                  args: JSON.stringify({
                    slug: customIdeaDs.slug,
                    accentColor: '#8A3B12',
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 40, completionTokens: 20 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        if (ideaStep === 2) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-save-dyn-comp',
                  toolName: 'save_workspace_resource',
                  args: JSON.stringify({
                    kind: 'component',
                    name: 'Dynamic Accent CTA',
                    slugHint: 'dyn-accent-cta',
                    content:
                      '<button class="tea-cta" style="background:#8A3B12;color:#FFFFFF;padding:10px 16px">Order Now</button>',
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 50, completionTokens: 30 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: 'Updated DS and tokenized CTA.' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 60, completionTokens: 10 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });
    await streamCloudDesignAgent(
      ideaProj,
      {
        projectId: ideaProj.id,
        stage: 'idea',
        prompt: 'Update accent color to #8A3B12 and save a matching CTA component.',
        locale: 'en',
      },
      () => {},
      undefined,
      {
        model: ideaMockModel,
        provider: 'openai',
        modelId: 'gpt-4.1',
        visionSupported: false,
      }
    );
    assert.ok(savedCompToolRes, 'Expected save_workspace_resource component tool result');
    assert.equal(savedCompToolRes?.ok, true);
    assert.ok(
      savedCompToolRes?.autoTokenizedCssVars?.includes('--accent'),
      `Same-turn update_design_system -> save_workspace_resource(component) must tokenize new #8A3B12 against refreshed tokens.css (got ${JSON.stringify(savedCompToolRes?.autoTokenizedCssVars)})`
    );
    assert.match(savedCompToolRes?.expandedHtml || '', /var\(--accent\)/);
  });
});

test('ProjectChatPane SSR Parity: Bilingual zh/en Composer Rendering & @ Context Chip State', async () => {
  await ensureEnglishExactCatalogLoaded();

  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const project = await createNewProject('Chat Composer Test', 'Test @ mention composer', {
      workspaceId: 'ws-chat-ssr',
      designSystemSlug: 'shopify',
    });

    for (const loc of ['zh', 'en'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: loc },
          React.createElement(ProjectChatPane, {
            project,
            stage: 'prototype',
            workflow: evaluateStageWorkflow(project),
            activeFilePath: 'index.html',
            catalog: null,
            workspaceResources: [],
            brandKits: [],
            byok: {
              provider: 'openai',
              model: 'gpt-4.1',
              apiKey: 'sk-test',
              baseUrl: '',
              visionSupported: true,
            },
            savedModels: [],
            streaming: {
              active: false,
              projectId: null,
              stage: null,
              thinking: '',
              toolSteps: [],
              hasText: false,
              pendingUser: null,
            },
            globalStreamingActive: false,
            queuedItems: [],
            quotedContext: null,
            onClearQuote: () => {},
            onSetQuote: () => {},
            onCollapse: () => {},
            onRemoveQueuedItem: () => {},
            onSendMessage: async () => {},
            onEnqueueMessage: () => {},
            onStopStreaming: () => {},
            onSelectDesignSystem: () => {},
            onOpenDesignSystemPreview: () => {},
            onOpenCreateDesignSystem: () => {},
            onRespondGenUI: () => {},
            onSelectSavedModel: () => {},
            onOpenModelSettings: () => {},
          })
        )
      );
      assert.match(html, /data-hidesign-chat-at-trigger="true"/);
      if (loc === 'en') {
        assertZeroCjk('ProjectChatPane SSR (en)', html.replace(/Chat Composer Test/g, ''));
      }
    }
  });
});

test(
  'Real Headless Chrome Full-Stack Bidirectional AI <-> Resource Library & @ Keyboard/Chip-Only Parity E2E (RUN_CHROME_E2E=1)',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const browser = findHeadlessBrowserBinary();
    assert.ok(browser, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    const nextDistDir = process.env.HIDESIGN_NEXT_DIST_DIR || '.next';
    assert.ok(
      fs.existsSync(path.join(process.cwd(), 'apps/web', nextDistDir, 'BUILD_ID')),
      `Expected apps/web/${nextDistDir}/BUILD_ID before RUN_CHROME_E2E=1`
    );

    const prodUserDataPath = path.join(process.cwd(), '.hidesign-data/projects.json');
    const prodUserDataMtimeBefore = fs.existsSync(prodUserDataPath)
      ? fs.statSync(prodUserDataPath).mtimeMs
      : null;

    const allocFreePort = () =>
      new Promise<number>((resolve, reject) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => {
          const p = (s.address() as net.AddressInfo).port;
          s.close(() => resolve(p));
        });
        s.on('error', reject);
      });

    // Mock OpenAI SSE server supporting:
    // - Turn 1 (Home Hero kickoff -> Stage 3): Multi-step same-turn AI authoring (`save_workspace_resource` x3 -> `save_brand_kit` -> `write_html` consuming the newly authored res:// URIs!)
    // - Turn 2 & Turn 3 (ProjectChatPane `@` keyboard selection + chip-only submission in `zh` & `en`): records incoming prompts & @contextRefs!
    const capturedUserTurns: Array<{ rawBody: string; lastUserText: string }> = [];
    let turnMode: 'author-and-build' | 'chat-echo' = 'author-and-build';
    let authorStep = 0;

    const mockLlmServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let parsed: {
          stream?: boolean;
          messages?: Array<{ role?: string; content?: unknown }>;
        } = {};
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          // ignore
        }

        if (!parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-probe',
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: 'gpt-4.1',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'OK' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
            })
          );
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const sendSse = (obj: unknown) => {
          res.write(`data: ${JSON.stringify(obj)}\n\n`);
        };

        if (turnMode === 'author-and-build') {
          authorStep += 1;
          if (authorStep === 1) {
            // Step 1: Author dual-polarity vector logo, realistic dataset, and Canvas 2D motion into Workspace Resource Library
            sendSse({
              id: 'cmpl-auth-1',
              object: 'chat.completion.chunk',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_save_logo',
                        type: 'function',
                        function: {
                          name: 'save_workspace_resource',
                          arguments: JSON.stringify({
                            kind: 'vector',
                            name: '茶叙云涧双极标识',
                            slugHint: 'chaxu-cloud-logo',
                            content:
                              '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 32"><rect width="108" height="32" rx="6" fill="#181715"/><circle cx="20" cy="16" r="7" fill="#FAF8F4"/></svg>',
                            darkVariantSvg:
                              '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 32"><rect width="108" height="32" rx="6" fill="#FAF8F4"/><circle cx="20" cy="16" r="7" fill="#181715"/></svg>',
                          }),
                        },
                      },
                      {
                        index: 1,
                        id: 'call_save_dataset',
                        type: 'function',
                        function: {
                          name: 'save_workspace_resource',
                          arguments: JSON.stringify({
                            kind: 'dataset',
                            name: '茶叙云涧现萃茶单',
                            slugHint: 'chaxu-fresh-menu',
                            content: JSON.stringify([
                              {
                                sku: 'CX-01',
                                teaTitle: '狮峰明前龙井鲜乳茶',
                                price: 21,
                                badge: 'res://vector/chaxu-cloud-logo',
                                detail: { origin: '西湖核心产区' },
                              },
                              {
                                sku: 'CX-02',
                                teaTitle: '武夷正岩大红袍冷萃',
                                price: 23,
                                badge: 'res://vector/chaxu-cloud-logo',
                                detail: { origin: '武夷山三坑两涧' },
                              },
                            ]),
                          }),
                        },
                      },
                      {
                        index: 2,
                        id: 'call_save_motion',
                        type: 'function',
                        function: {
                          name: 'save_workspace_resource',
                          arguments: JSON.stringify({
                            kind: 'motion',
                            name: '茶韵水波Canvas动效',
                            slugHint: 'chaxu-ripple-motion',
                            format: 'javascript',
                            content: `const ctx = canvas.getContext('2d'); if (ctx) { ctx.fillStyle = '#2B5B44'; ctx.fillRect(0, 0, 20, 20); } canvas.setAttribute('data-e2e-motion-alive', '1'); requestAnimationFrame(function(){});`,
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            });
            sendSse({
              id: 'cmpl-auth-1',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 140, completion_tokens: 95, total_tokens: 235 },
            });
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }

          if (authorStep === 2) {
            // Step 2: Assemble Workspace Brand Kit combining Design System & newly saved resources
            sendSse({
              id: 'cmpl-auth-2',
              object: 'chat.completion.chunk',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_save_kit',
                        type: 'function',
                        function: {
                          name: 'save_brand_kit',
                          arguments: JSON.stringify({
                            name: '茶叙云涧旗舰品牌套装',
                            slugHint: 'chaxu-flagship-kit',
                            description: 'AI 实时沉淀双极标识、现萃菜单集与水波动效套装',
                            designSystemSlug: 'shopify',
                            resourceUris: [
                              'res://vector/chaxu-cloud-logo',
                              'res://dataset/chaxu-fresh-menu',
                              'res://motion/chaxu-ripple-motion',
                            ],
                            bindToProject: true,
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            });
            sendSse({
              id: 'cmpl-auth-2',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 190, completion_tokens: 60, total_tokens: 250 },
            });
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }

          if (authorStep === 3) {
            // Step 3 (SAME TURN!): write_html consuming the brand-new res:// URIs immediately!
            const html = [
              '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>茶叙云涧点单台</title>',
              '<style>body{margin:0;padding:24px;background:var(--bg,#faf9f6);color:var(--fg,#181715);font-family:system-ui,sans-serif}</style>',
              '</head><body>',
              '<header style="display:flex;align-items:center;gap:14px;white-space:nowrap">',
              '<img id="e2e-authored-logo" src="res://vector/chaxu-cloud-logo" alt="茶叙云涧" width="108" height="32">',
              '<strong>茶叙云涧 · 现萃茶单</strong>',
              '</header>',
              '<section id="e2e-authored-tpl" data-hd-dataset="res://dataset/chaxu-fresh-menu">',
              '<template><article class="tea-item"><img class="tea-badge" data-hd-field="badge" alt="茶标" width="36" height="12"><span class="tea-title" data-hd-field="teaTitle">茶名</span><span class="tea-origin" data-hd-field="detail.origin">产地</span></article></template>',
              '</section>',
              '<div id="e2e-authored-motion" data-hd-motion="res://motion/chaxu-ripple-motion" style="width:64px;height:36px"></div>',
              '<div id="e2e-authored-js">loading</div>',
              `<script>
window.HiDesignAssets.getDataset("res://dataset/chaxu-fresh-menu").then(function(rows){
  if (rows && rows.length === 2) {
    document.getElementById("e2e-authored-js").textContent = rows[0].teaTitle + " / " + rows[1].teaTitle;
  }
});
window.addEventListener("message", function(ev) {
  if (ev.data && ev.data.type === "HD_BIDIR_E2E_PING") {
    var logo = document.getElementById("e2e-authored-logo");
    var jsBox = document.getElementById("e2e-authored-js");
    var origins = Array.prototype.slice.call(document.querySelectorAll("#e2e-authored-tpl .tea-origin")).map(function(n){ return (n.textContent || "").trim(); });
    var motionCanvas = document.querySelector("#e2e-authored-motion canvas");
    window.parent.postMessage({
      type: "HD_BIDIR_E2E_PONG",
      logoSrc: logo ? (logo.getAttribute("src") || "") : "",
      jsText: jsBox ? (jsBox.textContent || "").trim() : "",
      origins: origins,
      motionAlive: Boolean(motionCanvas && motionCanvas.getAttribute("data-e2e-motion-alive") === "1")
    }, "*");
  }
});
</script>`,
              '</body></html>',
            ].join('');

            sendSse({
              id: 'cmpl-auth-3',
              object: 'chat.completion.chunk',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_write_authored',
                        type: 'function',
                        function: {
                          name: 'write_html',
                          arguments: JSON.stringify({
                            filePath: 'index.html',
                            title: '茶叙云涧点单台',
                            label: '消费同轮新建品牌套装与菜单数据集',
                            html,
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            });
            sendSse({
              id: 'cmpl-auth-3',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 220, completion_tokens: 160, total_tokens: 380 },
            });
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }

          turnMode = 'chat-echo';
          sendSse({
            id: 'cmpl-auth-4',
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  content: '已为您沉淀双极标识、现萃茶单数据集与水波动效，组装为「茶叙云涧旗舰品牌套装」并完成点单页构建。',
                },
                finish_reason: null,
              },
            ],
          });
          sendSse({
            id: 'cmpl-auth-4',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 250, completion_tokens: 30, total_tokens: 280 },
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // Subsequent ProjectChatPane turns: capture user message + @contextRefs
        const userMsgs = (parsed.messages || []).filter((m) => m.role === 'user');
        const lastUser = userMsgs[userMsgs.length - 1];
        const lastUserText =
          typeof lastUser?.content === 'string'
            ? lastUser.content
            : JSON.stringify(lastUser?.content || '');
        capturedUserTurns.push({ rawBody, lastUserText });

        sendSse({
          id: `cmpl-echo-${capturedUserTurns.length}`,
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                content: 'Received referenced resources cleanly.',
              },
              finish_reason: null,
            },
          ],
        });
        sendSse({
          id: `cmpl-echo-${capturedUserTurns.length}`,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
        });
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    await new Promise<void>((resolve) => mockLlmServer.listen(0, '127.0.0.1', () => resolve()));
    const llmPort = (mockLlmServer.address() as net.AddressInfo).port;

    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-bidir-e2e-data-'));
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-bidir-e2e-prof-'));
    const nextPort = await allocFreePort();

    const nextProc = spawn(
      process.execPath,
      ['server.mjs', '--prod', '--port', String(nextPort)],
      {
        cwd: path.join(process.cwd(), 'apps/web'),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NODE_OPTIONS: '--no-experimental-webstorage',
          HIDESIGN_DATA_DIR: tmpDataDir,
          HIDESIGN_NEXT_DIST_DIR: nextDistDir,
          HIDESIGN_AUTH_MODE: 'none',
          HIDESIGN_ALLOW_PRIVATE_BASE_URL: 'true',
        },
        stdio: 'ignore',
      }
    );

    let chromeProc: ReturnType<typeof spawn> | null = null;
    let cdpWs: WebSocket | null = null;
    try {
      let ready = false;
      for (let i = 0; i < 100; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, 'Ephemeral production server.mjs failed to become ready');

      const byokResp = await fetch(`http://127.0.0.1:${nextPort}/api/settings/byok`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          model: 'gpt-4.1',
          apiKey: 'sk-e2e-bidir-mock-key-123456',
          baseUrl: `http://127.0.0.1:${llmPort}/v1`,
          visionSupported: true,
        }),
      });
      assert.equal(byokResp.status, 200);

      // Seed 2 starter resources so we can also test EntryHomeView Hero `@` ArrowDown + Tab/Enter keyboard navigation!
      const seedRes = async (body: Record<string, unknown>) => {
        const r = await fetch(`http://127.0.0.1:${nextPort}/api/resources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(r.status, 201);
        return ((await r.json()) as { resource: { id: string; uri: string; name: string } }).resource;
      };
      await seedRes({
        kind: 'glossary',
        name: '茶叙基础词表A',
        slugHint: 'seed-tea-alpha',
        textContent: `- 鲜牛乳：牧场冷链鲜奶`,
      });
      const seededBeta = await seedRes({
        kind: 'checklist',
        name: '茶叙走查表B',
        slugHint: 'seed-tea-beta',
        textContent: `- [ ] 默认高亮推荐甜度`,
      });

      let chromeStderr = '';
      let cdpPort = 0;
      chromeProc = spawn(
        browser.executablePath,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--no-proxy-server',
          '--window-size=1440,920',
          ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
          `--user-data-dir=${profileDir}`,
          '--remote-debugging-port=0',
          'about:blank',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      chromeProc.stderr?.on('data', (chunk: Buffer) => {
        chromeStderr += chunk.toString('utf8');
        if (!cdpPort) {
          const m = chromeStderr.match(/DevTools listening on ws:\/\/[^:/]+:(\d+)\//);
          if (m) cdpPort = Number(m[1]);
        }
      });

      let pageWsUrl = '';
      for (let i = 0; i < 80; i += 1) {
        if (cdpPort > 0) {
          try {
            const lr = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
            if (lr.ok) {
              const targets = (await lr.json()) as Array<{
                type: string;
                webSocketDebuggerUrl?: string;
              }>;
              const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
              if (page?.webSocketDebuggerUrl) {
                pageWsUrl = page.webSocketDebuggerUrl;
                break;
              }
            }
          } catch {
            // wait
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(pageWsUrl, 'Failed to obtain CDP WebSocket URL');

      const ws = new WebSocket(pageWsUrl);
      cdpWs = ws;
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', (e) => reject(e), { once: true });
      });

      let seq = 0;
      const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result);
        }
      });
      const sendCdp = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((resolve, reject) => {
          const id = ++seq;
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify({ id, method, params }));
        });
      const evalJs = async <T = any>(expression: string): Promise<T> => {
        const res = await sendCdp('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (res?.exceptionDetails) {
          throw new Error(`Browser JS exception: ${JSON.stringify(res.exceptionDetails)}`);
        }
        return res?.result?.value as T;
      };

      await sendCdp('Page.enable');
      await sendCdp('Runtime.enable');

      // 1. Navigate to Home `/`, verify Hero `@` keyboard ArrowDown + Tab selection & outside-click dismissal, then launch Stage 3 project!
      await sendCdp('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
      for (let i = 0; i < 60; i += 1) {
        const readyHome = await evalJs<boolean>(
          `Boolean(document.querySelector('[data-hidesign-hero-at-trigger="true"]'))`
        );
        if (readyHome) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      for (let i = 0; i < 40; i += 1) {
        const resLoaded = await evalJs<boolean>(`(() => {
          const btn = document.querySelector('[data-home-nav-section="resources"]');
          return Boolean(btn && /\\(\\d+\\)/.test(btn.textContent || ''));
        })()`);
        if (resLoaded) break;
        await new Promise((r) => setTimeout(r, 120));
      }

      const heroKeyboardTest = await evalJs<{
        openedOnAt: boolean;
        movedToIdx1: boolean;
        selectedChipAttr: string;
        promptCleaned: string;
        toolbarAutoFocusedSearch: boolean;
        outsideDismissed: boolean;
      }>(`(async () => {
        const ta = document.querySelector('form textarea');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
        ta.focus();
        // Mid-sentence inline @ mention ("为 @seed-tea 定制点单台", caret right after "@seed-tea" at index 11)!
        const midSentence = '为 @seed-tea 定制点单台';
        setter.call(ta, midSentence);
        ta.setSelectionRange(11, 11);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));

        const pop = document.querySelector('[data-hero-at-popover="true"]');
        const openedOnAt = Boolean(pop);

        // Press ArrowDown to highlight second match, then Tab to select!
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 50));
        const activeBtn = document.querySelector('[data-hero-at-popover="true"] [data-at-active="true"]');
        const movedToIdx1 = activeBtn?.getAttribute('data-at-option-index') === '1';

        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 60));
        const chip = document.querySelector('[data-hero-context-chip]');
        const selectedChipAttr = chip ? (chip.getAttribute('data-hero-context-chip') || '') : '';
        const promptCleaned = ta.value;

        // Re-open via @ button -> verify search input is auto-focused immediately, then dismiss by clicking outside
        const atBtn = document.querySelector('[data-hidesign-hero-at-trigger="true"]');
        atBtn.click();
        await new Promise((r) => setTimeout(r, 80));
        const heroSearchInput = document.querySelector('[data-hero-at-search="true"]');
        const toolbarAutoFocusedSearch = Boolean(heroSearchInput && document.activeElement === heroSearchInput);
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 60));
        const outsideDismissed = !document.querySelector('[data-hero-at-popover="true"]');

        // Switch startStage to "3 原型" and kick off Turn 1 (multi-step AI authoring -> write_html)
        const stageBtns = Array.from(document.querySelectorAll('form button[type="button"]'));
        const protoBtn = stageBtns.find((b) => /3\\s*原型|3\\s*Prototype/i.test(b.textContent || ''));
        if (protoBtn) protoBtn.click();
        await new Promise((r) => setTimeout(r, 40));

        setter.call(ta, '沉淀茶叙云涧双极标识、现萃茶单数据集与水波动效，组装品牌套装并构建点单台页面');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 40));
        document.querySelector('form button[type="submit"]').click();

        return { openedOnAt, movedToIdx1, selectedChipAttr, promptCleaned, toolbarAutoFocusedSearch, outsideDismissed };
      })()`);

      assert.equal(heroKeyboardTest.openedOnAt, true, 'Mid-sentence Hero @mention must open @ popover');
      assert.equal(heroKeyboardTest.movedToIdx1, true, 'Hero @ ArrowDown must highlight option index 1');
      assert.ok(
        heroKeyboardTest.selectedChipAttr.startsWith('resource:res://'),
        `Hero @ Tab must attach selected resource chip (got ${heroKeyboardTest.selectedChipAttr})`
      );
      assert.equal(
        heroKeyboardTest.promptCleaned,
        '为 定制点单台',
        'Mid-sentence Hero @ Tab selection must splice out "@seed-tea" cleanly while preserving surrounding copy'
      );
      assert.equal(
        heroKeyboardTest.toolbarAutoFocusedSearch,
        true,
        'Clicking Hero @ toolbar button must auto-focus [data-hero-at-search="true"]'
      );
      assert.equal(heroKeyboardTest.outsideDismissed, true, 'Hero @ outside click must dismiss popover');

      // 2. Wait for Turn 1 multi-step same-turn AI authoring + write_html to finish & hydrate inside live Stage 3 sandbox iframe!
      let sandboxState: {
        ready: boolean;
        logoHydrated: boolean;
        jsText: string;
        originsText: string;
        motionAlive: boolean;
        brokenAssets: string[];
      } = {
        ready: false,
        logoHydrated: false,
        jsText: '',
        originsText: '',
        motionAlive: false,
        brokenAssets: [],
      };

      for (let i = 0; i < 100; i += 1) {
        sandboxState = await evalJs<typeof sandboxState>(`(async () => {
          const iframes = Array.from(document.querySelectorAll('iframe'));
          if (iframes.length === 0) {
            return { ready: false, logoHydrated: false, jsText: '', originsText: '', motionAlive: false, brokenAssets: [] };
          }
          const pong = await new Promise((resolve) => {
            const timer = setTimeout(() => {
              window.removeEventListener('message', onMsg);
              resolve(null);
            }, 350);
            function onMsg(ev) {
              if (ev.data && ev.data.type === 'HD_BIDIR_E2E_PONG') {
                clearTimeout(timer);
                window.removeEventListener('message', onMsg);
                resolve(ev.data);
              }
            }
            window.addEventListener('message', onMsg);
            for (const f of iframes) {
              try { f.contentWindow?.postMessage({ type: 'HD_BIDIR_E2E_PING' }, '*'); } catch {}
            }
          });
          if (!pong) {
            return { ready: false, logoHydrated: false, jsText: '', originsText: '', motionAlive: false, brokenAssets: [] };
          }
          const logoSrc = String(pong.logoSrc || '');
          const logoHydrated = logoSrc.startsWith('data:image/svg+xml') || logoSrc.startsWith('blob:');
          const hasRows = Array.isArray(pong.origins) && pong.origins.length === 2;
          const jsReady = String(pong.jsText || '').includes('狮峰明前龙井鲜乳茶');
          if (!logoHydrated || !hasRows || !jsReady || !pong.motionAlive) {
            return {
              ready: false,
              logoHydrated,
              jsText: String(pong.jsText || ''),
              originsText: Array.isArray(pong.origins) ? pong.origins.join(' | ') : '',
              motionAlive: Boolean(pong.motionAlive),
              brokenAssets: [],
            };
          }
          const brokenAssets = await new Promise((resolve) => {
            const reqId = 'bidir-ff-' + Date.now();
            const timer = setTimeout(() => {
              window.removeEventListener('message', onAudit);
              resolve([]);
            }, 1000);
            function onAudit(ev) {
              if (ev.data && ev.data.type === 'HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY' && ev.data.requestId === reqId) {
                clearTimeout(timer);
                window.removeEventListener('message', onAudit);
                resolve(ev.data.telemetry?.blockedOrBrokenAssets || []);
              }
            }
            window.addEventListener('message', onAudit);
            for (const f of iframes) {
              try { f.contentWindow?.postMessage({ type: 'HIDESIGN_RUN_FIRST_FRAME_AUDIT', requestId: reqId }, '*'); } catch {}
            }
          });
          return {
            ready: true,
            logoHydrated,
            jsText: String(pong.jsText || ''),
            originsText: pong.origins.join(' | '),
            motionAlive: Boolean(pong.motionAlive),
            brokenAssets,
          };
        })()`);
        if (sandboxState.ready) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      assert.equal(
        sandboxState.ready,
        true,
        `Stage 3 sandbox must hydrate same-turn AI-authored resources (${JSON.stringify(sandboxState)})`
      );
      assert.equal(sandboxState.logoHydrated, true);
      assert.equal(sandboxState.jsText, '狮峰明前龙井鲜乳茶 / 武夷正岩大红袍冷萃');
      assert.equal(sandboxState.originsText, '西湖核心产区 | 武夷山三坑两涧');
      assert.equal(sandboxState.motionAlive, true);
      assert.deepEqual(
        sandboxState.brokenAssets,
        [],
        'Same-turn AI-authored res:// assets must have ZERO broken assets in first-frame telemetry'
      );

      // Wait until Turn 1 stream finishes completely so ProjectChatPane is idle for Turn 2 & Turn 3 tests
      for (let i = 0; i < 60; i += 1) {
        const idle = await evalJs<boolean>(
          `!document.querySelector('[data-hidesign-stop-streaming="true"]')`
        );
        if (idle) break;
        await new Promise((r) => setTimeout(r, 120));
      }

      // 3. ProjectChatPane `@` Keyboard Parity (`@chaxu` -> ArrowDown / Enter / Tab, outside-click dismissal, Dark & Light Mode, and chip-only submission in `zh`!)
      const zhChatParity = await evalJs<{
        newlyAuthoredKitInPopover: boolean;
        lightPopoverBg: string;
        darkPopoverBg: string;
        darkActiveItemBg: string;
        enterDidNotSubmitRawText: boolean;
        textareaAfterEnter: string;
        chipCountAfterEnterAndTab: number;
        outsideClickDismissedAndResetSearch: boolean;
        sendEnabledWhenChipOnly: boolean;
      }>(`(async () => {
        const dock = document.querySelector('[data-hidesign-bottom-dock="chat-composer"]');
        const ta = dock.querySelector('textarea');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;

        // Light mode check first
        document.documentElement.setAttribute('data-studio-theme', 'light');
        await new Promise((r) => setTimeout(r, 50));
        ta.focus();
        setter.call(ta, '@chaxu');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));

        const lightPop = document.querySelector('[data-chat-at-popover="true"]');
        const lightPopoverBg = lightPop ? getComputedStyle(lightPop).backgroundColor : '';
        // Prove OpenDesignApp live-synced the AI-created Brand Kit & resources into ProjectChatPane @ picker!
        const newlyAuthoredKitInPopover = Boolean(
          document.querySelector('[data-chat-at-popover="true"] [data-at-brand-kit]')
        );

        // Switch to Warm Obsidian Dark Mode while popover is open
        document.documentElement.setAttribute('data-studio-theme', 'dark');
        await new Promise((r) => setTimeout(r, 60));
        const darkPop = document.querySelector('[data-chat-at-popover="true"]');
        const darkPopoverBg = darkPop ? getComputedStyle(darkPop).backgroundColor : '';
        const activeRow = document.querySelector('[data-chat-at-popover="true"] [data-at-active="true"]');
        const darkActiveItemBg = activeRow ? getComputedStyle(activeRow).backgroundColor : '';

        const turnsBeforeEnter = ${capturedUserTurns.length};
        // Press Enter while @chaxu is open -> MUST select the active @BrandKit chip and NOT submit raw "@chaxu"!
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 80));
        const textareaAfterEnter = ta.value;
        const popClosedAfterEnter = !document.querySelector('[data-chat-at-popover="true"]');

        // Type @chaxu again, press ArrowDown to highlight next resource, and press Tab to select second chip!
        setter.call(ta, '@chaxu');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 40));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 80));

        const chips = dock.querySelectorAll('[data-chat-context-chip]');
        const chipCountAfterEnterAndTab = chips.length;

        // Open @ popover via toolbar @ button, type in search box, then click chat header outside -> must dismiss & reset search!
        const atTrigger = dock.querySelector('[data-hidesign-chat-at-trigger="true"]');
        atTrigger.click();
        await new Promise((r) => setTimeout(r, 60));
        const searchInput = document.querySelector('[data-chat-at-search="true"]');
        const inputSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        inputSetter.call(searchInput, 'stale-query');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 40));
        const headerEl = document.querySelector('[data-hidesign-top-region="chat-header"]');
        headerEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 60));
        const closedOnOutside = !document.querySelector('[data-chat-at-popover="true"]');
        // Re-open briefly to confirm stale search query was cleared, then Escape
        atTrigger.click();
        await new Promise((r) => setTimeout(r, 50));
        const reopenedSearchVal = document.querySelector('[data-chat-at-search="true"]')?.value ?? 'not-empty';
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise((r) => setTimeout(r, 50));
        const outsideClickDismissedAndResetSearch = closedOnOutside && reopenedSearchVal === '';

        // Chip-only submission check: textarea is empty (''), 2 @chips are attached -> Send button MUST be enabled!
        const submitBtn = dock.querySelector('button[type="submit"]');
        const sendEnabledWhenChipOnly = Boolean(submitBtn && !submitBtn.disabled && ta.value === '');

        // Click Send with empty input + 2 @chips!
        submitBtn.click();

        return {
          newlyAuthoredKitInPopover,
          lightPopoverBg,
          darkPopoverBg,
          darkActiveItemBg,
          enterDidNotSubmitRawText: popClosedAfterEnter && textareaAfterEnter === '' && turnsBeforeEnter === 0,
          textareaAfterEnter,
          chipCountAfterEnterAndTab,
          outsideClickDismissedAndResetSearch,
          sendEnabledWhenChipOnly,
        };
      })()`);

      assert.equal(
        zhChatParity.newlyAuthoredKitInPopover,
        true,
        'OpenDesignApp must live-sync AI-created Brand Kit into ProjectChatPane @ picker without reload'
      );
      assert.equal(zhChatParity.lightPopoverBg, 'rgb(255, 255, 255)');
      assert.notEqual(
        zhChatParity.darkPopoverBg,
        'rgb(255, 255, 255)',
        'ProjectChatPane @ popover must honor Warm Obsidian Dark Mode'
      );
      assert.notEqual(
        zhChatParity.darkActiveItemBg,
        zhChatParity.darkPopoverBg,
        'Active @ option highlight [data-at-active="true"] must have distinct contrast in Dark Mode'
      );
      assert.equal(
        zhChatParity.enterDidNotSubmitRawText,
        true,
        'Pressing Enter on "@chaxu" in ProjectChatPane must select the @ chip instead of submitting raw "@chaxu"'
      );
      assert.equal(zhChatParity.chipCountAfterEnterAndTab, 2);
      assert.equal(zhChatParity.outsideClickDismissedAndResetSearch, true);
      assert.equal(
        zhChatParity.sendEnabledWhenChipOnly,
        true,
        'ProjectChatPane Send button must be enabled when @BrandKit/@Resource chips are attached and input is empty'
      );

      // Wait for Turn 2 (zh chip-only submission) to reach mock LLM and complete
      for (let i = 0; i < 60; i += 1) {
        if (capturedUserTurns.length >= 1) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(capturedUserTurns.length, 1, 'Chip-only submission in zh must trigger LLM turn');
      assert.equal(
        capturedUserTurns[0]!.lastUserText.includes('User instruction: @chaxu'),
        false,
        'Raw "@chaxu" must NEVER be sent as user instruction'
      );
      assert.match(
        capturedUserTurns[0]!.rawBody,
        /茶叙云涧旗舰品牌套装/,
        'Chip-only submission must carry @mentioned Brand Kit into Agent context'
      );

      for (let i = 0; i < 60; i += 1) {
        const idle = await evalJs<boolean>(
          `!document.querySelector('[data-hidesign-stop-streaming="true"]')`
        );
        if (idle) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      // 4. Switch UI Locale to English (`en`), test `@` search box ArrowDown + Enter selection & chip-only submission in English!
      await evalJs<void>(`(() => {
        document.cookie = 'hidesign_locale=en; path=/';
        localStorage.setItem('hidesign_locale', 'en');
      })()`);
      await sendCdp('Page.reload', {});
      for (let i = 0; i < 60; i += 1) {
        const readyChat = await evalJs<boolean>(
          `Boolean(document.querySelector('[data-hidesign-chat-at-trigger="true"]'))`
        );
        if (readyChat) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      // Wait for resources hydration after reload
      for (let i = 0; i < 40; i += 1) {
        const hasRes = await evalJs<boolean>(`(() => {
          const trig = document.querySelector('[data-hidesign-chat-at-trigger="true"]');
          if (!trig) return false;
          trig.click();
          const item = document.querySelector('[data-chat-at-popover="true"] [data-at-resource]');
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          return Boolean(item);
        })()`);
        if (hasRes) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const enChatParity = await evalJs<{
        popoverHeaderEn: string;
        toolbarAutoFocusedSearch: boolean;
        midSentenceOpenedAndSpliced: boolean;
        chipAttachedFromSearchEnter: boolean;
        chipOnlySubmitted: boolean;
      }>(`(async () => {
        const dock = document.querySelector('[data-hidesign-bottom-dock="chat-composer"]');
        const ta = dock.querySelector('textarea');
        const taSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;

        // First test mid-sentence cursor @ insertion in ProjectChatPane ("Refine @seed-tea-alpha header", caret at 22)
        ta.focus();
        taSetter.call(ta, 'Refine @seed-tea-alpha header');
        ta.setSelectionRange(22, 22);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        const midPopOpen = Boolean(document.querySelector('[data-chat-at-popover="true"]'));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 70));
        const midSplicedCleanly = ta.value === 'Refine header';
        // Clear textarea & that test chip so we can test pure chip-only submission below
        taSetter.call(ta, '');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        dock.querySelectorAll('[data-chat-context-chip] button').forEach((b) => b.click());
        await new Promise((r) => setTimeout(r, 40));
        const midSentenceOpenedAndSpliced = midPopOpen && midSplicedCleanly;

        // Now click toolbar @ button WITHOUT manual searchInput.focus() — search input MUST auto-focus!
        const atTrigger = dock.querySelector('[data-hidesign-chat-at-trigger="true"]');
        atTrigger.click();
        await new Promise((r) => setTimeout(r, 80));

        const pop = document.querySelector('[data-chat-at-popover="true"]');
        const popoverHeaderEn = pop ? (pop.firstElementChild?.textContent || '') : '';
        const searchInput = document.querySelector('[data-chat-at-search="true"]');
        const toolbarAutoFocusedSearch = Boolean(searchInput && document.activeElement === searchInput);
        const inputSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        inputSetter.call(searchInput, '${seededBeta.uri}');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 60));

        // Press Enter directly on document.activeElement (auto-focused search input)!
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 80));

        const chip = dock.querySelector('[data-chat-context-chip="resource:${seededBeta.uri}"]');
        const chipAttachedFromSearchEnter = Boolean(chip);

        const submitBtn = dock.querySelector('button[type="submit"]');
        const chipOnlySubmitted = Boolean(submitBtn && !submitBtn.disabled);
        if (chipOnlySubmitted) submitBtn.click();

        return {
          popoverHeaderEn,
          toolbarAutoFocusedSearch,
          midSentenceOpenedAndSpliced,
          chipAttachedFromSearchEnter,
          chipOnlySubmitted,
        };
      })()`);

      assertZeroCjk('English @ popover header', enChatParity.popoverHeaderEn);
      assert.equal(
        enChatParity.toolbarAutoFocusedSearch,
        true,
        'Clicking ProjectChatPane @ toolbar button must auto-focus [data-chat-at-search="true"] so keyboard navigation works immediately'
      );
      assert.equal(
        enChatParity.midSentenceOpenedAndSpliced,
        true,
        'Mid-sentence @mention in ProjectChatPane must open popover at cursor and splice cleanly on Enter'
      );
      assert.equal(
        enChatParity.chipAttachedFromSearchEnter,
        true,
        'Pressing Enter on auto-focused ProjectChatPane @ search input must attach the active @Resource chip'
      );
      assert.equal(enChatParity.chipOnlySubmitted, true);

      for (let i = 0; i < 60; i += 1) {
        if (capturedUserTurns.length >= 2) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(capturedUserTurns.length, 2, 'English chip-only submission must trigger LLM turn');
      assert.match(
        capturedUserTurns[1]!.lastUserText,
        /Please mount and apply my referenced Brand Kit and design resources to the current stage\./,
        'English chip-only fallback prompt must be localized English with zero CJK'
      );

      ws.close();
    } finally {
      try {
        cdpWs?.close();
      } catch {
        // ignore
      }
      if (chromeProc) {
        chromeProc.kill('SIGKILL');
      }
      nextProc.kill('SIGTERM');
      mockLlmServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockLlmServer.close(() => resolve()));
      await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);

      if (prodUserDataMtimeBefore !== null && fs.existsSync(prodUserDataPath)) {
        assert.equal(
          fs.statSync(prodUserDataPath).mtimeMs,
          prodUserDataMtimeBefore,
          'E2E test must NEVER modify workspace .hidesign-data/projects.json'
        );
      }
    }
  }
);
