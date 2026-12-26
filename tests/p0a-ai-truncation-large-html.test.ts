import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import type { ProjectRecord } from '../packages/shared/src/index.ts';
import {
  applyHtmlNodePatch,
  applyHtmlPatchOperations,
  applySearchReplacePatch,
  auditPrototypeHtml,
  formatCurrentHtmlForPrompt,
  injectOpenAiCompatibleReasoningMessages,
  isMaxTokensInvalidError,
  readHtmlSlice,
  resolveCloudModel,
  resolveRecommendedMaxOutputTokens,
  shouldUseExplicitPromptCacheControl,
  streamCloudDesignAgent,
  summarizeHtmlStructureIndex,
  validateModuleScriptSyntax,
} from '../packages/agent-core/src/index.ts';

function makeProject(name = '测试原型项目'): ProjectRecord {
  return {
    id: `proj-${Math.random().toString(36).slice(2, 8)}`,
    workspaceId: 'ws-p0a',
    name,
    slug: 'p0a-project',
    activeStage: 'prototype',
    productGraph: {
      brief: '冷链仓储调拨台',
      activeTensionId: 'dir-a',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      designSystemLocked: true,
      wireframeTemplateSlug: 'wireframe-greybox',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
      },
      screens: [],
    },
    sketchSceneJson: '{}',
    activeScreenFilePath: 'index.html',
    files: {},
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    shareSlug: 'share-p0a',
    updatedAt: '2026-12-26T00:00:00Z',
  };
}

