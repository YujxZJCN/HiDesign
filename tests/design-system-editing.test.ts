import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyMoodChangeToStructuredTokens,
  applyStructuredTokensToDrafts,
  buildCustomSpecimenHtml,
  computeContrastOnColor,
  computeContrastRatio,
  extractStructuredTokensFromBundle,
  isDarkHexColor,
  isValidCssColorInput,
  normalizeToHex6,
  parseTokensCssVars,
  patchTokensCssPreservingExtras,
  sanitizeCssFontStack,
} from '../packages/shared/src/index';
import {
  createCustomDesignSystem,
  loadAssetCatalog,
  loadDesignSystemBundle,
  updateCustomDesignSystem,
} from '../packages/agent-core/src/assetsLoader';

test('Shared visual token helpers validate colors, compute contrast, and round-trip every built-in design system cleanly', async () => {
  // 1. Strict CSS color validation & hex6 normalization
  assert.equal(isValidCssColorInput('#fff'), true);
  assert.equal(isValidCssColorInput('#1d4ed8'), true);
  assert.equal(isValidCssColorInput('#1d4ed8cc'), true);
  assert.equal(isValidCssColorInput('rgb(20, 30, 40)'), true);
  assert.equal(isValidCssColorInput('rgba(0, 0, 0, 0.08)'), true);
  assert.equal(isValidCssColorInput('hsl(210, 50%, 40%)'), true);
  assert.equal(isValidCssColorInput(''), false);
  assert.equal(isValidCssColorInput('#12'), false);
  assert.equal(isValidCssColorInput('not-a-color'), false);
  assert.equal(isValidCssColorInput('#fff; } body{'), false);
  assert.equal(isValidCssColorInput('<script>alert(1)</script>'), false);

  assert.equal(normalizeToHex6('#abc', '#000000'), '#aabbcc');
  assert.equal(normalizeToHex6('rgb(255, 16, 0)', '#000000'), '#ff1000');
  assert.equal(normalizeToHex6('rgba(17, 34, 51, 0.5)', '#000000'), '#112233');
  assert.equal(normalizeToHex6('invalid', '#1d4ed8'), '#1d4ed8');

  // 2. WCAG contrast ratio calculation
  const bw = computeContrastRatio('#ffffff', '#000000');
  assert.ok(bw !== null && Math.abs(bw - 21) < 0.01);
  const same = computeContrastRatio('#315b47', '#315b47');
  assert.ok(same !== null && Math.abs(same - 1) < 0.01);
  const low = computeContrastRatio('#ffffff', '#cccccc');
  assert.ok(low !== null && low < 4.5);
  assert.equal(computeContrastRatio('not-a-color', '#ffffff'), null);

  // 3. Extract structured visual tokens from EVERY built-in design system in catalog
  const catalog = await loadAssetCatalog('__public__');
  assert.ok(catalog.designSystems.length >= 30);
  for (const ds of catalog.designSystems) {
    const bundle = await loadDesignSystemBundle(ds.slug, '__public__');
    const extracted = extractStructuredTokensFromBundle(ds, bundle.tokensCss, bundle.designMd);
    assert.equal(extracted.name, ds.name);
    for (const [field, color] of [
      ['accentColor', extracted.accentColor],
      ['bgColor', extracted.bgColor],
      ['surfaceColor', extracted.surfaceColor],
      ['inkColor', extracted.inkColor],
      ['mutedColor', extracted.mutedColor],
      ['borderColor', extracted.borderColor],
    ] as const) {
      assert.equal(
        isValidCssColorInput(color),
        true,
        `${ds.slug}.${field} ("${color}") must be a valid CSS color`
      );
      assert.match(
        normalizeToHex6(color, '#181715'),
        /^#[0-9a-f]{6}$/i,
        `${ds.slug}.${field} must normalize to #rrggbb for color picker`
      );
    }
    assert.ok(extracted.radiusPx >= 0 && extracted.radiusPx <= 32, `${ds.slug} radius in range`);
    assert.ok(extracted.fontDisplay.length > 0);
    assert.ok(extracted.fontBody.length > 0);
  }
});

