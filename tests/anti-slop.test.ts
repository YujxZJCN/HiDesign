import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  formatAntiSlopWarningsForAgent,
  lintPrototypeAntiSlop,
  sanitizeAssistantReply,
  stripLeakedStagePrefix,
} from '../packages/shared/src/index.ts';
import {
  auditPrototypeHtml,
  createStreamPrefixSanitizer,
} from '../packages/agent-core/src/orchestrator.ts';
import { loadCraftGuide } from '../packages/agent-core/src/assetsLoader.ts';
import {
  createNewProject,
  listProjects,
} from '../packages/db/src/repository.ts';

function ids(html: string): string[] {
  return lintPrototypeAntiSlop(html).map((f) => f.id);
}

test('lintPrototypeAntiSlop handles empty, nullish, and commented inputs safely', () => {
  assert.deepEqual(lintPrototypeAntiSlop(''), []);
  assert.deepEqual(lintPrototypeAntiSlop('   \n\t '), []);
  assert.deepEqual(lintPrototypeAntiSlop(null), []);
  assert.deepEqual(lintPrototypeAntiSlop(undefined), []);
  assert.deepEqual(
    lintPrototypeAntiSlop('<!-- background: linear-gradient(135deg, #6366f1, #a855f7) --><p>正常文案</p>'),
    []
  );
});

test('lintPrototypeAntiSlop detects all P0 AI-slop visual & copy tells accurately', () => {
  // 1. Purple gradient (including nested rgba inside gradient) & keyword violet
  assert.ok(
    ids(
      `<style>.hero{background:linear-gradient(135deg, rgba(15,23,42,0.8), #7c3aed)}</style><h1>标题</h1>`
    ).includes('ai-purple-gradient')
  );
  assert.ok(
    ids(`<style>.hero{background:radial-gradient(circle, violet, #fff)}</style>`).includes(
      'ai-purple-gradient'
    )
  );

  // 2. Blue -> cyan trust gradient
  assert.ok(
    ids(`<style>.banner{background:linear-gradient(90deg,#2563eb,#06b6d4)}</style>`).includes(
      'trust-gradient'
    )
  );

  // 3. Gradient text
  assert.ok(
    ids(
      `<style>h1{background:linear-gradient(90deg,#111,#555);-webkit-background-clip:text;color:transparent}</style><h1>Title</h1>`
    ).includes('gradient-text')
  );

  // 4. Hardcoded Tailwind default indigo outside :root vs allowed inside :root / [data-theme]
  assert.ok(
    ids(`<style>.btn{background:#6366f1;color:#fff}</style><button class="btn">提交</button>`).includes(
      'ai-default-indigo'
    )
  );
  assert.equal(
    ids(
      `<style>:root{--accent:#6366f1}[data-theme="dark"]{--accent:#8b5cf6}.btn{background:var(--accent)}</style><button class="btn">提交</button>`
    ).includes('ai-default-indigo'),
    false,
    'Design-system tokens inside :root / [data-theme] must be allowed'
  );

  // 5. Emoji used as UI icon vs natural prose inside <p>
  assert.ok(ids(`<h2>✨ 核心功能</h2>`).includes('emoji-ui-icon'));
  assert.ok(ids(`<div class="feature-icon">🚀</div>`).includes('emoji-ui-icon'));
  assert.equal(
    ids(`<p>上周发布后收到不少反馈 ✨，团队整理了三条改进项。</p>`).includes('emoji-ui-icon'),
    false,
    'Prose paragraph emoji should not trigger UI icon warning'
  );

  // 6. Rounded card with thick left accent border vs rectangular blockquote
  assert.ok(
    ids(`<style>.kpi{border-left:4px solid var(--accent);border-radius:10px}</style>`).includes(
      'left-accent-card'
    )
  );
  assert.equal(
    ids(`<style>blockquote{border-left:3px solid #181715;border-radius:0}</style>`).includes(
      'left-accent-card'
    ),
    false,
    'Sharp-cornered blockquote must not be flagged as left-accent-card'
  );

  // 7. Invented hype metrics (EN & ZH)
  assert.ok(ids(`<p>10x faster delivery for every sprint</p>`).includes('invented-metric'));
  assert.ok(ids(`<p>帮助团队效率提升 300%，全员提速</p>`).includes('invented-metric'));
  assert.ok(ids(`<p>服务 50,000+ 家企业客户</p>`).includes('invented-metric'));

  // 8. Placeholder / filler copy (EN & ZH)
  assert.ok(ids(`<p>Lorem ipsum dolor sit amet</p>`).includes('filler-copy'));
  assert.ok(ids(`<h3>功能亮点一</h3>`).includes('filler-copy'));
  assert.ok(ids(`<span>张三（CEO）</span>`).includes('filler-copy'));

  // 9. Empty AI buzzword copy (EN & ZH)
  assert.ok(ids(`<p>一站式智能解决方案，全方位赋能企业数字化</p>`).includes('ai-buzzword-copy'));
  assert.ok(ids(`<p>Elevate your workflow with a seamless experience.</p>`).includes('ai-buzzword-copy'));
});