function withIsolatedDataDir<T>(fn: (tmpDir: string) => Promise<T>): Promise<T> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hidesign-p0a-'));
  const prevDir = process.env.HIDESIGN_DATA_DIR;
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  return fn(tmpDir).finally(() => {
    if (prevDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
}

function buildLarge65KbPrototypeHtml(): string {
  const cssRules: string[] = [];
  for (let i = 1; i <= 180; i += 1) {
    cssRules.push(
      `.order-ledger-row-${i} { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; border-bottom: 1px solid var(--border, #e5e5e0); color: var(--fg, #191918); }`
    );
  }
  const domRows: string[] = [];
  for (let i = 1; i <= 260; i += 1) {
    domRows.push(
      `        <article class="order-ledger-row-${(i % 180) + 1}" data-row-index="${i}">\n` +
        `          <div class="row-title">采购批次 #${String(i).padStart(4, '0')} · 华东冷链仓直配</div>\n` +
        `          <div class="row-meta" style="font-variant-numeric: tabular-nums;">¥${(i * 128.5).toFixed(2)}</div>\n` +
        `        </article>`
    );
  }

  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <title>冷链仓储调拨台</title>',
    '  <style>',
    '    :root { --bg: #faf9f6; --surface: #ffffff; --fg: #181816; --muted: #66655f; --border: #e4e2dc; --accent: #c96442; }',
    '    body { margin: 0; background: var(--bg); color: var(--fg); font-family: var(--font-body, system-ui, sans-serif); line-height: 1.7; }',
    ...cssRules.map((r) => `    ${r}`),
    '  </style>',
    '</head>',
    '<body>',
    '  <header id="top-bar" class="workspace-header" style="white-space: nowrap;">',
    '    <div class="brand-title">冷链调拨中心</div>',
    '    <nav class="primary-nav">',
    '      <button type="button" class="nav-link is-active" data-od-id="od-nav-orders">调拨单</button>',
    '      <button type="button" class="nav-link" data-nav-target="inventory.html">库存批次</button>',
    '      <button type="button" class="cta-btn" data-od-id="od-42">新建调拨</button>',
    '    </nav>',
    '  </header>',
    '  <main id="ledger-main">',
    '    <section data-hidesign-state-view="populated" id="populated-ledger">',
    ...domRows,
    '    </section>',
    '    <section data-hidesign-state-view="empty" id="empty-ledger" style="display: none;">',
    '      <p>当前筛选条件下暂无冷链调拨记录</p>',
    '      <button type="button" data-hidesign-recover="populated">恢复默认列表</button>',
    '    </section>',
    '    <section data-hidesign-state-view="loading" style="display: none;"><div>加载批次中…</div></section>',
    '    <section data-hidesign-state-view="error" style="display: none;"><button type="button" data-hidesign-recover="populated">重新同步</button></section>',
    '  </main>',
    '  <dialog id="checkout-drawer" style="display: none;">',
    '    <div class="drawer-inner">新建冷链仓调拨单</div>',
    '  </dialog>',
    '  <script>',
    '    const ledgerState = { filter: "all", drawerOpen: false, selectedBatch: 1 };',
    '    function openCheckoutDrawer(batchId) {',
    '      ledgerState.drawerOpen = true;',
    '      ledgerState.selectedBatch = batchId || 1;',
    '      const dlg = document.getElementById("checkout-drawer");',
    '      if (dlg) dlg.style.display = "block";',
    '    }',
    '    const recalculateBatchTotals = (multiplier = 1) => {',
    '      return Number((ledgerState.selectedBatch * 128.5 * multiplier).toFixed(2));',
    '    };',
    '    window.__HIDESIGN_SET_STATE__ = function(mode) {',
    '      document.querySelectorAll("[data-hidesign-state-view]").forEach((el) => {',
    '        el.style.display = el.getAttribute("data-hidesign-state-view") === mode ? "block" : "none";',
    '      });',
    '    };',
    '  </script>',
    '</body>',
    '</html>',
  ].join('\n');
}

test('P0-A1: resolveRecommendedMaxOutputTokens injects model-family maxTokens and automatically halves on 3rd-party gateway HTTP 400', async () => {
  // 1. Model-family recommended output caps (never 4096 on Claude 4 / DeepSeek!)
  assert.equal(resolveRecommendedMaxOutputTokens('anthropic', 'claude-sonnet-4-20250514'), 32000);
  assert.equal(resolveRecommendedMaxOutputTokens('anthropic', 'claude-opus-4-20250514'), 24576);
  assert.equal(resolveRecommendedMaxOutputTokens('anthropic', 'claude-3-7-sonnet-20250219'), 16384);
  assert.equal(resolveRecommendedMaxOutputTokens('anthropic', 'claude-3-5-sonnet-20241022'), 8192);
  assert.equal(resolveRecommendedMaxOutputTokens('anthropic', 'claude-3-haiku-20240307'), 4096);
  assert.equal(resolveRecommendedMaxOutputTokens('openrouter', 'anthropic/claude-sonnet-4'), 32000);

  assert.equal(resolveRecommendedMaxOutputTokens('deepseek', 'deepseek-chat'), 8192);
  assert.equal(resolveRecommendedMaxOutputTokens('deepseek', 'deepseek-reasoner'), 16384);
  assert.equal(resolveRecommendedMaxOutputTokens('openrouter', 'deepseek/deepseek-r1'), 16384);

  assert.equal(resolveRecommendedMaxOutputTokens('openai', 'gpt-4.1'), 32768);
  assert.equal(resolveRecommendedMaxOutputTokens('openai', 'gpt-5'), 32768);
  assert.equal(resolveRecommendedMaxOutputTokens('openai', 'gpt-4o'), 16384);
  assert.equal(resolveRecommendedMaxOutputTokens('google', 'gemini-2.5-pro'), 32768);
  assert.equal(resolveRecommendedMaxOutputTokens('google', 'gemini-2.0-flash'), 8192);

  // Error classifier distinguishes HTTP 400 max_tokens rejections from auth/5xx errors
  assert.equal(
    isMaxTokensInvalidError(
      Object.assign(new Error('max_tokens: 32000 > 8192, which is the maximum allowed number of output tokens'), {
        statusCode: 400,
      })
    ),
    true
  );
  assert.equal(
    isMaxTokensInvalidError(
      Object.assign(new Error('Unauthorized API key (max_tokens ignored)'), { statusCode: 401 })
    ),
    false
  );

  // 2. End-to-end orchestrator retry when a 3rd-party gateway rejects maxTokens > 8192 with HTTP 400
  await withIsolatedDataDir(async () => {
    const seenMaxTokens: Array<number | undefined> = [];
    const relayModel = new MockLanguageModelV1({
      doStream: async (opts) => {
        seenMaxTokens.push(opts.maxTokens);
        if ((opts.maxTokens ?? 0) > 8192) {
          const err = new Error('Invalid max_tokens value: max_tokens is too large for this gateway');
          (err as Error & { statusCode?: number }).statusCode = 400;
          throw err;
        }
        // Step 1 calls read_html, Step 2 finishes — Step 2 must reuse learned 8192 cap without hitting 400 again!
        const hasToolResult = opts.prompt.some((m) => m.role === 'tool');
        if (!hasToolResult) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-r1',
                  toolName: 'read_html',
                  args: JSON.stringify({ filePath: 'index.html' }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 200, completionTokens: 25 },
                },
              ],
            }),
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已完成页面检查。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 240, completionTokens: 18 },
              },
            ],
          }),
        };
      },
    });

    const project = makeProject('MaxTokens Fallback Project');
    project.files['index.html'] = '<!doctype html><html><body><main>OK</main></body></html>';
    project.activeScreenFilePath = 'index.html';

    const res = await streamCloudDesignAgent(
      project,
      {
        projectId: project.id,
        stage: 'prototype',
        prompt: '检查当前首页结构',
      },
      () => {},
      undefined,
      {
        model: relayModel,
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-20250514',
        visionSupported: true,
      }
    );

    assert.match(res.reply, /已完成页面检查/);
    // Attempted 32000 -> 16384 -> 8192 (succeeded on Step 1), then Step 2 immediately used learned 8192!
    assert.deepEqual(seenMaxTokens, [32000, 16384, 8192, 8192]);
  });
});

