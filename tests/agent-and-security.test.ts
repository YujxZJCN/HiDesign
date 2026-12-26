import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeSlug } from '../packages/agent-core/src/assetsLoader.ts';
import {
  applySearchReplacePatch,
  auditPrototypeHtml,
  buildConversationHistory,
  extractHtmlBlock,
  getAllowedToolsForStage,
  ModelNotConfiguredError,
  normalizeAgentSketchElements,
  streamCloudDesignAgent,
} from '../packages/agent-core/src/orchestrator.ts';
import {
  isDailyRunQuotaExceeded,
  parseDailyRunLimit,
  type AgentStreamEvent,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  formatModelErrorForUser,
  isImageUnsupportedError,
  isVisionCapableModel,
} from '../packages/agent-core/src/modelRouter.ts';
import {
  checkRateLimit,
  getDailyRunLimit,
  getWorkspaceUsage,
  recordWorkspaceUsage,
  resetRateLimitStoreForTests,
} from '../packages/agent-core/src/rateLimit.ts';

test('assertSafeSlug accepts valid slugs and blocks path traversal attacks', () => {
  assert.equal(assertSafeSlug('vercel'), 'vercel');
  assert.equal(assertSafeSlug('custom-my-brand-1234'), 'custom-my-brand-1234');
  assert.equal(assertSafeSlug('Claude'), 'claude');

  for (const malicious of [
    '../etc/passwd',
    '..\\windows\\system32',
    'a/b',
    '../../package.json',
    '-leading-dash',
    '',
    'slug with spaces',
    'foo%2fbar',
  ]) {
    assert.throws(() => assertSafeSlug(malicious), /Invalid/);
  }
});

test('buildConversationHistory preserves multi-turn context and respects maxTurns', () => {
  const messages = Array.from({ length: 14 }, (_, idx) => ({
    id: `m-${idx}`,
    role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    stage: 'prototype' as const,
    content: `Turn ${idx} message`,
    actionsTaken: idx % 2 === 1 ? [`更新 index.html (${idx})`] : undefined,
    quotedContext: idx === 12 ? '顶部主按钮' : undefined,
    createdAt: new Date().toISOString(),
  }));

  const history = buildConversationHistory(messages, 6);
  assert.equal(history.length, 6);
  assert.equal(history[0].role, 'user');
  assert.match(String(history[4].content), /\[Quoted: 顶部主按钮\]/);
  assert.match(String(history[5].content), /\[Executed: 更新 index\.html \(13\)\]/);
});

test('applySearchReplacePatch and extractHtmlBlock handle exact edits and markdown fences', () => {
  const src = '<div><h1>旧标题</h1><button>提交</button></div>';
  const hit = applySearchReplacePatch(src, '<h1>旧标题</h1>', '<h1>新标题</h1>');
  assert.equal(hit.ok, true);
  assert.equal(hit.html, '<div><h1>新标题</h1><button>提交</button></div>');

  const miss = applySearchReplacePatch(src, '<h2>不存在</h2>', '<h2>替换</h2>');
  assert.equal(miss.ok, false);
  assert.equal(miss.html, src);

  const fenced = '说明如下：\n```html\n<!doctype html><html><body>OK</body></html>\n```';
  assert.equal(extractHtmlBlock(fenced), '<!doctype html><html><body>OK</body></html>');
});

test('streamCloudDesignAgent rejects strictly with ModelNotConfiguredError when no API key is configured', async () => {
  const savedKeys = {
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    GOOGLE_GENERATIVE_AI_API_KEY: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  };
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;

  const blankProject: ProjectRecord = {
    id: 'proj-unconfigured-test',
    workspaceId: 'ws-test',
    name: 'Hi',
    slug: 'hi',
    activeStage: 'sketch',
    activeScreenFilePath: 'index.html',
    shareSlug: 'hi-live',
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: 'Hi',
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      tensionCards: [],
      genuiSurfaces: [],
      screens: [],
    },
    files: {},
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: new Date().toISOString(),
  };

  const emitted: AgentStreamEvent[] = [];
  try {
    await assert.rejects(
      () =>
        streamCloudDesignAgent(
          blankProject,
          { projectId: blankProject.id, stage: 'sketch', prompt: '好的' },
          (ev) => emitted.push(ev)
        ),
      (err: unknown) => err instanceof ModelNotConfiguredError && err.code === 'MODEL_NOT_CONFIGURED'
    );
    assert.equal(emitted.length, 0, 'must emit zero fake thinking/tool/project events without API key');
    assert.equal(Object.keys(blankProject.files).length, 0);
    assert.equal(blankProject.productGraph.tensionCards.length, 0);
  } finally {
    for (const [k, v] of Object.entries(savedKeys)) {
      if (v !== undefined) process.env[k] = v;
    }
  }
});

