import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReactTailwindComponent,
  buildStandaloneInlinedHtml,
  buildZipArchive,
  crc32,
} from '../apps/web/src/lib/exporters.ts';
import {
  resolveCommentAnchor,
  type PreviewCommentSnapshot,
} from '../packages/open-design-kit/src/comments/anchor.ts';

test('crc32 and buildZipArchive produce valid PKZIP binary archives', () => {
  const check = crc32(new TextEncoder().encode('123456789'));
  assert.equal(check, 0xcbf43926, 'standard IEEE 802.3 CRC32 test vector');

  const zip = buildZipArchive([
    { name: 'index.html', content: '<!doctype html><h1>Hello</h1>' },
    { name: 'tokens.css', content: ':root { --accent: #0070f3; }' },
  ]);

  // Verify local file header PK\x03\x04
  assert.equal(zip[0], 0x50);
  assert.equal(zip[1], 0x4b);
  assert.equal(zip[2], 0x03);
  assert.equal(zip[3], 0x04);

  // Verify EOCD header PK\x05\x06 at end - 22
  const eocdOffset = zip.length - 22;
  assert.equal(zip[eocdOffset], 0x50);
  assert.equal(zip[eocdOffset + 1], 0x4b);
  assert.equal(zip[eocdOffset + 2], 0x05);
  assert.equal(zip[eocdOffset + 3], 0x06);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  assert.equal(view.getUint16(eocdOffset + 8, true), 2);
});

test('buildStandaloneInlinedHtml preserves Design System tokens before prototype <style> and appends only explicit tweaks', () => {
  const html =
    '<!doctype html><html><head><title>A</title><style>:root { --bg: #faf9f6; --fg: #20211e; }</style></head><body><h1>Title</h1></body></html>';
  const out = buildStandaloneInlinedHtml(html, ':root { --bg: #121212; --accent: #1ed760; }', {
    densityScale: 1,
    fontMood: 'design-system',
    darkMode: false,
  });

  const dsIdx = out.indexOf('--bg: #121212;');
  const protoIdx = out.indexOf('--bg: #faf9f6;');
  assert.ok(dsIdx >= 0 && protoIdx > dsIdx, 'base tokens must precede prototype <style> so prototype theme wins');
  assert.equal(out.includes('id="hidesign-user-tweaks"'), false);
  assert.equal(out.includes('--bg:#141416'), false);
  assert.equal(out.includes('--font-body:'), false);

  const outTweaked = buildStandaloneInlinedHtml(html, ':root { --bg: #121212; }', {
    densityScale: 1,
    fontMood: 'design-system',
    darkMode: true,
  });
  assert.ok(
    outTweaked.indexOf('id="hidesign-user-tweaks"') > outTweaked.indexOf('--bg: #faf9f6;'),
    'explicit darkMode tweak must follow prototype <style>'
  );
});

test('buildReactTailwindComponent transpiles HTML + inline styles + SVG props + void tags to clean TSX', () => {
  const html = `<!doctype html>
<html>
<head><style>.card { padding: 16px; }</style></head>
<body>
  <div class="card" style="background-color: #fff; border-radius: 8px">
    <label for="q">搜索</label>
    <input id="q" class="inp" readonly>
    <button onclick='alert(1)' style='font-size: 13px'>OK</button>
    <svg viewbox="0 0 24 24"><path d="M2 2" stroke-width="2" stroke-linecap="round" fill-rule="evenodd" /></svg>
    <br>
  </div>
</body>
</html>`;

  const tsx = buildReactTailwindComponent({
    componentName: 'sprint-board',
    html,
    tokensCss: ':root { --accent: #0070f3; }',
    tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
    designSystemSlug: 'vercel',
  });

  assert.ok(tsx.includes("'use client';"));
  assert.ok(tsx.includes('export function SprintBoard()'));
  assert.ok(tsx.includes('className="card"'));
  assert.ok(tsx.includes('htmlFor="q"'));
  assert.ok(tsx.includes('readOnly'));
  assert.ok(tsx.includes('backgroundColor: "#fff"'));
  assert.ok(tsx.includes('borderRadius: "8px"'));
  assert.ok(tsx.includes('fontSize: "13px"'));
  assert.equal(tsx.includes('onclick='), false, 'single-quoted inline handlers must be stripped');
  assert.ok(tsx.includes('viewBox="0 0 24 24"'));
  assert.ok(tsx.includes('strokeWidth="2"'));
  assert.ok(tsx.includes('strokeLinecap="round"'));
  assert.ok(tsx.includes('fillRule="evenodd"'));
  assert.ok(tsx.includes('<input id="q" className="inp" readOnly />'));
  assert.ok(tsx.includes('<br />'));
});

test('resolveCommentAnchor supports exact, reanchored, fuzzy stale, and lost states', () => {
  const snapshots = new Map<string, PreviewCommentSnapshot>([
    [
      'od-el-1',
      {
        filePath: 'index.html',
        elementId: 'od-el-1',
        selector: 'button.primary',
        label: '<button> 新建事务',
        text: '新建事务',
        position: { x: 120, y: 80, width: 100, height: 32 },
        htmlHint: '<button class="primary">新建事务</button>',
      },
    ],
  ]);

  const exact = resolveCommentAnchor(
    {
      id: 'c1',
      filePath: 'index.html',
      elementId: 'od-el-1',
      selector: 'button.primary',
      label: '<button> 新建事务',
      text: '新建事务',
      position: { x: 100, y: 60, width: 100, height: 32 },
      anchoredVersion: 2,
    },
    snapshots,
    2
  );
  assert.equal(exact.state, 'anchored');
  assert.equal(exact.snapshot?.position.x, 120);

  const reanchored = resolveCommentAnchor(
    {
      id: 'c1',
      filePath: 'index.html',
      elementId: 'od-el-1',
      selector: 'button.primary',
      label: '<button> 新建事务',
      text: '新建事务',
      position: { x: 100, y: 60, width: 100, height: 32 },
      anchoredVersion: 1,
    },
    snapshots,
    3
  );
  assert.equal(reanchored.state, 'reanchored');

  const fuzzy = resolveCommentAnchor(
    {
      id: 'c2',
      filePath: 'index.html',
      elementId: 'removed-id',
      selector: 'button.primary',
      label: '<button> 新建事务',
      text: '新建事务',
      position: { x: 10, y: 10, width: 10, height: 10 },
    },
    snapshots
  );
  assert.equal(fuzzy.state, 'stale');
  assert.equal(fuzzy.snapshot?.elementId, 'od-el-1');

  const lost = resolveCommentAnchor(
    {
      id: 'c3',
      filePath: 'index.html',
      elementId: 'missing-id',
      selector: 'footer.gone',
      label: '<footer>',
      text: 'totally different',
      position: { x: 50, y: 50, width: 20, height: 20 },
    },
    snapshots
  );
  assert.equal(lost.state, 'lost');
  assert.equal(lost.snapshot?.position.x, 50);
});