test('P0-A2: auditPrototypeHtml validates <script type="module"> (imports, exports, top-level await, import.meta) while blocking broken syntax & location escapes', () => {
  const validModuleHtml = `<!doctype html>
<html lang="zh-CN">
<body>
  <canvas id="scene"></canvas>
  <script type="x-shader/x-fragment" id="frag-shader">
    precision mediump float;
    void main() { gl_FragColor = vec4(1.0); }
  </script>
  <script type="module">
    import './polyfill.js';
    import Chart, { registerables as chartPlugins } from 'https://esm.sh/chart.js@4';
    import * as d3Scale from 'https://esm.sh/d3-scale@4';
    import palette from './palette.json' with { type: 'json' };

    const metaUrl = import.meta.url;
    const bootData = await Promise.resolve({ ready: true, metaUrl, palette });

    export const VERSION = '1.0.0';
    export async function refreshChart(items = []) {
      const lazy = await import('https://esm.sh/lodash-es/chunk');
      return lazy.default ? lazy.default(items, 2) : items;
    }
    export class LedgerController {
      render() { return bootData.ready; }
    }
    export { chartPlugins, d3Scale as scales };
    export default function () {
      return VERSION;
    }
  </script>
</body>
</html>`;

  const validAudit = auditPrototypeHtml(validModuleHtml, ['index.html']);
  assert.equal(
    validAudit.syntaxError,
    undefined,
    `Valid <script type="module"> must pass auditPrototypeHtml, got: ${validAudit.syntaxError}`
  );
  assert.equal(validateModuleScriptSyntax('for await (const x of [1, 2]) { console.log(x); }'), null);

  // Broken syntax & illegal ESM constructs MUST still be blocked!
  const invalidCases: Array<{ label: string; html: string }> = [
    {
      label: 'incomplete export const',
      html: '<script type="module">export const broken = ;</script>',
    },
    {
      label: 'unclosed named import brace',
      html: '<script type="module">import { foo from "https://esm.sh/pkg";</script>',
    },
    {
      label: 'non-top-level static import inside block',
      html: '<script type="module">if (window.innerWidth > 600) { import x from "./x.js"; }</script>',
    },
    {
      label: 'non-top-level export inside function',
      html: '<script type="module">function init() { export const a = 1; }</script>',
    },
    {
      label: 'duplicate export default',
      html: '<script type="module">export default 1;\nexport default 2;</script>',
    },
    {
      label: 'duplicate lexical binding with import',
      html: '<script type="module">import { store } from "./store.js";\nconst store = {};</script>',
    },
    {
      label: 'illegal top-level return in module',
      html: '<script type="module">const ok = true;\nif (ok) return;</script>',
    },
    {
      label: 'strict-mode forbidden with statement in module',
      html: '<script type="module">const o = { a: 1 }; with (o) { console.log(a); }</script>',
    },
    {
      label: 'invalid import.foo meta property',
      html: '<script type="module">console.log(import.foo);</script>',
    },
    {
      label: 'forbidden window.location navigation inside module script',
      html: '<script type="module">export const leave = () => { window.location.href = "/escape"; };</script>',
    },
  ];

  for (const tc of invalidCases) {
    const res = auditPrototypeHtml(`<!doctype html><html><body>${tc.html}</body></html>`, ['index.html']);
    assert.ok(
      res.syntaxError,
      `Expected auditPrototypeHtml to reject invalid module case [${tc.label}], but syntaxError was undefined`
    );
  }
});

