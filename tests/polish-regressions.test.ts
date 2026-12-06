import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractPaletteFromVisionResponse,
  formatCurrentDateContext,
  loadTemplateGuide,
  normalizeAgentSketchElements,
  sanitizeSketchLabel,
  summarizeSketchForPrompt,
} from '../packages/agent-core/src/index';
import {
  computeSketchContentRev,
  sanitizeExcalidrawSceneJson,
  sanitizeProjectSketchMetadata,
} from '../packages/shared/src/index';

test('extractPaletteFromVisionResponse parses leading JSON palette fence and cleans DESIGN.md', () => {
  const raw = [
    '```json',
    '{"bg":"#f7f5f0","surface":"#ffffff","fg":"#1c2320","muted":"#6c706a","accent":"#d95d39","radiusPx":12}',
    '```',
    '',
    '# 森系看板设计规范',
    '## 色彩系统',
    '- 主背景 `#f7f5f0`',
  ].join('\n');

  const res = extractPaletteFromVisionResponse(raw);
  assert.equal(res.palette.bg, '#f7f5f0');
  assert.equal(res.palette.surface, '#ffffff');
  assert.equal(res.palette.fg, '#1c2320');
  assert.equal(res.palette.muted, '#6c706a');
  assert.equal(res.palette.accent, '#d95d39');
  assert.equal(res.palette.radiusPx, 12);
  assert.ok(res.cleanedMarkdown.startsWith('# 森系看板设计规范'));
  assert.ok(!res.cleanedMarkdown.includes('```json'));
});

test('extractPaletteFromVisionResponse ignores invalid hex strings and falls back gracefully', () => {
  const raw = '```json\n{"bg":"javascript:alert(1)","accent":"#13382c","radiusPx":999}\n```\n# Spec';
  const res = extractPaletteFromVisionResponse(raw);
  assert.equal(res.palette.bg, undefined);
  assert.equal(res.palette.accent, '#13382c');
  assert.equal(res.palette.radiusPx, undefined);
  assert.equal(res.cleanedMarkdown, '# Spec');
});

test('normalizeAgentSketchElements tolerates LLM schema quirks (aliases, nullish fields, object roundness, >80 items)', () => {
  const raw = [
    { type: 'frame', x: 10, y: 20, width: 390, height: 844, fillStyle: 'none', roundness: { type: 3 }, label: '01 首页' },
    { type: 'circle', x: 50, y: 60, width: null, height: null, roughness: null },
    { type: 'divider', x: 20, y: 120, width: 350, height: 0 },
    { type: 'label', x: 40, y: 140, text: '打卡列表', fontSize: 18 },
    ...Array.from({ length: 90 }, (_, i) => ({
      type: 'card',
      x: 40,
      y: 180 + i * 20,
      width: 200,
      height: 44,
      label: `卡片 ${i}`,
    })),
  ];

  const normalized = normalizeAgentSketchElements(raw);
  assert.equal(normalized.length, 94);
  assert.equal(normalized[0].type, 'rectangle');
  assert.equal(normalized[0].fillStyle, 'solid');
  assert.deepEqual(normalized[0].roundness, { type: 3 });
  assert.equal(normalized[1].type, 'ellipse');
  assert.equal(normalized[2].type, 'line');
  assert.equal(normalized[3].type, 'text');
});

test('formatCurrentDateContext and sanitizeSketchLabel strip stale whiteboard datelines while keeping real UI copy', () => {
  const fixedNow = new Date('2026-11-25T03:00:00Z');
  const ctx = formatCurrentDateContext(fixedNow);
  assert.equal(ctx.isoDate, '2026-11-25');
  assert.equal(ctx.year, 2026);
  assert.match(ctx.zhDate, /^2026年11月25日/);

  // Real stale stamps observed in user projects must be dropped or cleaned
  assert.equal(sanitizeSketchLabel('2024-06-11 / 390×844 / LO-FI', fixedNow), '');
  assert.equal(sanitizeSketchLabel('2026-04-09 · DESKTOP · LO-FI', fixedNow), '');
  assert.equal(sanitizeSketchLabel('DATE 2023-05-12 · DEVICE DESKTOP 1440 · FIDELITY LOW', fixedNow), '');
  assert.equal(sanitizeSketchLabel('WIREFRAME v0.1 · MOBILE', fixedNow), '');
  assert.equal(sanitizeSketchLabel('MOBILE · LO-FI · v0.2', fixedNow), '');
  assert.equal(sanitizeSketchLabel('2026-11-25 · 桌面端 1440 · 低保真', fixedNow), '');
  assert.equal(sanitizeSketchLabel('2026年11月25日 · 桌面端 · 线框图', fixedNow), '');
  assert.equal(sanitizeSketchLabel('日期：2026-11-25 · 设备 桌面端 · 保真度 低', fixedNow), '');
  assert.equal(sanitizeSketchLabel('DATE 2026-06-23\nDEVICE IPHONE 390×844\nFIDELITY LOW · GREYBOX', fixedNow), '');
  assert.equal(sanitizeSketchLabel('三屏流程 + 常驻播放器 · 2025', fixedNow), '三屏流程 + 常驻播放器');
  assert.equal(sanitizeSketchLabel('三屏流程 + 常驻播放器 · 2026', fixedNow), '三屏流程 + 常驻播放器');
  assert.equal(sanitizeSketchLabel('余温咖啡 · 2026-04-09 · DESKTOP · LO-FI', fixedNow), '余温咖啡');
  assert.equal(sanitizeSketchLabel('排产台 — WIREFRAME v0.1 · 2026-04-09', fixedNow), '排产台');
  assert.equal(sanitizeSketchLabel('主理人排产台（2026-04-09）', fixedNow), '主理人排产台');
  assert.equal(sanitizeSketchLabel('主理人排产台 (WIREFRAME v1.0)', fixedNow), '主理人排产台');

  // Legitimate domain copy, nav items & durations must remain untouched
  assert.equal(sanitizeSketchLabel('02:41:07 / 03:12:40 · 剩余 31:33', fixedNow), '02:41:07 / 03:12:40 · 剩余 31:33');
  assert.equal(sanitizeSketchLabel('今日完成 3/4', fixedNow), '今日完成 3/4');
  assert.equal(sanitizeSketchLabel('2024 年度财务复盘', fixedNow), '2024 年度财务复盘');
  assert.equal(sanitizeSketchLabel('移动端菜单入口', fixedNow), '移动端菜单入口');
  assert.equal(sanitizeSketchLabel('设备', fixedNow), '设备');
  assert.equal(sanitizeSketchLabel('日期', fixedNow), '日期');
  assert.equal(sanitizeSketchLabel('版本', fixedNow), '版本');
  assert.equal(sanitizeSketchLabel('01 豆单      02 按月配豆      03 冲煮记录', fixedNow), '01 豆单      02 按月配豆      03 冲煮记录');

  // normalizeAgentSketchElements drops standalone stale dateline text & metadata stamp pill boxes
  const cleaned = normalizeAgentSketchElements(
    [
      { type: 'text', x: 20, y: 10, text: '2024-06-11 / 390×844 / LO-FI' },
      { type: 'rectangle', x: 20, y: 40, width: 160, height: 32, label: 'WIREFRAME v0.1' },
      { type: 'rectangle', x: 20, y: 40, width: 420, height: 44, label: '2026-11-25 · 桌面端 1440 · 低保真' },
      { type: 'text', x: 20, y: 90, text: '三屏流程 + 常驻播放器 · 2025' },
      { type: 'rectangle', x: 20, y: 140, width: 320, height: 500, label: '01 发现页' },
    ],
    'wireframe-sketch',
    fixedNow
  );
  assert.equal(cleaned.length, 2);
  assert.equal(cleaned[0].text, '三屏流程 + 常驻播放器');
  assert.deepEqual(cleaned[1].label, { text: '01 发现页' });
});

