import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  createWorkspaceResource,
  listWorkspaceBrandKits,
  listWorkspaceResources,
  upsertWorkspaceBrandKit,
} from '../packages/db/src/index.ts';
import {
  auditPrototypeHtml,
  buildProgressiveResourceAgentPrompt,
  CROSS_STAGE_RESOURCE_TOOLS,
  executeBindProjectResourcesTool,
  executeCreateDesignSystemTool,
  executeInspectResourceTool,
  executeSearchResourcesTool,
  extractDesignSystemFromWebsite,
  getAllowedToolsForStage,
  startLocalMcpServer,
  streamCloudDesignAgent,
  zodToMcpInputSchema,
} from '../packages/agent-core/src/index.ts';
import {
  evaluateStageWorkflow,
  STAGE_META,
  type AgentStreamEvent,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import { I18nProvider } from '../apps/web/src/lib/i18n.tsx';
import { ProjectChatPane } from '../apps/web/src/components/od/ProjectChatPane.tsx';
import { ExtractUrlDesignSystemModal } from '../apps/web/src/components/od/DesignSystemAcquireModals.tsx';
import { z } from 'zod';

function buildTinyTrueTypeFontBuffer(familyName: string, weight = 400): Buffer {
  // Minimal valid SFNT TrueType header + head/OS2/cmap/name tables accepted by parseFontResourceMeta
  const makeTable = (tag: string, data: Buffer) => ({ tag, data });
  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt16BE(1000, 18); // unitsPerEm

  const os2 = Buffer.alloc(78);
  os2.writeUInt16BE(weight, 4); // usWeightClass

  // cmap format 4 with 2 CJK Ideograph codepoints (U+4E00..U+4E02 -> 3 CJK chars)
  const segCount = 2;
  const cmapFmt4 = Buffer.alloc(16 + segCount * 8);
  cmapFmt4.writeUInt16BE(4, 0);
  cmapFmt4.writeUInt16BE(cmapFmt4.length, 2);
  cmapFmt4.writeUInt16BE(segCount * 2, 6);
  // endCode: [0x4E02, 0xFFFF]
  cmapFmt4.writeUInt16BE(0x4e02, 14);
  cmapFmt4.writeUInt16BE(0xffff, 16);
  // reservedPad at 18
  // startCode: [0x4E00, 0xFFFF]
  cmapFmt4.writeUInt16BE(0x4e00, 20);
  cmapFmt4.writeUInt16BE(0xffff, 22);
  const cmap = Buffer.alloc(12 + cmapFmt4.length);
  cmap.writeUInt16BE(0, 0);
  cmap.writeUInt16BE(1, 2);
  cmap.writeUInt16BE(3, 4);
  cmap.writeUInt16BE(1, 6);
  cmap.writeUInt32BE(12, 8);
  cmapFmt4.copy(cmap, 12);

  // name table (platform 3, encoding 1, lang 0x0409, nameID 1 = familyName UTF-16BE)
  const utf16Be = Buffer.alloc(familyName.length * 2);
  for (let i = 0; i < familyName.length; i += 1) {
    utf16Be.writeUInt16BE(familyName.charCodeAt(i), i * 2);
  }
  const nameHeader = Buffer.alloc(6 + 12);
  nameHeader.writeUInt16BE(0, 0);
  nameHeader.writeUInt16BE(1, 2);
  nameHeader.writeUInt16BE(18, 4);
  nameHeader.writeUInt16BE(3, 6);
  nameHeader.writeUInt16BE(1, 8);
  nameHeader.writeUInt16BE(0x0409, 10);
  nameHeader.writeUInt16BE(1, 12);
  nameHeader.writeUInt16BE(utf16Be.length, 14);
  nameHeader.writeUInt16BE(0, 16);
  const nameTbl = Buffer.concat([nameHeader, utf16Be]);

  const tables = [
    makeTable('OS/2', os2),
    makeTable('cmap', cmap),
    makeTable('head', head),
    makeTable('name', nameTbl),
  ];
  const dirSize = 12 + tables.length * 16;
  let offset = dirSize;
  const dir = Buffer.alloc(dirSize);
  dir.writeUInt32BE(0x00010000, 0);
  dir.writeUInt16BE(tables.length, 4);

  const paddedChunks: Buffer[] = [dir];
  tables.forEach((t, idx) => {
    const recOff = 12 + idx * 16;
    dir.write(t.tag, recOff, 4, 'ascii');
    dir.writeUInt32BE(0, recOff + 4);
    dir.writeUInt32BE(offset, recOff + 8);
    dir.writeUInt32BE(t.data.length, recOff + 12);
    const padLen = (4 - (t.data.length % 4)) % 4;
    const chunk = padLen > 0 ? Buffer.concat([t.data, Buffer.alloc(padLen)]) : t.data;
    paddedChunks.push(chunk);
    offset += chunk.length;
  });
  return Buffer.concat(paddedChunks);
}

function makeSampleProject(workspaceId: string): ProjectRecord {
  return {
    id: 'proj-stage-c-1',
    workspaceId,
    name: '春茶小程序点单',
    slug: 'spring-tea-order',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: 'spring-tea-share',
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: '新中式鲜茶小程序点单与会员积分商城',
      activeTensionId: 'dir-1',
      tensionCards: [
        {
          id: 'dir-1',
          title: '堂食快取点单',
          tagline: '进店 15 秒完成口味定制与下单',
          persona: '写字楼白领',
          differentiator: '杯型糖度冰量一屏直选',
          recommendedDesignSystem: 'claude',
        },
      ],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [{ id: 'scr-1', filePath: 'index.html', title: '点单首页' }],
    },
    files: {
      'index.html': '<!doctype html><html><body><h1>春茶点单</h1></body></html>',
    },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: new Date().toISOString(),
  };
}