test('P0-A3: >48KB HTML outline index, paginated read_html (startLine/endLine), whitespace-tolerant/selector/batch atomic patch_html', async () => {
  const largeHtml = buildLarge65KbPrototypeHtml();
  assert.ok(largeHtml.length > 55_000, `Expected >55KB HTML fixture, got ${largeHtml.length}`);

  // 1. Structure outline indexes <style>, DOM landmarks, and <script> functions past 48KB
  const outline = summarizeHtmlStructureIndex(largeHtml);
  assert.ok(outline.totalLines > 1000);
  assert.equal(outline.styleBlocks.length, 1);
  assert.ok(outline.domLandmarks.some((lm) => lm.id === 'top-bar' && lm.tag === 'header'));
  assert.ok(outline.domLandmarks.some((lm) => lm.id === 'checkout-drawer' && lm.tag === 'dialog'));
  assert.equal(outline.scriptBlocks.length, 1);
  const fnNames = outline.scriptBlocks[0].functions.map((f) => f.name);
  assert.ok(fnNames.includes('openCheckoutDrawer'), `Expected openCheckoutDrawer in ${fnNames.join(',')}`);
  assert.ok(fnNames.includes('recalculateBatchTotals'), `Expected recalculateBatchTotals in ${fnNames.join(',')}`);
  assert.ok(fnNames.includes('__HIDESIGN_SET_STATE__'), `Expected __HIDESIGN_SET_STATE__ in ${fnNames.join(',')}`);

  // Prompt preview formatting includes truncation line hint + full-page script function index
  const promptBlock = formatCurrentHtmlForPrompt('index.html', largeHtml, 48000);
  assert.match(promptBlock, /TRUNCATED AT LINE \d+/);
  assert.match(promptBlock, /openCheckoutDrawer\(L\d+\)/);

  // 2. readHtmlSlice pagination & edge cases
  const page1 = readHtmlSlice(largeHtml, { maxChars: 48000 });
  assert.equal(page1.ok, true);
  assert.equal(page1.startLine, 1);
  assert.equal(page1.truncated, true);
  assert.equal(page1.hasMoreAfter, true);
  assert.ok(page1.nextStartLine && page1.nextStartLine > 1);
  assert.ok(page1.outline);

  let cursor: number | undefined = page1.nextStartLine;
  let lastPage = page1;
  const collectedPages = [page1.html];
  let pageCount = 1;
  while (cursor !== undefined && pageCount < 10) {
    lastPage = readHtmlSlice(largeHtml, {
      startLine: cursor,
      endLine: outline.totalLines,
      maxChars: 48000,
    });
    assert.equal(lastPage.ok, true);
    collectedPages.push(lastPage.html);
    pageCount += 1;
    cursor = lastPage.nextStartLine;
  }
  assert.ok(pageCount >= 2);
  assert.equal(lastPage.endLine, outline.totalLines);
  assert.equal(lastPage.hasMoreAfter, false);
  assert.equal(collectedPages.join('\n'), largeHtml, 'Concatenated paginated slices must reconstruct 100% of largeHtml');
  assert.ok(lastPage.html.includes('function openCheckoutDrawer'));

  // Reversed range returns clean error
  const badRange = readHtmlSlice(largeHtml, { startLine: 50, endLine: 20 });
  assert.equal(badRange.ok, false);

  // Out-of-bounds startLine > totalLines returns empty html cleanly
  const pastEnd = readHtmlSlice(largeHtml, { startLine: outline.totalLines + 50 });
  assert.equal(pastEnd.ok, true);
  assert.equal(pastEnd.html, '');
  assert.equal(pastEnd.hasMoreAfter, false);

  // Single >50KB minified line never infinite-loops
  const giantSingleLine = `<!doctype html><html><body><div>${'x'.repeat(52_000)}</div></body></html>`;
  const clippedSingle = readHtmlSlice(giantSingleLine, { maxChars: 48000 });
  assert.equal(clippedSingle.ok, true);
  assert.equal(clippedSingle.html.length, 48000);
  assert.equal(clippedSingle.truncated, true);

  // 3. Whitespace-normalized tolerance in applySearchReplacePatch
  const crlfRes = applySearchReplacePatch(
    '<div>\r\n  <span>冷链批次</span>\r\n</div>',
    '<div>\n  <span>冷链批次</span>\n</div>',
    '<div>\n  <span>温控批次</span>\n</div>'
  );
  assert.equal(crlfRes.ok, true);
  assert.equal(crlfRes.matchStrategy, 'crlf-normalized');
  assert.ok(crlfRes.html.includes('温控批次'));

  // Line-trimmed indentation drift tolerance
  const indentRes = applySearchReplacePatch(
    largeHtml,
    '<button type="button" class="cta-btn" data-od-id="od-42">新建调拨</button>',
    '<button type="button" class="cta-btn" data-od-id="od-42">发起冷链调拨</button>'
  );
  assert.equal(indentRes.ok, true);

  // Collapsed multi-line whitespace tolerance after Direct Edit attribute reformatting
  const directEditedHtml =
    '<header id="top">\n  <button\n    type="button"\n    class="cta-btn"\n    style="padding: 10px 16px;"\n  >新建调拨</button>\n</header>';
  const collapsedRes = applySearchReplacePatch(
    directEditedHtml,
    '<button type="button" class="cta-btn" style="padding: 10px 16px;">新建调拨</button>',
    '<button type="button" class="cta-btn" style="padding: 10px 16px;">立即调拨</button>'
  );
  assert.equal(collapsedRes.ok, true);
  assert.ok(collapsedRes.html.includes('立即调拨'));

  // Ambiguous multi-match under whitespace normalization MUST be rejected
  const ambiguousHtml = '<ul>\n  <li>  重复项  </li>\n  <li>\t重复项\t</li>\n</ul>';
  const ambiguousRes = applySearchReplacePatch(ambiguousHtml, '<li>重复项</li>', '<li>修改</li>');
  assert.equal(ambiguousRes.ok, false);
  assert.match(ambiguousRes.error || '', /Ambiguous/i);

  // 4. data-od-id & CSS selector node replacement
  const odNodeRes = applyHtmlNodePatch(largeHtml, {
    dataOdId: 'od-42',
    replace: '<button type="button" class="cta-btn" data-od-id="od-42">创建温控调拨单</button>',
  });
  assert.equal(odNodeRes.ok, true);
  assert.equal(odNodeRes.matchStrategy, 'data-od-id');
  assert.ok(odNodeRes.html.includes('创建温控调拨单'));

  const innerSelRes = applyHtmlNodePatch(largeHtml, {
    selector: 'dialog#checkout-drawer > .drawer-inner',
    replaceMode: 'inner',
    replace: '<h3>新建华东冷链调拨单</h3>',
  });
  assert.equal(innerSelRes.ok, true);
  assert.ok(innerSelRes.html.includes('<div class="drawer-inner"><h3>新建华东冷链调拨单</h3></div>'));

  // Non-unique CSS selector rejected
  const nonUniqueSel = applyHtmlNodePatch(largeHtml, {
    selector: 'header#top-bar .nav-link',
    replace: '<button type="button">X</button>',
  });
  assert.equal(nonUniqueSel.ok, false);
  assert.match(nonUniqueSel.error || '', /matched 2 elements/);

  // Void element with replaceMode="inner" rejected
  const voidInner = applyHtmlNodePatch('<div><input id="q" type="text" /></div>', {
    selector: '#q',
    replaceMode: 'inner',
    replace: 'invalid',
  });
  assert.equal(voidInner.ok, false);

  // 5. End-to-end >65KB multi-step agent turn: paginated read_html -> atomic batch patch_html (plus atomic rollback on bad batch)
  await withIsolatedDataDir(async () => {
    const project = makeProject('Large 65KB Prototype');
    project.files['index.html'] = largeHtml;
    project.activeScreenFilePath = 'index.html';
    project.productGraph.screens = [
      {
        id: 'scr-1',
        code: '01',
        title: '冷链调拨中心',
        route: '/index',
        filePath: 'index.html',
        purpose: '冷链批次管理与调拨',
      },
      {
        id: 'scr-2',
        code: '02',
        title: '库存批次',
        route: '/inventory',
        filePath: 'inventory.html',
        purpose: '批次明细',
      },
    ];
    project.files['inventory.html'] =
      '<!doctype html><html><body><button type="button" data-nav-target="index.html">返回</button></body></html>';

    let step = 0;
    let capturedTailReadResult: Record<string, unknown> | null = null;
    let capturedFailedBatchResult: Record<string, unknown> | null = null;

    const agentModel = new MockLanguageModelV1({
      doStream: async (opts) => {
        step += 1;
        if (step === 1) {
          // Read tail <script> lines using outline line range
          const scriptStart = outline.scriptBlocks[0].startLine;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-read-tail',
                  toolName: 'read_html',
                  args: JSON.stringify({
                    filePath: 'index.html',
                    startLine: scriptStart,
                    endLine: outline.totalLines,
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 500, completionTokens: 40 },
                },
              ],
            }),
          };
        }
        if (step === 2) {
          const lastToolMsg = [...opts.prompt].reverse().find((m) => m.role === 'tool');
          if (lastToolMsg && lastToolMsg.role === 'tool') {
            capturedTailReadResult = lastToolMsg.content[0]?.result as Record<string, unknown>;
          }
          // Try an intentionally failing atomic batch (patch #1 valid, patch #2 missing) -> must roll back patch #1!
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-batch-fail',
                  toolName: 'patch_html',
                  args: JSON.stringify({
                    filePath: 'index.html',
                    label: '测试原子回滚',
                    patches: [
                      {
                        dataOdId: 'od-42',
                        replace:
                          '<button type="button" class="cta-btn" data-od-id="od-42">临时不可落盘文案</button>',
                      },
                      {
                        selector: '#non-existent-element',
                        replace: '<div>missing</div>',
                      },
                    ],
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 550, completionTokens: 60 },
                },
              ],
            }),
          };
        }
        if (step === 3) {
          const lastToolMsg = [...opts.prompt].reverse().find((m) => m.role === 'tool');
          if (lastToolMsg && lastToolMsg.role === 'tool') {
            capturedFailedBatchResult = lastToolMsg.content[0]?.result as Record<string, unknown>;
          }
          // Now apply a valid 3-operation atomic batch (dataOdId + CSS selector + whitespace-drifted tail JS edit)
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-batch-ok',
                  toolName: 'patch_html',
                  args: JSON.stringify({
                    filePath: 'index.html',
                    label: '升级冷链调拨抽屉与计价系数',
                    patches: [
                      {
                        dataOdId: 'od-42',
                        replace:
                          '<button type="button" class="cta-btn" data-od-id="od-42">发起加急冷链调拨</button>',
                      },
                      {
                        selector: 'dialog#checkout-drawer > .drawer-inner',
                        replaceMode: 'inner',
                        replace: '<h3>加急冷链仓调拨单</h3>',
                      },
                      {
                        // Intentionally omit leading 4-space indentation to verify whitespace-tolerant patch past 48KB!
                        search:
                          'const recalculateBatchTotals = (multiplier = 1) => {\nreturn Number((ledgerState.selectedBatch * 128.5 * multiplier).toFixed(2));\n};',
                        replace:
                          '    const recalculateBatchTotals = (multiplier = 1.15) => {\n      return Number((ledgerState.selectedBatch * 128.5 * multiplier).toFixed(2));\n    };',
                      },
                    ],
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 600, completionTokens: 90 },
                },
              ],
            }),
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已完成加急冷链调拨按钮、抽屉标题与计价逻辑更新。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 650, completionTokens: 30 },
              },
            ],
          }),
        };
      },
    });

    const res = await streamCloudDesignAgent(
      project,
      {
        projectId: project.id,
        stage: 'prototype',
        prompt: '把新建调拨改为加急冷链调拨，并同步更新抽屉标题与默认计价系数 1.15',
      },
      () => {},
      undefined,
      { model: agentModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );

    assert.equal(capturedTailReadResult?.ok, true);
    assert.ok(String(capturedTailReadResult?.html || '').includes('recalculateBatchTotals'));

    assert.equal(capturedFailedBatchResult?.ok, false);
    assert.equal(capturedFailedBatchResult?.failedPatchIndex, 1);

    const updatedHtml = res.project.files['index.html'];
    assert.ok(updatedHtml.length > 55_000, 'Full >55KB HTML file must remain intact without truncation');
    assert.equal(updatedHtml.includes('临时不可落盘文案'), false, 'Failed batch must roll back atomically');
    assert.ok(updatedHtml.includes('发起加急冷链调拨'));
    assert.ok(updatedHtml.includes('<div class="drawer-inner"><h3>加急冷链仓调拨单</h3></div>'));
    assert.ok(updatedHtml.includes('multiplier = 1.15'));
    assert.ok(updatedHtml.includes('window.__HIDESIGN_SET_STATE__'));
  });
});