test('checkRateLimit enforces sliding-window limits and tracks workspace usage', async () => {
  const savedLimit = process.env.HIDESIGN_DAILY_RUN_LIMIT;
  delete process.env.HIDESIGN_DAILY_RUN_LIMIT;
  resetRateLimitStoreForTests();
  try {
    const r1 = await checkRateLimit('ws-test-rl', 2, 60);
    const r2 = await checkRateLimit('ws-test-rl', 2, 60);
    const r3 = await checkRateLimit('ws-test-rl', 2, 60);

    assert.equal(r1.allowed, true);
    assert.equal(r1.remaining, 1);
    assert.equal(r2.allowed, true);
    assert.equal(r2.remaining, 0);
    assert.equal(r3.allowed, false);
    assert.equal(r3.remaining, 0);

    // Default (unset HIDESIGN_DAILY_RUN_LIMIT): unlimited daily cap, stats still tracked
    assert.equal(getDailyRunLimit(), null);
    const u1 = recordWorkspaceUsage('ws-test-rl', 420);
    assert.equal(u1.agentRuns, 1);
    assert.equal(u1.estimatedTokens, 420);
    assert.equal(u1.dailyRunLimit, null);
    assert.equal(u1.remainingRuns, null);

    // Empty, <= 0, sub-1 decimal, and invalid values remain unlimited
    for (const raw of ['', '   ', '0', '-5', '0.7', 'not-a-number']) {
      process.env.HIDESIGN_DAILY_RUN_LIMIT = raw;
      assert.equal(getDailyRunLimit(), null);
      const cur = getWorkspaceUsage('ws-test-rl');
      assert.equal(cur.dailyRunLimit, null);
      assert.equal(cur.remainingRuns, null);
      assert.equal(cur.agentRuns, 1);
    }

    // Explicit positive number (floored via Math.floor) enables finite dailyRunLimit / remainingRuns
    process.env.HIDESIGN_DAILY_RUN_LIMIT = '3.8';
    assert.equal(getDailyRunLimit(), 3);
    const u2 = recordWorkspaceUsage('ws-test-rl', 180);
    assert.equal(u2.agentRuns, 2);
    assert.equal(u2.estimatedTokens, 600);
    assert.equal(u2.dailyRunLimit, 3);
    assert.equal(u2.remainingRuns, 1);
    assert.ok(u2.remainingRuns !== null && u2.dailyRunLimit !== null && u2.remainingRuns < u2.dailyRunLimit);

    const u3 = recordWorkspaceUsage('ws-test-rl', 100);
    assert.equal(u3.agentRuns, 3);
    assert.equal(u3.remainingRuns, 0);

    const u4 = recordWorkspaceUsage('ws-test-rl', 50);
    assert.equal(u4.agentRuns, 4);
    assert.equal(u4.remainingRuns, 0);

    // Non-finite / negative token counts must sanitize to 0 and never poison counters with NaN
    const uNaN = recordWorkspaceUsage('ws-test-rl', Number.NaN);
    assert.equal(uNaN.agentRuns, 5);
    assert.equal(uNaN.estimatedTokens, 750);
    const uInf = recordWorkspaceUsage('ws-test-rl', Number.POSITIVE_INFINITY);
    assert.equal(uInf.agentRuns, 6);
    assert.equal(uInf.estimatedTokens, 750);
    const uNeg = recordWorkspaceUsage('ws-test-rl', -42);
    assert.equal(uNeg.agentRuns, 7);
    assert.equal(uNeg.estimatedTokens, 750);

    // parseDailyRunLimit & isDailyRunQuotaExceeded edge-case guards
    assert.equal(parseDailyRunLimit(undefined), null);
    assert.equal(parseDailyRunLimit(null), null);
    assert.equal(parseDailyRunLimit('0.99'), null);
    assert.equal(parseDailyRunLimit('Infinity'), null);
    assert.equal(parseDailyRunLimit('12.9'), 12);
    assert.equal(isDailyRunQuotaExceeded({ dailyRunLimit: null, remainingRuns: null }), false);
    assert.equal(isDailyRunQuotaExceeded({ dailyRunLimit: null, remainingRuns: 0 }), false);
    assert.equal(isDailyRunQuotaExceeded({ dailyRunLimit: Number.POSITIVE_INFINITY, remainingRuns: 0 }), false);
    assert.equal(isDailyRunQuotaExceeded({ dailyRunLimit: 5, remainingRuns: 1 }), false);
    assert.equal(isDailyRunQuotaExceeded({ dailyRunLimit: 5, remainingRuns: 0 }), true);
  } finally {
    if (savedLimit === undefined) delete process.env.HIDESIGN_DAILY_RUN_LIMIT;
    else process.env.HIDESIGN_DAILY_RUN_LIMIT = savedLimit;
    resetRateLimitStoreForTests();
  }
});