test('3-Tier Progressive AI Context, Cloud + Local CLI MCP Resource Tools, Stage 3 Clean res:// Self-Heal & resourceLock Stamping', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-stage-c-ai-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;

  try {
    const wsId = 'ws-stage-c';
    const fontRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'font',
      name: '茶叙宋刻体',
      slugHint: 'tea-serif',
      mimeTypeHint: 'font/ttf',
      buffer: buildTinyTrueTypeFontBuffer('TeaHouseSerif', 400),
      officialLocked: true,
    });
    const logoRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'vector',
      name: '春茶官方标志',
      slugHint: 'tea-logo',
      mimeTypeHint: 'image/svg+xml',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32"><path d="M8 8h24v16H8z" fill="#181715"/></svg>',
      darkVariantBuffer: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32"><path d="M8 8h24v16H8z" fill="#F5F4EF"/></svg>',
        'utf8'
      ),
      officialLocked: true,
    });
    const iconPackRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'icon-pack',
      name: '茶饮点单图标集',
      slugHint: 'tea-shop',
      mimeTypeHint: 'image/svg+xml',
      textContent: `<svg xmlns="http://www.w3.org/2000/svg">
        <symbol id="cup" viewBox="0 0 24 24"><path d="M6 4h12l-1.5 15h-9z" stroke="currentColor" fill="none"/></symbol>
        <symbol id="bag" viewBox="0 0 24 24"><rect x="5" y="7" width="14" height="13" rx="2" stroke="currentColor" fill="none"/></symbol>
      </svg>`,
    });
    const datasetRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'dataset',
      name: '春季鲜茶SKU表',
      slugHint: 'tea-skus',
      mimeTypeHint: 'application/json',
      textContent: JSON.stringify([
        { skuId: 'SKU-101', drinkName: '明前龙井鲜奶茶', priceYuan: 19, sugarOptions: '不另外加糖/少甜' },
        { skuId: 'SKU-102', drinkName: '栀子绿妍轻乳茶', priceYuan: 17, sugarOptions: '不另外加糖/标准' },
        { skuId: 'SKU-103', drinkName: '桂花乌龙冰萃', priceYuan: 16, sugarOptions: '不另外加糖' },
      ]),
    });
    const glossaryRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'glossary',
      name: '品牌用词规范',
      slugHint: 'tea-glossary',
      mimeTypeHint: 'text/markdown',
      textContent: `# 术语表\n- 推荐词：轻乳茶 -> 替代：奶盖茶\n- 禁用词：植脂末（严禁出现违规原料词）`,
    });
    const skillRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'skill',
      name: '小程序胶囊避让规范',
      slugHint: 'miniprogram-capsule',
      mimeTypeHint: 'text/markdown',
      textContent: `---\nstages: sketch, prototype\nenforcement: required\n---\n顶部导航右侧预留 96px 微信小程序胶囊按钮安全区，严禁放置操作按钮。`,
    });
    const checklistRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'checklist',
      name: '点单无障碍走查单',
      slugHint: 'order-a11y-checklist',
      mimeTypeHint: 'text/markdown',
      textContent: `# 走查清单\n- [warning] 规格弹窗必须默认选中推荐杯型与糖度\n- [insight] 价格数字启用 tabular-nums 对齐`,
    });
    const compRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'component',
      name: '茶饮加购底栏',
      slugHint: 'cart-dock',
      mimeTypeHint: 'text/html',
      textContent: `<div class="cart-dock" style="background:var(--surface);color:var(--fg)"><span data-slot="summary">已选 1 杯</span><button style="background:var(--accent)">去结算</button></div>`,
    });
    const audioRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'audio',
      name: '清脆水滴加购音',
      slugHint: 'water-drop',
      mimeTypeHint: 'audio/wav',
      buffer: (() => {
        const b = Buffer.alloc(64);
        b.write('RIFF', 0);
        b.writeUInt32LE(56, 4);
        b.write('WAVEfmt ', 8);
        b.writeUInt32LE(16, 16);
        b.writeUInt16LE(1, 20);
        b.writeUInt16LE(1, 22);
        b.writeUInt32LE(8000, 24);
        b.writeUInt32LE(16000, 28);
        b.writeUInt16LE(2, 32);
        b.writeUInt16LE(16, 34);
        b.write('data', 36);
        b.writeUInt32LE(20, 40);
        return b;
      })(),
      audioConfig: { triggerTags: ['click', 'success'] },
    });
    const stencilRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'stencil',
      name: '小程序点单三段模具',
      slugHint: 'tea-order-stencil',
      mimeTypeHint: 'application/json',
      textContent: JSON.stringify({
        type: 'excalidrawlib',
        version: 2,
        libraryItems: [
          {
            id: 'st-1',
            status: 'published',
            name: '左分类右商品双栏',
            elements: [
              { id: 'e1', type: 'rectangle', x: 0, y: 0, width: 375, height: 520 },
              { id: 'e2', type: 'text', x: 16, y: 20, width: 80, height: 24, text: '当季鲜茶' },
            ],
          },
        ],
      }),
    });

    // Create default official-locked Brand Kit (mounts dataset, font, logo, icon-pack, glossary, skill, checklist)
    const defaultKit = await upsertWorkspaceBrandKit({
      workspaceId: wsId,
      name: '春茶小程序官方套装',
      slugHint: 'spring-tea-kit',
      designSystemSlug: 'claude',
      resourceUris: [
        fontRes.uri,
        logoRes.uri,
        iconPackRes.uri,
        datasetRes.uri,
        glossaryRes.uri,
        skillRes.uri,
        checklistRes.uri,
      ],
      isDefault: true,
      officialLocked: true,
    });

    const resources = await listWorkspaceResources({ workspaceId: wsId });
    const brandKits = await listWorkspaceBrandKits(wsId);
    const project = makeSampleProject(wsId);

    // 1. Default official Brand Kit auto-mounts into Tier-1 across ALL 3 stages while unmounted comp/audio/stencil stay in compact Tier-2!
    for (const st of ['idea', 'sketch', 'prototype'] as const) {
      const built = buildProgressiveResourceAgentPrompt({
        project,
        stage: st,
        resources,
        brandKits,
        contextRefs: [{ id: 'c1', kind: 'resource', label: audioRes.name, value: audioRes.uri }],
      });
      assert.match(built.tier1Prompt, /春茶小程序官方套装/);
      assert.match(built.tier1Prompt, /TeaHouseSerif/);
      assert.match(built.tier1Prompt, /STRICT WEIGHT GUARD/);
      assert.match(built.tier1Prompt, /dual-polarity/);
      assert.match(built.tier1Prompt, /res:\/\/icon\/tea-shop\/cup/);
      assert.match(built.tier1Prompt, /SKU-101/);
      assert.match(built.tier1Prompt, /植脂末/);
      assert.match(built.tier1Prompt, /res:\/\/audio\/water-drop/, '@mentioned resource must enter Tier-1');
      assert.match(built.reviewChecklistPrompt, /规格弹窗必须默认选中推荐杯型与糖度/);
      assert.match(built.tier2Prompt, /component:1 \(cart-dock\)/, 'unmounted component must appear in compact Tier-2 catalog');
    }

    // 1b. Official Locked Brand Kit (`officialLocked: true, isDefault: false`) is still preferred by default when project style is unspecified (`designSystemLocked: false`)
    const unlockedStyleProj = makeSampleProject(wsId);
    unlockedStyleProj.productGraph.designSystemLocked = false;
    const nonDefaultOfficialKits = brandKits.map((k) => ({ ...k, isDefault: false }));
    const autoOfficialBuilt = buildProgressiveResourceAgentPrompt({
      project: unlockedStyleProj,
      stage: 'idea',
      resources,
      brandKits: nonDefaultOfficialKits,
    });
    assert.match(
      autoOfficialBuilt.tier1Prompt,
      /春茶小程序官方套装/,
      'AI must prefer workspace Official Locked Brand Kit when project style is unspecified even if isDefault=false'
    );

    // 2. Stage tool gating: 1-arg getAllowedToolsForStage stays backward-compatible; includeResourceTools exposes all 3 tools across all 3 stages
    assert.equal(getAllowedToolsForStage('idea').includes('search_resources'), false);
    for (const st of ['idea', 'sketch', 'prototype'] as const) {
      const withRes = getAllowedToolsForStage(st, { includeResourceTools: true });
      for (const toolName of CROSS_STAGE_RESOURCE_TOOLS) {
        assert.ok(withRes.includes(toolName), `${st} must expose ${toolName}`);
      }
    }

    // 3. Local CLI MCP Server end-to-end JSON-RPC test for search_resources, inspect_resource & bind_project_resources
    const mcpServer = await startLocalMcpServer([
      {
        name: 'search_resources',
        description: 'Search workspace resources',
        parameters: z.object({
          query: z.string().optional(),
          kind: z.string().optional(),
          polarity: z.enum(['light', 'dark', 'dual']).optional(),
          officialLocked: z.boolean().optional(),
        }),
        readOnly: true,
        execute: async (args) =>
          executeSearchResourcesTool({ args, project, resources, brandKits }),
      },
      {
        name: 'inspect_resource',
        description: 'Inspect resource',
        parameters: z.object({ uriOrId: z.string(), iconFilter: z.string().optional() }),
        readOnly: true,
        execute: async ({ uriOrId, iconFilter }) =>
          executeInspectResourceTool({ uriOrId, iconFilter, project, resources, brandKits }),
      },
      {
        name: 'bind_project_resources',
        description: 'Bind resources',
        parameters: z.object({
          brandKitId: z.string().nullable().optional(),
          addResourceUris: z.array(z.string()).optional(),
        }),
        execute: async (args) =>
          executeBindProjectResourcesTool({ args, project, resources, brandKits }),
      },
    ]);

    try {
      const callRpc = async (method: string, params?: Record<string, unknown>) => {
        const resp = await fetch(mcpServer.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${mcpServer.token}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        assert.equal(resp.status, 200);
        return (await resp.json()) as { result?: any };
      };

      const listRes = await callRpc('tools/list');
      assert.deepEqual(
        listRes.result.tools.map((t: { name: string }) => t.name),
        ['search_resources', 'inspect_resource', 'bind_project_resources']
      );

      const searchDual = await callRpc('tools/call', {
        name: 'search_resources',
        arguments: { polarity: 'dual', officialLocked: true },
      });
      const parsedSearch = JSON.parse(searchDual.result.content[0].text);
      assert.equal(parsedSearch.resources.length, 1);
      assert.equal(parsedSearch.resources[0].uri, logoRes.uri);

      const inspectComp = await callRpc('tools/call', {
        name: 'inspect_resource',
        arguments: { uriOrId: compRes.uri },
      });
      const parsedComp = JSON.parse(inspectComp.result.content[0].text);
      assert.equal(parsedComp.ok, true);
      assert.match(parsedComp.expandedHtml, /data-hd-component="res:\/\/component\/cart-dock"/);
      assert.match(parsedComp.expandedHtml, new RegExp(`data-hd-component-sha="${compRes.sha256}"`));

      const inspectData = await callRpc('tools/call', {
        name: 'inspect_resource',
        arguments: { uriOrId: datasetRes.uri },
      });
      const parsedData = JSON.parse(inspectData.result.content[0].text);
      assert.equal(parsedData.rows.length, 3);
      assert.equal(parsedData.rows[2].drinkName, '桂花乌龙冰萃');

      const inspectStencil = await callRpc('tools/call', {
        name: 'inspect_resource',
        arguments: { uriOrId: stencilRes.uri },
      });
      const parsedStencil = JSON.parse(inspectStencil.result.content[0].text);
      assert.equal(parsedStencil.stencilModules[0].name, '左分类右商品双栏');
      assert.equal(parsedStencil.stencilModules[0].approxWidth, 375);

      const bindRes = await callRpc('tools/call', {
        name: 'bind_project_resources',
        arguments: {
          brandKitId: defaultKit.id,
          addResourceUris: [compRes.uri, 'res://vector/tea-lgo'],
        },
      });
      const parsedBind = JSON.parse(bindRes.result.content[0].text);
      assert.equal(parsedBind.ok, true);
      assert.equal(project.productGraph.brandKitId, defaultKit.id);
      assert.ok(project.productGraph.boundResourceUris?.includes(compRes.uri));
      assert.match(parsedBind.warnings[0], /res:\/\/vector\/tea-logo/, 'typo URI must return nearest suggestion');
    } finally {
      await mcpServer.close();
    }

    // 4. Stage 1 create_design_system binds workspace font & dual-polarity logo via linkedResources
    const dsEvents: AgentStreamEvent[] = [];
    const dsCreated = await executeCreateDesignSystemTool(
      project,
      {
        name: '春茶宋刻雅集',
        description: '暖纸底色与宋刻标题体系',
        bgColor: '#F8F7F3',
        accentColor: '#2F5D46',
        linkedResources: {
          fontDisplayUri: fontRes.uri,
          logoUri: logoRes.uri,
          iconPackUris: [iconPackRes.uri],
        },
      },
      { emit: (e) => dsEvents.push(e), actionsTaken: [] }
    );
    assert.equal(dsCreated.ok, true);

    // 5. Stage 3 auditPrototypeHtml full-syntax res:// validation + streamCloudDesignAgent clean res:// persistence & resourceLock stamping
    const badAudit = auditPrototypeHtml(
      `<!doctype html><html><body>
        <img src="res://vector/tea-lgo" alt="typo">
        <img src="${datasetRes.uri}" alt="wrong-kind">
        <img src="res://icon/tea-shop/missing-cup" alt="missing-symbol">
      </body></html>`,
      {},
      { workspaceResources: resources }
    );
    assert.ok(
      badAudit.warnings.some((w) => w.includes('tea-lgo') && w.includes('res://vector/tea-logo')),
      'must catch typo res:// URI with closest suggestion'
    );
    assert.ok(
      badAudit.warnings.some((w) => w.includes('[Invalid Resource Tag Usage]') && w.includes('fetch(')),
      'must catch <img src="res://dataset/..."> semantic mismatch'
    );
    assert.ok(
      badAudit.warnings.some((w) => w.includes('[Unresolved Icon Symbol]') && w.includes('res://icon/tea-shop/cup')),
      'must catch missing icon symbol in icon-pack'
    );

    // Run real streamCloudDesignAgent in Stage 3 calling write_html with clean res:// URIs
    let step = 0;
    const protoModel = new MockLanguageModelV1({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-write-res',
                  toolName: 'write_html',
                  args: JSON.stringify({
                    filePath: 'index.html',
                    title: '春茶点单首页',
                    label: '接入官方双色Logo与SKU数据集',
                    html: `<!doctype html><html lang="zh-CN"><head><style>body{background:var(--bg);color:var(--fg);font-family:"TeaHouseSerif",sans-serif;line-height:1.6}</style></head><body><header style="display:flex;align-items:center;gap:12px;white-space:nowrap"><img src="${logoRes.uri}" alt="春茶标志" width="120" height="32"><img src="res://icon/tea-shop/cup" alt="饮品" width="20" height="20"></header><main id="list"></main><script>fetch("${datasetRes.uri}").then(r=>r.json()).then(rows=>{document.getElementById("list").textContent=rows[0].drinkName;});</script></body></html>`,
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 200, completionTokens: 150 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已完成点单首页构建，已绑定官方双版标志与春季鲜茶数据集。' },
              { type: 'finish', finishReason: 'stop', usage: { promptTokens: 220, completionTokens: 30 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const runResult = await streamCloudDesignAgent(
      project,
      {
        projectId: project.id,
        stage: 'prototype',
        prompt: '使用官方标志与鲜茶SKU数据构建点单首页',
      },
      () => {},
      undefined,
      { model: protoModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );

    const savedHtml = runResult.project.files['index.html']!;
    assert.ok(savedHtml.includes(`src="${logoRes.uri}"`), 'persisted HTML must keep clean res://vector/... URI without Base64 baking');
    assert.equal(savedHtml.includes('data:image/svg+xml;base64,'), false, 'must NEVER bake res:// into Base64 in persisted source');
    const latestSnap = runResult.project.versions[runResult.project.versions.length - 1]!;
    assert.equal(
      latestSnap.resourceLock?.[logoRes.uri],
      logoRes.sha256,
      'ArtifactVersionRecord snapshot must stamp resourceLock sha256'
    );
    assert.equal(latestSnap.resourceLock?.[datasetRes.uri], datasetRes.sha256);
    assert.ok(zodToMcpInputSchema(z.object({ uriOrId: z.string() })).properties);

    // Verify Cloud Agent inspect_resource accepts common LLM parameter aliases `uri` and `id` without Zod stream failure
    let aliasStep = 0;
    const aliasEvents: AgentStreamEvent[] = [];
    const aliasModel = new MockLanguageModelV1({
      doStream: async () => {
        aliasStep += 1;
        if (aliasStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-inspect-uri-alias',
                  toolName: 'inspect_resource',
                  args: JSON.stringify({ uri: datasetRes.uri, maxRows: 5 }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 80, completionTokens: 20 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        if (aliasStep === 2) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-inspect-id-alias',
                  toolName: 'inspect_resource',
                  args: JSON.stringify({ id: logoRes.id }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 90, completionTokens: 20 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: 'Inspected dataset via uri alias and logo via id alias.' },
              { type: 'finish', finishReason: 'stop', usage: { promptTokens: 100, completionTokens: 15 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    await streamCloudDesignAgent(
      runResult.project,
      {
        projectId: project.id,
        stage: 'idea',
        prompt: '检视鲜茶数据集与标志资源详情',
      },
      (ev) => aliasEvents.push(ev),
      undefined,
      { model: aliasModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );
    const inspectDoneEvents = aliasEvents.filter(
      (e) => e.type === 'tool_done' && e.step.name === 'inspect_resource' && e.step.status === 'done'
    );
    assert.equal(
      inspectDoneEvents.length,
      2,
      'inspect_resource must succeed for both { uri } and { id } parameter aliases'
    );
    assert.equal(
      aliasEvents.some((e) => e.type === 'error'),
      false,
      'inspect_resource alias invocations must emit zero stream error events'
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Website URL -> Draft Brand Kit 1-Click Extraction (SVG Logo XSS sanitization + Icon Pack + WebFont + internal-demo tagging) & Bilingual SSR Parity', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-stage-c-extract-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;

  try {
    const wsId = 'ws-url-kit';
    const fontBytes = buildTinyTrueTypeFontBuffer('LinearSansTest', 500);
    const fakeHtml = `<!doctype html>
      <html lang="en">
      <head>
        <title>Acme Tea Studio</title>
        <style>
          @font-face {
            font-family: 'LinearSansTest';
            src: url('https://cdn.acmetea.example/fonts/linear-sans.ttf') format('truetype');
          }
          :root { --bg: #0f1115; --surface: #181b22; --fg: #f4f5f8; --accent: #38bdf8; }
          body { background: #0f1115; color: #f4f5f8; font-family: 'LinearSansTest', sans-serif; }
        </style>
      </head>
      <body>
        <header>
          <a href="/" aria-label="Acme Brand Logo">
            <svg class="brand-logo" viewBox="0 0 140 36" xmlns="http://www.w3.org/2000/svg">
              <script>alert('xss')</script>
              <path d="M10 6h28v24H10z" fill="#38bdf8" onclick="evil()"/>
            </svg>
          </a>
        </header>
        <main>
          <button aria-label="icon-search"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" stroke="currentColor" fill="none"/></svg></button>
          <button aria-label="icon-cart"><svg viewBox="0 0 24 24"><rect x="4" y="6" width="16" height="14" rx="2" stroke="currentColor" fill="none"/></svg></button>
        </main>
      </body>
      </html>`;

    const mockFetch: typeof globalThis.fetch = async (urlInput) => {
      const u = String(urlInput);
      if (u.endsWith('.ttf')) {
        return new Response(fontBytes, {
          status: 200,
          headers: { 'content-type': 'font/ttf' },
        });
      }
      return new Response(fakeHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    };

    const extracted = await extractDesignSystemFromWebsite(
      {
        url: 'https://acmetea.example',
        name: 'Acme Tea Dark',
        previewOnly: false,
        saveAsBrandKit: true,
        useAiEnhancement: false,
      },
      wsId,
      {
        renderMode: 'static',
        guard: {
          baseFetch: mockFetch,
          lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        },
      }
    );

    assert.ok(extracted.evidence.detectedAssets?.logoSvg, 'must detect header brand SVG logo');
    assert.equal(
      extracted.evidence.detectedAssets?.logoSvg?.svg.includes('<script'),
      false,
      'extracted logo SVG must strip <script> XSS'
    );
    assert.equal(
      extracted.evidence.detectedAssets?.logoSvg?.svg.includes('onclick'),
      false,
      'extracted logo SVG must strip inline event handlers'
    );
    assert.equal(extracted.evidence.detectedAssets?.icons.length, 2);
    assert.equal(extracted.evidence.detectedAssets?.webFonts.length, 1);

    assert.ok(extracted.createdBrandKit, 'saveAsBrandKit=true must persist a draft Brand Kit');
    assert.ok(extracted.createdBrandKit?.tags?.includes('internal-demo'));
    assert.equal(extracted.designSystem?.licenseType, 'internal-demo');
    assert.ok(extracted.designSystem?.linkedResources?.logoUri?.startsWith('res://vector/'));
    assert.ok(extracted.designSystem?.linkedResources?.iconPackUris?.[0]?.startsWith('res://icon-pack/'));
    assert.ok(extracted.designSystem?.linkedResources?.fontDisplayUri?.startsWith('res://font/'));
    assert.equal(extracted.createdResources?.length, 3);
    assert.ok(extracted.createdResources?.every((r) => r.licenseType === 'internal-demo'));

    // Bilingual ZH/EN SSR check for ProjectChatPane & ExtractUrlDesignSystemModal (zero CJK leak in EN!)
    const proj = makeSampleProject(wsId);
    proj.name = 'Tea App';
    proj.productGraph.brief = 'Tea ordering app';
    proj.productGraph.screens = [{ id: 's1', filePath: 'index.html', title: 'Home' }];
    const wf = evaluateStageWorkflow(proj);
    for (const loc of ['zh', 'en'] as const) {
      const chatHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: loc },
          React.createElement(ProjectChatPane, {
            project: proj,
            stage: 'prototype',
            workflow: wf,
            activeFilePath: 'index.html',
            catalog: null,
            workspaceResources: extracted.createdResources || [],
            brandKits: extracted.createdBrandKit ? [extracted.createdBrandKit] : [],
            byok: { provider: 'openai', model: 'gpt-4.1', apiKey: '' },
            streaming: { active: false, thinking: '', toolSteps: [], text: '' },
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
        )
      );
      const modalHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: loc },
          React.createElement(ExtractUrlDesignSystemModal, {
            open: true,
            onCreated: () => {},
            onClose: () => {},
          })
        )
      );
      if (loc === 'en') {
        assert.equal(/[\u4e00-\u9fff]/.test(chatHtml), false, 'ProjectChatPane EN SSR must have zero CJK characters');
        assert.equal(/[\u4e00-\u9fff]/.test(modalHtml), false, 'ExtractUrlDesignSystemModal EN SSR must have zero CJK characters');
      }
      assert.ok(STAGE_META.prototype);
    }
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