test('lintPrototypeAntiSlop detects all P1 craft issues without false positives on clean CSS', () => {
  // P1-1: ALL CAPS without letter-spacing vs adequate letter-spacing
  assert.ok(
    ids(`<style>.eyebrow{text-transform:uppercase;font-size:11px}</style>`).includes(
      'all-caps-no-tracking'
    )
  );
  assert.equal(
    ids(`<style>.eyebrow{text-transform:uppercase;letter-spacing:0.08em}</style>`).includes(
      'all-caps-no-tracking'
    ),
    false
  );

  // P1-2: CJK h1 with tight line-height (both CSS rule and inline style) vs safe 1.35 & Latin h1
  assert.ok(
    ids(`<style>h1{font-size:32px;line-height:1.08}</style><h1>设计工坊总览</h1>`).includes(
      'cjk-tight-display-leading'
    )
  );
  assert.ok(
    ids(`<h1 style="line-height: 1.05">产品路线图</h1>`).includes('cjk-tight-display-leading')
  );
  assert.equal(
    ids(`<style>h1{font-size:32px;line-height:1.35}</style><h1>设计工坊总览</h1>`).includes(
      'cjk-tight-display-leading'
    ),
    false
  );
  assert.equal(
    ids(`<style>h1{font-size:32px;line-height:1.08}</style><h1>Release Notes</h1>`).includes(
      'cjk-tight-display-leading'
    ),
    false
  );

  // P1-3: Ambient glow blur blob (>= 40px) vs subtle blur (4px)
  assert.ok(ids(`<style>.orb{filter:blur(64px)}</style>`).includes('ambient-glow-blob'));
  assert.equal(ids(`<style>.glass{filter:blur(4px)}</style>`).includes('ambient-glow-blob'), false);

  // P1-4: External placeholder image CDN
  assert.ok(
    ids(`<img src="https://images.unsplash.com/photo-123" alt="demo" />`).includes(
      'external-placeholder-cdn'
    )
  );

  // P1-5: Raw hex sprawl (> 16 raw hex outside :root)
  const sprawlRules = Array.from(
    { length: 18 },
    (_, i) => `.c${i}{color:#${String(i + 10).padStart(2, '0')}2233}`
  ).join('');
  assert.ok(ids(`<style>${sprawlRules}</style>`).includes('raw-hex-sprawl'));

  // P1-6: Inline var(--accent) overuse (> 6 times in body)
  const overused = Array.from({ length: 7 }, (_, i) => `<span style="color:var(--accent)">${i}</span>`).join('');
  assert.ok(ids(`<body>${overused}</body>`).includes('accent-overuse'));

  // P1-7: scrollIntoView()
  assert.ok(
    ids(`<script>document.getElementById('x').scrollIntoView({behavior:'smooth'});</script>`).includes(
      'scroll-into-view'
    )
  );
});

test('sanitizeAssistantReply strips leaked stage prefixes and robotic Chinese closings', () => {
  assert.equal(
    sanitizeAssistantReply('[Stage: idea] 已更新产品方向卡片并调整了首版范围。'),
    '已更新产品方向卡片并调整了首版范围。'
  );
  assert.equal(
    sanitizeAssistantReply('[Stage: prototype] [Stage: prototype] 已修复侧边栏间距。\n\n希望这能帮到您！'),
    '已修复侧边栏间距。'
  );
  assert.equal(
    sanitizeAssistantReply('页面已更新，新增筛选器状态。\n\n如果您还有任何问题，欢迎随时告诉我。'),
    '页面已更新，新增筛选器状态。'
  );
  assert.equal(
    sanitizeAssistantReply('保留正文中的普通说明：包含三个标签页。'),
    '保留正文中的普通说明：包含三个标签页。'
  );
  assert.equal(sanitizeAssistantReply(''), '');
});