test('normalizeAgentSketchElements builds valid freeform Excalidraw skeletons with labels and arrows', () => {
  const elements = normalizeAgentSketchElements(
    [
      { type: 'rectangle', x: 100, y: 80, width: 320, height: 180, label: '预约挂号卡片', backgroundColor: '#f8f8f7' },
      { type: 'diamond', x: 500, y: 120, width: 140, height: 100, label: '是否初诊?' },
      { type: 'arrow', x: 420, y: 170, width: 80, height: 0, label: '下一步' },
      { type: 'ellipse', x: 700, y: 130, width: 120, height: 80, label: '完成预约' },
      { type: 'text', x: 100, y: 30, text: '宠物医院预约流程' },
    ],
    'wireframe-greybox'
  );

  const rects = elements.filter((e) => e.type === 'rectangle');
  const diamonds = elements.filter((e) => e.type === 'diamond');
  const arrows = elements.filter((e) => e.type === 'arrow');
  const ellipses = elements.filter((e) => e.type === 'ellipse');
  const texts = elements.filter((e) => e.type === 'text');

  assert.equal(rects.length, 1);
  assert.equal(diamonds.length, 1);
  assert.equal(arrows.length, 1);
  assert.equal(ellipses.length, 1);
  assert.equal(texts.length, 1);
  assert.deepEqual((rects[0] as { label?: { text: string } }).label, { text: '预约挂号卡片' });
  assert.deepEqual((arrows[0] as { label?: { text: string } }).label, { text: '下一步' });
  assert.equal((rects[0] as { roughness?: number }).roughness, 0, 'wireframe-greybox should use crisp roughness=0');

  const sketchElements = normalizeAgentSketchElements(
    [{ type: 'rectangle', x: 10, y: 10, width: 200, height: 100, label: '手绘风格' }],
    'wireframe-sketch'
  );
  assert.equal((sketchElements[0] as { roughness?: number }).roughness, 1);
});

test('isVisionCapableModel, explicit override, and formatModelErrorForUser classify providers accurately', () => {
  assert.equal(isVisionCapableModel('openrouter', 'anthropic/claude-sonnet-4'), true);
  assert.equal(isVisionCapableModel('google', 'gemini-2.5-flash'), true);
  assert.equal(isVisionCapableModel('openai', 'gpt-4o'), true);
  assert.equal(isVisionCapableModel('openai', 'gpt-5.2-pro'), true);
  assert.equal(isVisionCapableModel('deepseek', 'deepseek-flash'), true);
  assert.equal(isVisionCapableModel('deepseek', 'deepseek-chat'), false);
  assert.equal(isVisionCapableModel('deepseek', 'deepseek-reasoner'), false);
  assert.equal(isVisionCapableModel('openrouter', 'deepseek/deepseek-v3'), false);

  // Explicit probed or manual overrides must always win over name heuristics
  assert.equal(isVisionCapableModel('deepseek', 'deepseek-chat', true), true);
  assert.equal(isVisionCapableModel('openai', 'gpt-4o', false), false);
  assert.equal(isImageUnsupportedError(new Error('400 model does not support image_url content')), true);
  assert.equal(isImageUnsupportedError(new Error('429 Too Many Requests')), false);

  const authErr = formatModelErrorForUser(new Error('401 Unauthorized: Invalid API key'), 'openai', 'gpt-4o');
  assert.match(authErr.error, /认证失败/);
  assert.match(authErr.hint, /模型配置/);

  const quotaErr = formatModelErrorForUser(new Error('402 Insufficient credits'), 'openrouter', 'claude');
  assert.match(quotaErr.error, /余额不足/);

  const rateErr = formatModelErrorForUser(new Error('429 Too Many Requests'), 'anthropic', 'claude');
  assert.match(rateErr.error, /频率限制/);
});