test('sanitizeExcalidrawSceneJson, summarizeSketchForPrompt, and sanitizeProjectSketchMetadata clean persisted hydrated Excalidraw scenes', async () => {
  const hydratedSceneJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 't-title', type: 'text', x: 40, y: 14, width: 245, height: 38, text: '余温咖啡 · 排产台', originalText: '余温咖啡 · 排产台', containerId: null, boundElements: [] },
      { id: 'r-pill', type: 'rectangle', x: 430, y: 22, width: 180, height: 35, boundElements: [{ type: 'text', id: 't-pill' }] },
      { id: 't-pill', type: 'text', x: 440, y: 27, width: 160, height: 25, text: 'WIREFRAME v0.1', originalText: 'WIREFRAME v0.1', containerId: 'r-pill', boundElements: [] },
      { id: 't-meta', type: 'text', x: 1030, y: 22, width: 190, height: 15, text: '2026-04-09 · DESKTOP · LO-FI', originalText: '2026-04-09 · DESKTOP · LO-FI', containerId: null, boundElements: [] },
      { id: 't-sub', type: 'text', x: 40, y: 60, width: 320, height: 18, text: '三屏流程 + 常驻播放器 · 2025', originalText: '三屏流程 + 常驻播放器 · 2025', containerId: null, boundElements: [] },
      { id: 'r-screen', type: 'rectangle', x: 40, y: 120, width: 960, height: 600, boundElements: [] },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });

  const { json, changed } = sanitizeExcalidrawSceneJson(hydratedSceneJson);
  assert.equal(changed, true);
  const parsed = JSON.parse(json) as { elements: Array<{ id: string; text?: string; originalText?: string }> };
  assert.deepEqual(
    parsed.elements.map((e) => e.id),
    ['t-title', 't-sub', 'r-screen'],
    'Should drop standalone date/LO-FI text AND both the WIREFRAME v0.1 bound text and its decorative pill rectangle'
  );
  assert.equal(parsed.elements[1].text, '三屏流程 + 常驻播放器');
  assert.equal(parsed.elements[1].originalText, '三屏流程 + 常驻播放器');

  // Prompt summary must never leak stale stamps back into LLM context
  const summary = summarizeSketchForPrompt(hydratedSceneJson);
  assert.ok(summary.includes('余温咖啡 · 排产台'));
  assert.ok(!summary.includes('2026-04-09'));
  assert.ok(!summary.includes('LO-FI'));
  assert.ok(!summary.includes('WIREFRAME v0.1'));

  // sanitizeProjectSketchMetadata keeps prototypeSyncedSketchRev aligned so no false drift banner appears
  const oldRev = computeSketchContentRev(hydratedSceneJson);
  const sanitizedProj = sanitizeProjectSketchMetadata({
    sketchSceneJson: hydratedSceneJson,
    stageSync: { prototypeSyncedSketchRev: oldRev },
  });
  const newRev = computeSketchContentRev(sanitizedProj.sketchSceneJson);
  assert.notEqual(newRev, oldRev);
  assert.equal(sanitizedProj.stageSync?.prototypeSyncedSketchRev, newRev);

  // loadTemplateGuide strips YAML frontmatter (no example_prompt / fidelity / platform metadata leaked)
  const guide = await loadTemplateGuide('wireframe-sketch');
  assert.ok(guide.startsWith('# Wireframe Sketch Skill'));
  assert.ok(!guide.includes('example_prompt'));
  assert.ok(!guide.includes('WIREFRAME v0.1'));
  assert.ok(!guide.includes('2026-04-18'));
});