test('applyMoodChangeToStructuredTokens & applyStructuredTokensToDrafts preserve extra CSS vars, handle multi-line declarations, and sync DESIGN.md safely', async () => {
  const vercelBundle = await loadDesignSystemBundle('vercel', '__public__');
  const vercelManifest = (await loadAssetCatalog('__public__')).designSystems.find(
    (d) => d.slug === 'vercel'
  )!;
  const base = extractStructuredTokensFromBundle(
    vercelManifest,
    vercelBundle.tokensCss,
    vercelBundle.designMd
  );

  // Light -> Dark mood switch adapts polarity without clobbering brand name or accent
  const darkForm = applyMoodChangeToStructuredTokens(base, 'dark');
  assert.equal(darkForm.styleMood, 'dark');
  assert.equal(darkForm.bgColor, '#111113');
  assert.equal(darkForm.inkColor, '#f4f4f5');
  assert.equal(darkForm.accentColor, base.accentColor);
  assert.equal(darkForm.name, base.name);

  // Dark -> Editorial switches back to light editorial serif
  const editorialForm = applyMoodChangeToStructuredTokens(darkForm, 'editorial');
  assert.equal(editorialForm.styleMood, 'editorial');
  assert.equal(editorialForm.bgColor, '#fbf8f3');
  assert.equal(editorialForm.inkColor, '#181715');
  assert.match(editorialForm.fontDisplay, /serif/i);

  // Patching Vercel's multi-line --elev-raised and preserving --space-6 / --focus-ring / --text-4xl
  const tweaked = {
    ...base,
    name: 'Vercel 绿意版',
    accentColor: '#0f766e',
    radiusPx: 12,
  };
  const synced = applyStructuredTokensToDrafts({
    slug: 'custom-vercel-test',
    prev: base,
    next: tweaked,
    existingTokensCss: vercelBundle.tokensCss,
    existingDesignMd: '# Vercel 定制\n\n- 强调色 `#0070f3`\n- 圆角 `--radius-md`: 8px',
    syncDesignMd: true,
  });

  const vars = parseTokensCssVars(synced.tokensCss);
  assert.equal(vars['--accent'], '#0f766e');
  assert.equal(vars['--radius-md'], '12px');
  assert.equal(vars['--space-6'], '24px', 'built-in spacing tokens must survive visual edit');
  assert.equal(vars['--text-4xl'], '48px', 'built-in typography scale must survive visual edit');
  assert.ok(vars['--focus-ring'], 'built-in focus ring must survive visual edit');
  // Ensure multi-line --elev-raised in :root was cleanly replaced without leaving dangling lines (while keeping top doc comments intact)
  assert.equal((vars['--elev-raised'] || '').includes('#fafafa'), false);
  assert.match(vars['--elev-raised'] || '', /^0 1px 2px rgba/);
  assert.match(synced.designMd, /#0f766e/);
  assert.match(synced.designMd, /12px/);

  // When syncDesignMd is false (user hand-edited DESIGN.md), DESIGN.md must remain untouched
  const handEditedMd = '# 我的手写规范\n保持 #0070f3 参考记录';
  const noMdSync = applyStructuredTokensToDrafts({
    slug: 'custom-vercel-test',
    prev: base,
    next: tweaked,
    existingTokensCss: vercelBundle.tokensCss,
    existingDesignMd: handEditedMd,
    syncDesignMd: false,
  });
  assert.equal(noMdSync.designMd, handEditedMd);

  // Specimen HTML supports safe postMessage live updates using textContent only and blocks XSS
  const specimen = buildCustomSpecimenHtml({
    name: '<img src=x onerror=alert(1)>',
    description: 'Safe preview',
    tokensCss: ':root { --accent: #0f766e; }',
  });
  assert.ok(specimen.includes('id="hidesign-specimen-tokens"'));
  assert.ok(specimen.includes('HIDESIGN_SPECIMEN_LIVE_UPDATE'));
  assert.equal(specimen.includes('innerHTML'), false, 'specimen live update must never use innerHTML');
  assert.equal(specimen.includes('<img src=x'), false);
  assert.ok(specimen.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('Cloning built-in & custom design systems preserves full tokens/docs, increments copy suffixes, isolates tenants, and supports full re-editing', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-ds-clone-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;

  try {
    // 1. Clone built-in "claude" -> inherits full tokens.css & DESIGN.md
    const catalogBefore = await loadAssetCatalog('ws-clone-owner');
    const claudeItem = catalogBefore.designSystems.find((d) => d.slug === 'claude')!;
    assert.ok(claudeItem);
    const clone1 = await createCustomDesignSystem(
      { cloneFromSlug: 'claude' },
      'ws-clone-owner'
    );
    assert.equal(clone1.isCustom, true);
    assert.equal(clone1.name, `${claudeItem.name}（副本）`);
    assert.equal(clone1.category, '自定义品牌');
    const clone1Bundle = await loadDesignSystemBundle(clone1.slug, 'ws-clone-owner');
    assert.match(clone1Bundle.tokensCss, /--accent:\s*#c96442;/i);
    assert.match(clone1Bundle.tokensCss, /--space-6:\s*24px;/);
    assert.match(clone1Bundle.tokensCss, /--focus-ring:/);
    assert.ok(clone1Bundle.designMd.length > 200, 'should preserve full built-in DESIGN.md');
    assert.ok(clone1Bundle.componentsHtml.includes(clone1.name));

    // 2. Second clone of "claude" (and clone of clone1) gets clean incremented suffixes without stacking
    const clone2 = await createCustomDesignSystem(
      { cloneFromSlug: 'claude' },
      'ws-clone-owner'
    );
    assert.equal(clone2.name, `${claudeItem.name}（副本 2）`);

    const cloneOfClone = await createCustomDesignSystem(
      { cloneFromSlug: clone1.slug },
      'ws-clone-owner'
    );
    assert.equal(cloneOfClone.name, `${claudeItem.name}（副本 3）`);

    // 3. Re-edit cloned design system visually (rename, recategorize, accent, radius) -> preserves inherited tokens
    const edited = await updateCustomDesignSystem(
      {
        slug: clone1.slug,
        name: '暖陶杂志规范',
        category: '内容出版',
        description: '基于 Claude 微调的青瓷强调色版本',
        accentColor: '#0f766e',
        radiusPx: 6,
      },
      'ws-clone-owner'
    );
    assert.equal(edited.name, '暖陶杂志规范');
    assert.equal(edited.category, '内容出版');
    assert.equal(edited.swatch.accent, '#0f766e');
    const editedBundle = await loadDesignSystemBundle(clone1.slug, 'ws-clone-owner');
    assert.match(editedBundle.tokensCss, /--accent:\s*#0f766e;/);
    assert.match(editedBundle.tokensCss, /--radius-md:\s*6px;/);
    assert.match(editedBundle.tokensCss, /--space-6:\s*24px;/, 'inherited spacing tokens survive edit');
    assert.match(editedBundle.componentsHtml, /暖陶杂志规范/);

    // 4. Editing custom DS with custom --accent-on preserves --accent-on when accentColor is unchanged
    const customOrig = await createCustomDesignSystem(
      {
        name: '青瓷原始规范',
        description: '原始描述',
        bgColor: '#f7f6f2',
        inkColor: '#242622',
        accentColor: '#315b47',
        accentOnColor: '#fef3c7',
        radiusPx: 10,
        skipLlmEnrichment: true,
      },
      'ws-clone-owner'
    );
    await updateCustomDesignSystem(
      {
        slug: customOrig.slug,
        name: '青瓷改名版',
        accentColor: '#315b47',
        radiusPx: 14,
      },
      'ws-clone-owner'
    );
    const customOrigBundle = await loadDesignSystemBundle(customOrig.slug, 'ws-clone-owner');
    assert.match(customOrigBundle.tokensCss, /--accent-on:\s*#fef3c7;/, 'unchanged accent preserves custom accent-on');
    assert.match(customOrigBundle.designMd, /^# 青瓷改名版 — 自定义视觉设计规范/);

    // 5. Cloning custom DS with fallback DESIGN.md updates fallback title to new copy name
    const customCopy = await createCustomDesignSystem(
      { cloneFromSlug: customOrig.slug },
      'ws-clone-owner'
    );
    assert.equal(customCopy.name, '青瓷改名版（副本）');
    assert.equal(customCopy.category, customOrig.category);
    const customCopyBundle = await loadDesignSystemBundle(customCopy.slug, 'ws-clone-owner');
    assert.match(customCopyBundle.designMd, /^# 青瓷改名版（副本） — 自定义视觉设计规范/);

    // 6. Security: cross-tenant clone, missing slug, and path traversal are rejected
    await assert.rejects(
      () => createCustomDesignSystem({ cloneFromSlug: customOrig.slug }, 'ws-other-tenant'),
      /Forbidden/
    );
    await assert.rejects(
      () => createCustomDesignSystem({ cloneFromSlug: 'nonexistent-ds-slug-999' }, 'ws-clone-owner'),
      /not found/i
    );
    await assert.rejects(
      () => createCustomDesignSystem({ cloneFromSlug: '../claude' }, 'ws-clone-owner'),
      /Invalid/
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Design system editing & re-edit discovery contracts are wired cleanly across API, modals, Home, Step 04, Chat switcher, and Command Palette', async () => {
  const root = process.cwd();
  const read = (rel: string) => fs.readFile(path.join(root, rel), 'utf8');

  const [assetsRouteSrc, modalsSrc, homeSrc, workspaceSrc, chatSrc, cmdSrc, appSrc] =
    await Promise.all([
      read('apps/web/app/api/assets/route.ts'),
      read('apps/web/src/components/od/DesignSystemModals.tsx'),
      read('apps/web/src/components/od/EntryHomeView.tsx'),
      read('apps/web/src/components/od/ProjectRightWorkspace.tsx'),
      read('apps/web/src/components/od/ProjectChatPane.tsx'),
      read('apps/web/src/components/od/CommandPaletteModal.tsx'),
      read('apps/web/src/components/od/OpenDesignApp.tsx'),
    ]);

  // API route: cloneFromSlug in POST & bundle in PUT
  assert.match(assetsRouteSrc, /body\.cloneFromSlug/);
  assert.match(assetsRouteSrc, /msg\.includes\('not found'\)/);
  assert.match(assetsRouteSrc, /return NextResponse\.json\(\{ designSystem: updated, catalog, bundle \}\)/);

  // DesignSystemModals: full visual editor, live postMessage preview, fork/copy, unsaved guard, Cmd+S, no dark overwrite bug
  assert.match(modalsSrc, /export type DesignSystemModalTab/);
  assert.match(modalsSrc, /id: 'edit', label: '编辑配置'/);
  assert.match(modalsSrc, /HIDESIGN_SPECIMEN_LIVE_UPDATE/);
  assert.match(modalsSrc, /复制并自定义/);
  assert.match(modalsSrc, /复制副本/);
  assert.match(modalsSrc, /保存修改 \(⌘S\)/);
  assert.match(modalsSrc, /保存并关闭/);
  assert.match(modalsSrc, /放弃修改/);
  assert.match(modalsSrc, /保存并应用/);
  assert.match(modalsSrc, /正文对比度偏低/);
  assert.match(modalsSrc, /自定义字体栈/);
  assert.equal(
    modalsSrc.includes("bgColor: styleMood === 'dark' ? '#111113' : bgColor"),
    false,
    'CreateDesignSystemModal must not silently discard dark-mode user colors on submit'
  );

  // EntryHomeView: 自建 filter, separate 预览 + 编辑 buttons, built-in copy button, Hero quick edit/preview button
  assert.match(homeSrc, /dsCategory === '__custom__'/);
  assert.match(homeSrc, /自建 \(\{customDesignSystemCount\}\)/);
  assert.match(homeSrc, /onEditDesignSystem/);
  assert.match(homeSrc, /onDuplicateDesignSystem/);
  assert.match(homeSrc, /编辑当前设计规范/);

  // ProjectRightWorkspace: Step 04 编辑规范 button, custom pill edit button, DESIGN.md inline edit/copy, Prototype inspect bar edit/copy
  assert.match(workspaceSrc, /<span>编辑规范<\/span>/);
  assert.match(workspaceSrc, /aria-label=\{`编辑「\$\{ds\.name\}」规范`\}/);
  assert.match(workspaceSrc, /onEditDesignSystem\(activeDsItem, 'design-md'\)/);
  assert.match(workspaceSrc, /inspectMetaFile === 'tokens\.css' \? 'tokens' : 'design-md'/);

  // ProjectChatPane: switcher 编辑当前 + custom row edit button
  assert.match(chatSrc, /编辑当前/);
  assert.match(chatSrc, /onOpenDesignSystemEdit/);

  // CommandPaletteModal: library + active custom DS edit commands
  assert.match(cmdSrc, /浏览与管理设计规范库/);
  assert.match(cmdSrc, /编辑当前设计规范：/);

  // OpenDesignApp: openDesignSystemModal + handleDuplicateDesignSystem + immediate bundle sync + 401 auth wiring
  assert.match(appSrc, /openDesignSystemModal/);
  assert.match(appSrc, /handleDuplicateDesignSystem/);
  assert.match(appSrc, /setDesignBundle\(\{/);
  assert.match(appSrc, /onRequireAuth=\{handleOpenAuth\}/);
  assert.match(cmdSrc, /编辑自建规范：/);

  // Review fixes: responsive split-pane constraints, zero-flash edit iframe key, confirmDelete Escape precedence, Create modal validation
  assert.match(modalsSrc, /lg:grid-rows-\[minmax\(0,1fr\)\]/);
  assert.match(modalsSrc, /lg:min-h-0/);
  assert.match(modalsSrc, /editIframeKeyRev/);
  assert.match(modalsSrc, /if \(confirmDelete\)/);
  assert.match(modalsSrc, /tokens\.css 不能为空/);
  assert.match(modalsSrc, /colorValidationError/);
  assert.match(modalsSrc, /surfaceColor: form\.surfaceColor\.trim\(\)/);
});

test('Review regressions: sans-serif mood classification, oklch/hsl color math, malformed functional color rejection, CSS edge cases, immutable-base typing, and tokens-only fallback sync', async () => {
  // 1. Strict functional color validation: accept valid oklch/oklab/hsl/rgb(% / space), reject malformed syntax
  assert.equal(isValidCssColorInput('oklch(0.5772 0.2324 260)'), true);
  assert.equal(isValidCssColorInput('oklch(98.75% 0 0)'), true);
  assert.equal(isValidCssColorInput('oklch(14.5% 0 0 / 0.1)'), true);
  assert.equal(isValidCssColorInput('oklab(0.6 -0.1 0.1)'), true);
  assert.equal(isValidCssColorInput('hsl(210 50% 40% / 0.8)'), true);
  assert.equal(isValidCssColorInput('hsl(0.5turn, 100%, 50%)'), true);
  assert.equal(isValidCssColorInput('rgb(100%, 50%, 0%)'), true);
  assert.equal(isValidCssColorInput('rgb(   )'), false);
  assert.equal(isValidCssColorInput('rgb(+++)'), false);
  assert.equal(isValidCssColorInput('hsl(...)'), false);
  assert.equal(isValidCssColorInput('rgb(1, 2, 3, 4, 5)'), false);
  assert.equal(isValidCssColorInput('oklch(0.5, 0.2, 260)'), false);

  // 2. Accurate HSL & OKLCH -> RGB conversion, dark polarity, contrast-on, and WCAG contrast ratio
  assert.equal(normalizeToHex6('hsl(210, 50%, 40%)', '#000000'), '#336699');
  assert.equal(normalizeToHex6('hsl(0.5turn, 100%, 50%)', '#000000'), '#00ffff');
  assert.equal(isDarkHexColor('hsl(0, 0%, 5%)'), true);
  assert.equal(isDarkHexColor('hsl(0, 0%, 95%)'), false);
  assert.equal(computeContrastOnColor('hsl(60, 100%, 85%)'), '#111111');
  assert.equal(computeContrastOnColor('hsl(220, 80%, 25%)'), '#ffffff');
  assert.equal(normalizeToHex6('oklch(0.5772 0.2324 260)', '#ffffff'), '#056dff');
  assert.equal(normalizeToHex6('oklch(21% 0.006 285.885)', '#ffffff'), '#18181b');
  const kumoRatio = computeContrastRatio('oklch(98.75% 0 0)', 'oklch(21% 0.006 285.885)');
  assert.ok(kumoRatio !== null && kumoRatio > 15, 'oklch light/dark contrast must be computed accurately');

  // 3. Sans-serif built-in systems must NOT be misclassified as editorial; serif/bold/soft/dark must classify accurately
  const catalog = await loadAssetCatalog('__public__');
  const expectMood = async (slug: string, expected: string) => {
    const ds = catalog.designSystems.find((d) => d.slug === slug)!;
    const b = await loadDesignSystemBundle(slug, '__public__');
    const ext = extractStructuredTokensFromBundle(ds, b.tokensCss, b.designMd);
    assert.equal(ext.styleMood, expected, `${slug} should classify as "${expected}", got "${ext.styleMood}"`);
    assert.equal(ext.fontDisplay.includes('\n'), false, `${slug} fontDisplay must collapse embedded newlines`);
    assert.equal(ext.fontBody.includes('\n'), false, `${slug} fontBody must collapse embedded newlines`);
    return ext;
  };
  await expectMood('vercel', 'minimal');
  await expectMood('stripe', 'minimal');
  await expectMood('github', 'minimal');
  await expectMood('apple', 'minimal');
  await expectMood('brutalism', 'bold');
  await expectMood('bento', 'soft');
  await expectMood('airbnb', 'soft');
  await expectMood('claude', 'editorial');
  await expectMood('editorial', 'editorial');
  await expectMood('framer', 'dark');
  await expectMood('discord', 'dark');

  // Cloudflare Kumo must extract its real oklch blue accent instead of white #ffffff
  const kumoExt = await expectMood('cloudflare-kumo', 'minimal');
  assert.equal(kumoExt.accentColor, 'oklch(0.5772 0.2324 260)');
  assert.equal(normalizeToHex6(kumoExt.accentColor, '#ffffff'), '#056dff');

  // 4. CSS parser/patcher edge cases: missing trailing semicolon, duplicate props, @media :root before top-level :root
  const trickyCss = `@media (prefers-reduced-motion: reduce) {
  :root { --motion-fast: 0ms; }
}
:root {
  --bg: #ffffff;
  --accent: #111111;
  --custom-flag: 12px;
  --accent: #222222
}`;
  const parsedTricky = parseTokensCssVars(trickyCss);
  assert.equal(parsedTricky['--bg'], '#ffffff');
  assert.equal(parsedTricky['--accent'], '#222222', 'missing trailing semicolon on final prop must be parsed and last wins');
  assert.equal(parsedTricky['--custom-flag'], '12px');

  const patchedTricky = patchTokensCssPreservingExtras(trickyCss, {
    name: 'Tricky',
    slug: 'custom-tricky',
    bg: '#fafafa',
    surface: '#ffffff',
    fg: '#171717',
    muted: '#5c5c5c',
    border: 'rgba(0, 0, 0, 0.09)',
    accent: '#0f766e',
    accentOn: '#ffffff',
    fontDisplay: '"PingFang SC", sans-serif',
    fontBody: '"PingFang SC", sans-serif',
    radius: 10,
    isDark: false,
  });
  // @media :root stays untouched, BOTH duplicate --accent entries become #0f766e, and final prop gets a proper semicolon before appended vars
  assert.match(patchedTricky, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*:root \{ --motion-fast: 0ms; \}/);
  const reParsed = parseTokensCssVars(patchedTricky);
  assert.equal(reParsed['--accent'], '#0f766e');
  assert.equal(reParsed['--bg'], '#fafafa');
  assert.equal(reParsed['--custom-flag'], '12px');
  assert.equal(patchedTricky.includes('#111111'), false, 'earlier duplicate --accent must also be replaced');
  assert.equal(patchedTricky.includes('#222222'), false, 'later duplicate --accent must be replaced');

  // sanitizeCssFontStack allows benign trailing semicolon and collapses newlines, while blocking mid-string injection
  assert.equal(
    sanitizeCssFontStack('"Inter",\n  "PingFang SC", sans-serif;', 'fallback'),
    '"Inter", "PingFang SC", sans-serif'
  );
  assert.equal(sanitizeCssFontStack('"Inter"; body { color: red }', 'fallback'), 'fallback');

  // 5. Partial invalid hex typing NEVER leaks broken CSS, and metadata-only edits on cloned built-in preserve built-in tokens
  const vercelItem = catalog.designSystems.find((d) => d.slug === 'vercel')!;
  const vercelBundle = await loadDesignSystemBundle('vercel', '__public__');
  const vercelBase = extractStructuredTokensFromBundle(vercelItem, vercelBundle.tokensCss, vercelBundle.designMd);

  const partialInvalidNext = { ...vercelBase, accentColor: '#0' };
  const afterPartial = applyStructuredTokensToDrafts({
    slug: 'custom-vercel-typing',
    prev: vercelBase,
    next: partialInvalidNext,
    existingTokensCss: vercelBundle.tokensCss,
    existingDesignMd: '# Vercel\n- 强调色 `#0070f3`',
    syncDesignMd: true,
  });
  assert.equal(afterPartial.tokensCss.includes('--accent: #0;'), false, 'invalid partial hex must never enter tokens.css');
  assert.equal(parseTokensCssVars(afterPartial.tokensCss)['--accent'], '#0070f3');

  const renameOnly = applyStructuredTokensToDrafts({
    slug: 'custom-vercel-rename',
    prev: vercelBase,
    next: { ...vercelBase, name: '我的 SaaS 规范', description: '仅修改名称和描述' },
    existingTokensCss: vercelBundle.tokensCss,
    existingDesignMd: vercelBundle.designMd,
    syncDesignMd: true,
  });
  assert.equal(
    renameOnly.tokensCss,
    vercelBundle.tokensCss,
    'metadata-only edits on cloned built-in must not rewrite built-in CSS tokens'
  );

  // Flipping monochrome dark accent (#181715) -> dark mode rescues accent contrast automatically
  const monoDark = applyMoodChangeToStructuredTokens(
    { ...vercelBase, accentColor: '#181715' },
    'dark'
  );
  const rescuedContrast = computeContrastRatio(monoDark.accentColor, monoDark.bgColor);
  assert.ok(rescuedContrast !== null && rescuedContrast > 10, 'monochrome dark accent must be rescued on dark polarity flip');

  // 6. Backend: cloning cloudflare-kumo keeps blue oklch swatch; editing tokens.css alone refreshes fallback DESIGN.md; comment header updates on clone & rename
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-ds-review-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  try {
    const kumoClone = await createCustomDesignSystem({ cloneFromSlug: 'cloudflare-kumo' }, 'ws-review');
    assert.equal(kumoClone.swatch.accent, 'oklch(0.5772 0.2324 260)');

    const customDs = await createCustomDesignSystem(
      {
        name: '暗夜仪表盘',
        category: '数据工具',
        description: '深色高可读性',
        styleMood: 'dark',
        bgColor: '#111113',
        inkColor: '#f4f4f5',
        accentColor: '#38bdf8',
        radiusPx: 8,
        skipLlmEnrichment: true,
      },
      'ws-review'
    );
    const origBundle = await loadDesignSystemBundle(customDs.slug, 'ws-review');
    assert.match(origBundle.componentsHtml, /data-specimen-field="category">数据工具</);

    // Direct tokens.css edit (without passing designMd or changing metadata) must refresh auto-generated fallback DESIGN.md
    const updatedCss = origBundle.tokensCss.replace('--accent: #38bdf8;', '--accent: #f59e0b;');
    await updateCustomDesignSystem({ slug: customDs.slug, tokensCss: updatedCss }, 'ws-review');
    const afterCssEdit = await loadDesignSystemBundle(customDs.slug, 'ws-review');
    assert.match(afterCssEdit.designMd, /`#f59e0b`/, 'fallback DESIGN.md must stay synced when tokensCss is edited directly');
    assert.match(afterCssEdit.designMd, /-\s*\*\*气质\*\*：dark/, 'dark mood must be preserved in fallback DESIGN.md');

    // Metadata-only rename updates comment header in tokens.css and keeps dark mood in DESIGN.md
    await updateCustomDesignSystem({ slug: customDs.slug, name: '暗夜洞察台' }, 'ws-review');
    const afterRename = await loadDesignSystemBundle(customDs.slug, 'ws-review');
    assert.match(afterRename.tokensCss, /Custom Brand Design System: 暗夜洞察台/);
    assert.match(afterRename.designMd, /^# 暗夜洞察台 — 自定义视觉设计规范/);
    assert.match(afterRename.designMd, /-\s*\*\*气质\*\*：dark/);

    // Cloning custom DS updates tokens.css comment header to new copy name & slug
    const copied = await createCustomDesignSystem({ cloneFromSlug: customDs.slug }, 'ws-review');
    const copiedBundle = await loadDesignSystemBundle(copied.slug, 'ws-review');
    assert.match(copiedBundle.tokensCss, new RegExp(`Custom Brand Design System: 暗夜洞察台（副本） \\(${copied.slug}\\)`));
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