test('auditPrototypeHtml surfaces antiSlopFindings and agent warnings alongside JS syntax validation', () => {
  const sloppyHtml = `<!doctype html>
<html lang="zh-CN"><head><style>
.hero { background: linear-gradient(135deg, #6366f1, #a855f7); }
h1 { line-height: 1.05; }
</style></head>
<body>
  <section class="hero">
    <h1>✨ 一站式智能解决方案</h1>
    <button id="go">立即体验</button>
  </section>
  <script>document.getElementById('go').addEventListener('click', function () { console.log('ok'); });</script>
</body></html>`;

  const audit = auditPrototypeHtml(sloppyHtml, ['index.html']);
  assert.equal(audit.syntaxError, undefined);
  assert.ok(audit.antiSlopFindings.length >= 4);
  assert.ok(audit.antiSlopFindings.some((f) => f.id === 'ai-purple-gradient'));
  assert.ok(audit.antiSlopFindings.some((f) => f.id === 'emoji-ui-icon'));
  assert.ok(audit.antiSlopFindings.some((f) => f.id === 'ai-buzzword-copy'));
  assert.ok(audit.antiSlopFindings.some((f) => f.id === 'cjk-tight-display-leading'));
  const formatted = formatAntiSlopWarningsForAgent(audit.antiSlopFindings);
  assert.ok(formatted.every((line) => line.startsWith('[Anti-Slop ')));
  assert.ok(audit.warnings.some((w) => w.includes('ai-purple-gradient')));
});

test('loadCraftGuide loads anti-AI-slop craft guides for prototype stage and stays isolated for idea/sketch', async () => {
  assert.equal(await loadCraftGuide('idea'), '');
  assert.equal(await loadCraftGuide('sketch'), '');
  const protoCraft = await loadCraftGuide('prototype');
  assert.match(protoCraft, /Anti-AI-Slop/i);
  assert.match(protoCraft, /Typography|color|State/i);
  assert.ok(protoCraft.length > 500, 'prototype craft guide should inject substantive craft rules');
});