test('P0-A4: Anthropic & OpenRouter Prompt Caching injects cache_control: { type: "ephemeral" } on static system specification prefix', async () => {
  assert.equal(shouldUseExplicitPromptCacheControl('anthropic', 'claude-sonnet-4-20250514'), true);
  assert.equal(shouldUseExplicitPromptCacheControl('openrouter', 'anthropic/claude-sonnet-4'), true);
  assert.equal(shouldUseExplicitPromptCacheControl('openrouter', 'google/gemini-2.5-pro'), true);
  assert.equal(shouldUseExplicitPromptCacheControl('openrouter', 'openai/gpt-4.1'), false);
  assert.equal(
    shouldUseExplicitPromptCacheControl(
      'openrouter',
      'anthropic/claude-sonnet-4',
      'https://custom-oneapi.example.com/v1'
    ),
    false,
    'Custom non-OpenRouter gateways must keep single-string system message compatibility'
  );
  assert.equal(shouldUseExplicitPromptCacheControl('openai', 'gpt-4o'), false);
  assert.equal(shouldUseExplicitPromptCacheControl('deepseek', 'deepseek-chat'), false);

  // 1. OpenRouter wire-body transformer collapses segmented system messages into multipart cache_control content
  const openRouterTransformed = injectOpenAiCompatibleReasoningMessages(
    JSON.stringify({
      model: 'anthropic/claude-sonnet-4',
      messages: [
        { role: 'system', content: 'STATIC_DESIGN_SYSTEM_SPEC' },
        { role: 'system', content: 'DYNAMIC_PROJECT_STATE' },
        { role: 'user', content: 'Build screen' },
      ],
    }),
    [
      {
        role: 'system',
        content: 'STATIC_DESIGN_SYSTEM_SPEC',
        providerMetadata: {
          anthropic: { cacheControl: { type: 'ephemeral' } },
          openrouter: { cacheControl: { type: 'ephemeral' } },
        },
      },
      {
        role: 'system',
        content: 'DYNAMIC_PROJECT_STATE',
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'Build screen' }],
      },
    ],
    {
      provider: 'openrouter',
      modelId: 'anthropic/claude-sonnet-4',
      isNativeOpenAi: false,
      isOpenRouterOfficial: true,
    }
  );
  const parsedOr = JSON.parse(openRouterTransformed) as {
    messages: Array<{ role: string; content: unknown }>;
  };
  assert.equal(parsedOr.messages.length, 2);
  assert.equal(parsedOr.messages[0].role, 'system');
  assert.deepEqual(parsedOr.messages[0].content, [
    {
      type: 'text',
      text: 'STATIC_DESIGN_SYSTEM_SPEC',
      cache_control: { type: 'ephemeral' },
    },
    {
      type: 'text',
      text: 'DYNAMIC_PROJECT_STATE',
    },
  ]);

  // 2. End-to-end real @ai-sdk/anthropic wire payload over local HTTP server verifies max_tokens: 32000 AND system[0].cache_control
  await withIsolatedDataDir(async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const sse = [
          'event: message_start',
          `data: ${JSON.stringify({
            type: 'message_start',
            message: {
              id: 'msg_test_1',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-20250514',
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 1200, output_tokens: 1 },
            },
          })}`,
          '',
          'event: content_block_start',
          `data: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          })}`,
          '',
          'event: content_block_delta',
          `data: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: '缓存前缀校验通过。' },
          })}`,
          '',
          'event: content_block_stop',
          `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
          '',
          'event: message_delta',
          `data: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 12 },
          })}`,
          '',
          'event: message_stop',
          `data: ${JSON.stringify({ type: 'message_stop' })}`,
          '',
        ].join('\n');
        res.end(sse);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const prevAllowLoopback = process.env.HIDESIGN_ALLOW_LOOPBACK_BYOK;
    process.env.HIDESIGN_ALLOW_LOOPBACK_BYOK = 'true';

    try {
      const resolved = resolveCloudModel({
        provider: 'anthropic',
        apiKey: 'sk-ant-test-key',
        model: 'claude-sonnet-4-20250514',
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      });
      assert.ok(resolved);

      const projA = makeProject('Project Alpha');
      projA.productGraph.brief = '首个业务简报';

      const projB = makeProject('Project Beta');
      projB.productGraph.brief = '完全不同的第二个业务简报';

      await streamCloudDesignAgent(
        projA,
        { projectId: projA.id, stage: 'prototype', prompt: '你好 A' },
        () => {},
        undefined,
        resolved
      );
      await streamCloudDesignAgent(
        projB,
        { projectId: projB.id, stage: 'prototype', prompt: '你好 B' },
        () => {},
        undefined,
        resolved
      );

      assert.equal(capturedBodies.length, 2);
      const bodyA = capturedBodies[0];
      const bodyB = capturedBodies[1];
      assert.equal(bodyA.max_tokens, 32000, 'Direct Anthropic must receive explicit max_tokens: 32000');
      const sysA = bodyA.system as Array<{
        type: string;
        text: string;
        cache_control?: { type: string };
      }>;
      const sysB = bodyB.system as Array<{
        type: string;
        text: string;
        cache_control?: { type: string };
      }>;
      assert.equal(Array.isArray(sysA), true);
      assert.equal(sysA.length, 2);
      assert.deepEqual(sysA[0].cache_control, { type: 'ephemeral' });
      assert.equal(sysA[1].cache_control, undefined);
      assert.equal(
        sysA[0].text,
        sysB[0].text,
        'Static cached system segment must be 100% byte-identical across differing project briefs'
      );
      assert.notEqual(
        sysA[1].text,
        sysB[1].text,
        'Dynamic system segment carries per-project brief differences'
      );
    } finally {
      if (prevAllowLoopback === undefined) delete process.env.HIDESIGN_ALLOW_LOOPBACK_BYOK;
      else process.env.HIDESIGN_ALLOW_LOOPBACK_BYOK = prevAllowLoopback;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test('P0-A5 (Review Regression): validateModuleScriptSyntax supports Unicode ECMAScript identifiers in import/export declarations', () => {
  const unicodeModuleErr = validateModuleScriptSyntax(`
    import 默认图表, { 渲染曲线 as 绘制趋势 } from './charts.mjs';
    export const 默认配置 = { 阈值: 95 };
    export async function 刷新看板() {
      const 数据 = await Promise.resolve(默认配置);
      return 绘制趋势 ? 默认图表 : 数据;
    }
  `);
  assert.equal(unicodeModuleErr, null);

  const unicodeBrokenErr = validateModuleScriptSyntax(`
    export const 默认配置 = { 阈值: ;
  `);
  assert.notEqual(unicodeBrokenErr, null);
});