test('getAllowedToolsForStage strictly isolates stage write tools while allowing cross-stage handoff proposals', () => {
  const ideaTools = getAllowedToolsForStage('idea');
  assert.deepEqual(ideaTools, [
    'update_product_graph',
    'create_design_system',
    'update_design_system',
    'run_design_review',
    'resolve_critiques',
    'emit_genui_decision',
    'propose_stage_action',
  ]);
  assert.equal(ideaTools.includes('write_html'), false);
  assert.equal(ideaTools.includes('generate_wireframe_sketch'), false);
  assert.equal(ideaTools.includes('patch_sketch_elements'), false);

  const sketchTools = getAllowedToolsForStage('sketch');
  assert.deepEqual(sketchTools, [
    'generate_wireframe_sketch',
    'patch_sketch_elements',
    'run_design_review',
    'resolve_critiques',
    'emit_genui_decision',
    'propose_stage_action',
  ]);
  assert.equal(sketchTools.includes('write_html'), false);
  assert.equal(sketchTools.includes('create_design_system'), false);
  assert.equal(sketchTools.includes('update_design_system'), false);

  const protoTools = getAllowedToolsForStage('prototype');
  assert.ok(protoTools.includes('read_html'));
  assert.ok(protoTools.includes('write_html'));
  assert.ok(protoTools.includes('patch_html'));
  assert.ok(protoTools.includes('run_design_review'));
  assert.ok(protoTools.includes('propose_stage_action'));
  assert.equal(protoTools.includes('generate_wireframe_sketch'), false);
  assert.equal(protoTools.includes('patch_sketch_elements'), false);
  assert.equal(protoTools.includes('create_design_system'), false);
  assert.equal(protoTools.includes('update_design_system'), false);
});

test('auditPrototypeHtml blocks broken inline JS syntax, neutralizes root links, and flags missing nav targets', () => {
  const badJs = '<!doctype html><html><body><script>const x = {;</script></body></html>';
  const badRes = auditPrototypeHtml(badJs);
  assert.ok(badRes.syntaxError, 'broken inline JS must be caught before persisting');

  const leakyHtml = `<!doctype html><html><body>
    <a href="/">首页</a>
    <a href="/discover">发现</a>
    <button data-nav-target="player.html">播放器</button>
    <script>const ok = [1,2,3].map(n => n * 2);</script>
  </body></html>`;
  const auditRes = auditPrototypeHtml(leakyHtml, { 'index.html': leakyHtml });
  assert.equal(auditRes.syntaxError, undefined);
  assert.equal(auditRes.sanitizedHtml.includes('href="/"'), false, 'must neutralize bare href="/"');
  assert.equal(auditRes.sanitizedHtml.includes('href="/discover"'), false, 'must neutralize root-relative href');
  assert.ok(auditRes.sanitizedHtml.includes('href="#"'));
  assert.ok(auditRes.warnings.some((w) => w.includes('player.html')), 'must flag missing data-nav-target');

  // Block forbidden window.location.href redirects while allowing read-only window.location.search
  const redirectHtml =
    '<!doctype html><html><body><script>btn.onclick=()=>{ window.location.href = "index.html"; };</script></body></html>';
  const redirectRes = auditPrototypeHtml(redirectHtml);
  assert.ok(
    redirectRes.syntaxError && /forbidden location navigation/i.test(redirectRes.syntaxError),
    'must block window.location.href assignment'
  );

  const readOnlyLocHtml =
    '<!doctype html><html><body><script>const q = new URLSearchParams(window.location.search);</script></body></html>';
  const readOnlyRes = auditPrototypeHtml(readOnlyLocHtml);
  assert.equal(readOnlyRes.syntaxError, undefined, 'read-only window.location.search must stay allowed');
});