test('fresh workspace starts blank without seeded projects and clean prototype HTML passes lintPrototypeAntiSlop with zero findings', async () => {
  const prevDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-antislop-blank-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  try {
    // Fresh workspace starts blank (no auto-seeded projects)
    const initial = await listProjects('ws-antislop-verify');
    assert.equal(initial.length, 0, 'fresh workspace must start blank without auto-seeded projects');

    const blank = await createNewProject('社区烘焙预约', '社区手工烘焙店当日出炉预约', {
      workspaceId: 'ws-antislop-verify',
    });
    assert.equal(Object.keys(blank.files).length, 0, 'new blank project must not pre-seed HTML screens');

    const cleanHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>社区烘焙预约</title>
  <style>
    :root { --bg: #faf9f5; --surface: #ffffff; --fg: #141413; --muted: #5e5d59; --accent: #c96442; --border: #e8e6dc; }
    body { margin: 0; background: var(--bg); color: var(--fg); font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; line-height: 1.6; }
    h1 { font-size: 24px; line-height: 1.35; letter-spacing: 0; }
    .btn { background: var(--accent); color: #faf9f5; border: none; padding: 8px 14px; border-radius: 8px; }
  </style>
</head>
<body>
  <main>
    <h1>今日出炉批次</h1>
    <p>全麦酸种面包 · 15:30 出炉 · 剩余 6 个</p>
    <button type="button" class="btn">预约到店自提</button>
  </main>
</body>
</html>`;
    assert.deepEqual(lintPrototypeAntiSlop(cleanHtml), []);
  } finally {
    if (prevDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('workspace UI craft invariants: zero Sparkles icons, clean CJK heading tracking, local audit wired', async () => {
  const repoRoot = path.resolve(process.cwd());
  const scanDirs = [
    path.join(repoRoot, 'apps/web/src'),
    path.join(repoRoot, 'packages/open-design-kit/src'),
  ];

  async function collectTsFiles(dir: string): Promise<string[]> {
    const out: string[] = [];
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await collectTsFiles(full)));
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        out.push(full);
      }
    }
    return out;
  }

  for (const dir of scanDirs) {
    const files = await collectTsFiles(dir);
    for (const file of files) {
      const content = await fs.readFile(file, 'utf8');
      assert.equal(
        /\bSparkles\b/.test(content),
        false,
        `Found cliché Sparkles icon reference in ${path.relative(repoRoot, file)}`
      );
    }
  }

  const globalsCss = await fs.readFile(path.join(repoRoot, 'apps/web/app/globals.css'), 'utf8');
  assert.match(globalsCss, /\.studio-title[\s\S]*?letter-spacing:\s*0\b/);
  assert.doesNotMatch(globalsCss, /\.studio-title[\s\S]*?letter-spacing:\s*-/);

  const modalsSrc = await fs.readFile(
    path.join(repoRoot, 'apps/web/src/components/StudioModals.tsx'),
    'utf8'
  );
  assert.match(modalsSrc, /lintPrototypeAntiSlop/);
  assert.match(modalsSrc, /data-hidesign-anti-slop-audit="true"/);

  const chatPaneSrc = await fs.readFile(
    path.join(repoRoot, 'apps/web/src/components/od/ProjectChatPane.tsx'),
    'utf8'
  );
  assert.match(chatPaneSrc, /sanitizeAssistantReply/);
  assert.match(chatPaneSrc, /stripLeakedStagePrefix/);

  const thumbSrc = await fs.readFile(
    path.join(repoRoot, 'apps/web/src/components/od/ProjectThumbnailCover.tsx'),
    'utf8'
  );
  assert.match(thumbSrc, /shrink-0 whitespace-nowrap">想法稿/);

  const linterSrc = await fs.readFile(
    path.join(repoRoot, 'packages/shared/src/antiSlopLint.ts'),
    'utf8'
  );
  assert.equal(/\(\?<=/.test(linterSrc), false, 'antiSlopLint must avoid ES2018 lookbehind for Safari compatibility');
});

test('lintPrototypeAntiSlop avoids false positives on backdrop-filter, brutalist B&W repeats, CSS IDs, and legitimate eyebrow tracking', () => {
  // backdrop-filter blur(>=40px) is glass frost, NOT an ambient glow orb
  assert.equal(
    ids(`<style>.nav{backdrop-filter:blur(40px);-webkit-backdrop-filter:blur(60px)}</style>`).includes(
      'ambient-glow-blob'
    ),
    false
  );
  // Real filter: blur(>=40px) inline and Tailwind blur-3xl MUST still trigger
  assert.ok(ids(`<div style="filter: blur(80px)"></div>`).includes('ambient-glow-blob'));
  assert.ok(ids(`<div class="absolute blur-3xl opacity-30"></div>`).includes('ambient-glow-blob'));

  // Repeated #000 / #fff + 3 grays (80 total occurrences) + ID selectors #fab / #cafe must NOT trigger raw-hex-sprawl
  const brutalistCss =
    Array.from({ length: 30 }, (_, i) => `.b${i}{color:#000;background:#fff;border-color:#8a8580}`).join('') +
    `#fab{display:flex}#cafe{padding:8px}#feed{margin:0}`;
  assert.equal(ids(`<style>${brutalistCss}</style>`).includes('raw-hex-sprawl'), false);

  // @media nested :root custom properties must stay exempt, while html .btn and html { background } MUST trigger
  assert.equal(
    ids(
      `<style>@media (prefers-color-scheme: dark){:root{--accent:#6366f1}}.btn{color:var(--accent)}</style>`
    ).includes('ai-default-indigo'),
    false
  );
  assert.ok(ids(`<style>html .btn{background:#6366f1}</style>`).includes('ai-default-indigo'));
  assert.ok(ids(`<style>html{background:#6366f1}</style>`).includes('ai-default-indigo'));

  // Legitimate 0.04em / 0.5px uppercase eyebrow tracking (Claude / OpenAI / Figma) passes
  assert.equal(
    ids(`<style>.eyebrow{text-transform:uppercase;letter-spacing:0.04em}</style>`).includes(
      'all-caps-no-tracking'
    ),
    false
  );
  assert.equal(
    ids(`<style>.eyebrow{text-transform:uppercase;letter-spacing:0.5px}</style>`).includes(
      'all-caps-no-tracking'
    ),
    false
  );
});

test('lintPrototypeAntiSlop catches classic #667eea gradient, Tailwind slop classes, nested emoji buttons, inline left-accent, multi-rule gradient-text, and CJK negative tracking', () => {
  // Classic #667eea -> #764ba2 & Tailwind purple/trust/gradient-text
  assert.ok(
    ids(`<style>.hero{background:linear-gradient(135deg,#667eea 0%,#764ba2 100%)}</style>`).includes(
      'ai-purple-gradient'
    )
  );
  assert.ok(
    ids(`<section class="bg-gradient-to-r from-indigo-500 to-purple-600">hi</section>`).includes(
      'ai-purple-gradient'
    )
  );
  assert.ok(
    ids(`<section class="bg-gradient-to-r from-blue-500 to-cyan-400">hi</section>`).includes(
      'trust-gradient'
    )
  );
  assert.ok(
    ids(
      `<style>.noop{background-clip:text}h1{background:linear-gradient(90deg,#111,#444);-webkit-background-clip:text;color:transparent}</style>`
    ).includes('gradient-text')
  );
  assert.ok(
    ids(`<h1 class="bg-gradient-to-r from-neutral-900 to-neutral-500 bg-clip-text text-transparent">Hi</h1>`).includes(
      'gradient-text'
    )
  );

  // Nested span emoji inside button + inline left-accent card
  assert.ok(ids(`<button><span>✨</span> 开始使用</button>`).includes('emoji-ui-icon'));
  assert.ok(
    ids(`<div style="border-left: 4px solid #2563eb; border-radius: 12px;">卡片</div>`).includes(
      'left-accent-card'
    )
  );

  // Class-styled second CJK h1 with tight leading & negative tracking vs Latin h1
  const cjkHtml = `<style>.hero-zh{line-height:1.05;letter-spacing:-0.025em}</style><h1>Logo</h1><h1 class="hero-zh">产品路线图</h1>`;
  const cjkFindings = ids(cjkHtml);
  assert.ok(cjkFindings.includes('cjk-tight-display-leading'));
  assert.ok(cjkFindings.includes('cjk-negative-tracking'));
  assert.equal(
    ids(`<style>h1{line-height:1.05;letter-spacing:-0.025em}</style><h1>English Headline</h1>`).includes(
      'cjk-negative-tracking'
    ),
    false
  );
});

test('createStreamPrefixSanitizer strips split [Stage: ...] chunks live without delaying normal text', () => {
  // Split [Stage: idea] across arbitrary token boundaries
  const s1 = createStreamPrefixSanitizer();
  const out1 = ['[', 'Stage', ': ', 'idea', ']', ' ', '已更新简报。']
    .map((c) => s1.push(c))
    .join('') + s1.flush();
  assert.equal(out1, '已更新简报。');

  // Repeated stage prefixes
  const s2 = createStreamPrefixSanitizer();
  const out2 = ['[Stage: prototype] ', '[Stage: prototype] 已修复按钮。']
    .map((c) => s2.push(c))
    .join('') + s2.flush();
  assert.equal(out2, '已修复按钮。');

  // Immediate flush on normal text (zero latency on first token)
  const s3 = createStreamPrefixSanitizer();
  assert.equal(s3.push('已调整'), '已调整');
  assert.equal(s3.push('布局。'), '布局。');
  assert.equal(s3.flush(), '');

  // Non-stage bracket text is preserved intact
  const s4 = createStreamPrefixSanitizer();
  const out4 = ['[注', '意] 保持原样'].map((c) => s4.push(c)).join('') + s4.flush();
  assert.equal(out4, '[注意] 保持原样');

  // stripLeakedStagePrefix & expanded robotic closings
  assert.equal(stripLeakedStagePrefix('[Stage: sketch] 线框已更新  '), '线框已更新  ');
  assert.equal(
    sanitizeAssistantReply('已完成调整。\n\n希望以上方案对您有所帮助！\n\n祝您使用愉快！'),
    '已完成调整。'
  );
});

test('loadCraftGuide delivers complete unbroken sections without stale upstream daemon/.ph-img references', async () => {
  const craft = await loadCraftGuide('prototype');
  assert.match(craft, /## How to add soul without breaking the rules/);
  assert.match(craft, /## Letter-spacing/);
  assert.match(craft, /## Dark themes/);
  assert.match(craft, /## Empty state composition/);
  assert.match(craft, /## Error state composition/);
  assert.equal(craft.includes('apps/daemon'), false, 'must not leak upstream apps/daemon path');
  assert.equal(craft.includes('.ph-img'), false, 'must not instruct LLM to use nonexistent .ph-img class');
});

test('cjk-negative-tracking checks Chinese h2/h3 headings (tags, classes, inline styles, Tailwind) without false positives', async () => {
  // 1. Direct tag, descendant, grouped, and :is() selectors on Chinese h2 / h3
  assert.ok(
    ids(`<style>.panel h2{letter-spacing:-0.015em}</style><section class="panel"><h2>迭代排期</h2></section>`).includes(
      'cjk-negative-tracking'
    )
  );
  assert.ok(
    ids(`<style>.modal-head h3{letter-spacing:-.01em}</style><div class="modal-head"><h3>筛选条件</h3></div>`).includes(
      'cjk-negative-tracking'
    )
  );
  assert.ok(
    ids(`<style>:is(h2, h3){letter-spacing:-0.02em}</style><h3>成员权限</h3>`).includes(
      'cjk-negative-tracking'
    )
  );

  // 2. Class-styled, ID-styled, inline-styled, and Tailwind-styled Chinese h2 / h3
  assert.ok(
    ids(`<style>.sec-title{letter-spacing:-0.02em}</style><h2 class="sec-title">近期更新</h2>`).includes(
      'cjk-negative-tracking'
    )
  );
  assert.ok(
    ids(`<style>#drawer-title{letter-spacing:-0.5px}</style><h3 id="drawer-title">详情面板</h3>`).includes(
      'cjk-negative-tracking'
    )
  );
  assert.ok(
    ids(`<h2 style="letter-spacing: -0.02em">方案对比</h2>`).includes('cjk-negative-tracking')
  );
  assert.ok(
    ids(`<h3 style="letter-spacing: -1px">操作日志</h3>`).includes('cjk-negative-tracking')
  );
  assert.ok(
    ids(`<h2 class="text-xl font-semibold tracking-tight">产品概览</h2>`).includes(
      'cjk-negative-tracking'
    )
  );
  assert.ok(
    ids(`<h3 class="tracking-[-0.015em]">子模块列表</h3>`).includes('cjk-negative-tracking')
  );

  // 3. No false positives on English headings, non-matching tags/classes, descendants, pseudo-elements, or overrides
  assert.equal(
    ids(`<style>h2, h3{letter-spacing:-0.02em}</style><h2>Release Notes</h2><h3>Changelog</h3>`).includes(
      'cjk-negative-tracking'
    ),
    false,
    'Pure Latin h2/h3 must not trigger cjk-negative-tracking'
  );
  assert.equal(
    ids(`<style>h1{letter-spacing:-0.02em}</style><h1>HiDesign</h1><h2>中文子标题</h2>`).includes(
      'cjk-negative-tracking'
    ),
    false,
    'Negative tracking on Latin h1 must not leak to Chinese h2'
  );
  assert.equal(
    ids(
      `<style>h2.en-only{letter-spacing:-0.02em}</style><h2 class="en-only">Overview</h2><h2 class="zh-only">功能概览</h2>`
    ).includes('cjk-negative-tracking'),
    false,
    'Class-scoped Latin h2.en-only must not match Chinese h2.zh-only'
  );
  assert.equal(
    ids(
      `<style>h2 .metric{letter-spacing:-0.03em}h2::before{letter-spacing:-0.02em}</style><h2>本月订单 <span class="metric">128</span></h2>`
    ).includes('cjk-negative-tracking'),
    false,
    'Descendant spans and pseudo-elements inside Chinese h2 must not false-positive'
  );
  assert.equal(
    ids(
      `<style>h1, h2{letter-spacing:-0.02em}h2.zh{letter-spacing:0}</style><h1>Brand</h1><h2 class="zh">中文标题</h2>`
    ).includes('cjk-negative-tracking'),
    false,
    'Higher-specificity reset letter-spacing: 0 must clear cjk-negative-tracking'
  );
  assert.equal(
    ids(
      `<style>h2{letter-spacing:-0.02em}</style><h2 style="letter-spacing: 0">中文标题</h2>`
    ).includes('cjk-negative-tracking'),
    false,
    'Inline letter-spacing: 0 override must clear cjk-negative-tracking'
  );
  assert.equal(
    ids(`<style>h2{letter-spacing:-0em}h3{letter-spacing:0.02em}</style><h2>概览</h2><h3>明细</h3>`).includes(
      'cjk-negative-tracking'
    ),
    false,
    'Zero and positive tracking must not trigger cjk-negative-tracking'
  );

  // 4. Zero CJK false positives across all built-in design-system specimens
  const dsRoot = path.resolve(process.cwd(), 'assets/design-systems');
  const slugs = await fs.readdir(dsRoot);
  let checkedSpecimens = 0;
  for (const slug of slugs) {
    const file = path.join(dsRoot, slug, 'components.html');
    try {
      const html = await fs.readFile(file, 'utf8');
      checkedSpecimens += 1;
      const cjkFindings = lintPrototypeAntiSlop(html).filter((f) => f.id.startsWith('cjk-'));
      assert.deepEqual(
        cjkFindings,
        [],
        `Built-in specimen ${slug}/components.html triggered false CJK finding: ${JSON.stringify(cjkFindings)}`
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  assert.ok(checkedSpecimens >= 30, `Expected >= 30 built-in specimens, checked ${checkedSpecimens}`);
});

test('cjk-negative-tracking enforces ancestor chains, !important, @layer, @media specificity, attrs, vars, nesting, and Tailwind cascade', () => {
  // Ancestor & child combinator scoping (both false-negative and false-positive prevention)
  assert.ok(
    ids(
      `<style>h2{letter-spacing:-0.02em}.zh-banner h2{letter-spacing:0}</style><div class="main"><h2>真实中文标题</h2></div><div class="zh-banner"><h2>横幅</h2></div>`
    ).includes('cjk-negative-tracking'),
    'Ancestor-scoped reset .zh-banner h2 must not suppress global negative tracking on .main h2'
  );
  assert.equal(
    ids(
      `<style>.en-card h2{letter-spacing:-0.02em}</style><div class="en-card"><h2>Product Spec</h2></div><div class="zh-card"><h2>中文规划</h2></div>`
    ).includes('cjk-negative-tracking'),
    false,
    'Ancestor-scoped .en-card h2 must not false-positive on .zh-card h2'
  );
  assert.equal(
    ids(
      `<style>.card > h2{letter-spacing:-0.02em}</style><div class="card"><div class="inner"><h2>中文子标题</h2></div></div>`
    ).includes('cjk-negative-tracking'),
    false,
    'Child combinator .card > h2 must not match deeper descendant'
  );
  assert.ok(
    ids(
      `<style>.card > h2{letter-spacing:-0.02em}</style><div class="card"><p>未闭合段落<h2>中文子标题</h2></div>`
    ).includes('cjk-negative-tracking'),
    'HTML5 auto-closed <p> preserves direct .card > h2 ancestry'
  );

  // !important and @layer cascade rules
  assert.ok(
    ids(`<style>h2{letter-spacing:-0.02em !important}h2.zh{letter-spacing:0}</style><h2 class="zh">中文标题</h2>`).includes(
      'cjk-negative-tracking'
    )
  );
  assert.ok(
    ids(`<style>h2{letter-spacing:-0.02em !important}</style><h2 style="letter-spacing:0">中文标题</h2>`).includes(
      'cjk-negative-tracking'
    )
  );
  assert.equal(
    ids(`<style>h2{letter-spacing:-0.02em !important}</style><h2 style="letter-spacing:0 !important">中文标题</h2>`).includes(
      'cjk-negative-tracking'
    ),
    false
  );
  assert.ok(
    ids(`<style>h2{letter-spacing:-0.02em !important;letter-spacing:0}</style><h2>中文标题</h2>`).includes(
      'cjk-negative-tracking'
    )
  );
  assert.equal(
    ids(`<style>h2{letter-spacing:0 !important}h2.tight{letter-spacing:-0.02em}</style><h2 class="tight">中文标题</h2>`).includes(
      'cjk-negative-tracking'
    ),
    false
  );
  assert.equal(
    ids(`<style>@layer base{h2.title{letter-spacing:-0.02em}}h2{letter-spacing:0}</style><h2 class="title">中文标题</h2>`).includes(
      'cjk-negative-tracking'
    ),
    false
  );
  assert.ok(
    ids(
      `<style>@layer base{h2{letter-spacing:-0.02em !important}}h2.title{letter-spacing:0 !important}</style><h2 class="title">中文标题</h2>`
    ).includes('cjk-negative-tracking')
  );

  // @media specificity vs unconditional override
  assert.equal(
    ids(`<style>h2.zh{letter-spacing:0}@media (max-width:768px){h2{letter-spacing:-0.02em}}</style><h2 class="zh">中文标题</h2>`).includes(
      'cjk-negative-tracking'
    ),
    false,
    'Lower-specificity @media h2 cannot override higher-specificity h2.zh'
  );
  assert.ok(
    ids(`<style>h2{letter-spacing:0;@media (max-width:768px){letter-spacing:-0.02em}}</style><h2>中文标题</h2>`).includes(
      'cjk-negative-tracking'
    ),
    'Nested @media after own letter-spacing: 0 must preserve source order and flag'
  );

  // Attribute selectors, combinators inside :is(), compound :not(), CSS var(), ch unit, and native nesting
  assert.equal(
    ids(`<style>h2[lang="en"]{letter-spacing:-0.02em}</style><h2 lang="zh">中文标题</h2>`).includes(
      'cjk-negative-tracking'
    ),
    false
  );
  assert.ok(
    ids(`<style>:is(.hero h2, .card h3){letter-spacing:-0.02em}</style><div class="hero"><h2>中文标题</h2></div>`).includes(
      'cjk-negative-tracking'
    )
  );
  assert.equal(
    ids(`<style>h2:not(h2.zh){letter-spacing:-0.02em}</style><h2 class="zh">中文标题</h2>`).includes(
      'cjk-negative-tracking'
    ),
    false
  );
  assert.ok(
    ids(`<style>:root{--ls-a:var(--ls-b);--ls-b:-0.04ch}h2{letter-spacing:var(--ls-a)}</style><h2>中文标题</h2>`).includes(
      'cjk-negative-tracking'
    )
  );
  assert.ok(
    ids(`<style>.card{h2{letter-spacing:-0.02em}}</style><div class="card"><h2>中文标题</h2></div>`).includes(
      'cjk-negative-tracking'
    )
  );

  // Tailwind utility specificity, !important modifiers, and responsive variants vs inline overrides
  assert.ok(
    ids(`<style>h2{letter-spacing:0}</style><h2 class="tracking-tight">中文标题</h2>`).includes(
      'cjk-negative-tracking'
    ),
    'Tailwind .tracking-tight ([0,1,0]) overrides base tag h2 ([0,0,1])'
  );
  assert.ok(ids(`<h2 class="!tracking-tight" style="letter-spacing:0">中文标题</h2>`).includes('cjk-negative-tracking'));
  assert.ok(ids(`<h2 class="tracking-tight!">中文标题</h2>`).includes('cjk-negative-tracking'));
  assert.equal(
    ids(`<h2 class="md:tracking-tight" style="letter-spacing:0">中文标题</h2>`).includes('cjk-negative-tracking'),
    false
  );
  assert.ok(
    ids(`<h2 class="md:!tracking-tight" style="letter-spacing:0">中文标题</h2>`).includes('cjk-negative-tracking')
  );
});

test('createStreamPrefixSanitizer keeps stripping [Stage: ...] after whitespace flush and tool-call resets', () => {
  // Leading newline flushed before a tool call must not disable prefix stripping on subsequent reply
  const s1 = createStreamPrefixSanitizer();
  let out1 = s1.push('\n') + s1.flush();
  out1 += s1.push('[Stage:') + s1.push(' prototype] ') + s1.push('已完成调整。') + s1.flush();
  assert.equal(out1, '已完成调整。');

  // Multi-step tool call boundary: reset() strips leaked [Stage: ...] on step 2 too
  const s2 = createStreamPrefixSanitizer();
  let out2 = s2.push('先检查当前结构。') + s2.flush();
  s2.reset();
  out2 += '\n\n' + s2.push('[Stage:prototype] ') + s2.push('已修复标题字距。') + s2.flush();
  assert.equal(out2, '先检查当前结构。\n\n已修复标题字距。');
});
