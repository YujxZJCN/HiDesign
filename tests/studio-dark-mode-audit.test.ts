import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getBranchColor } from '../packages/shared/src/index';
import { ZH_TO_EN_EXACT } from '../packages/shared/src/i18nCatalog';
import { readDefaultSketchToolColor } from '../packages/open-design-kit/src/sketch/sketch-colors';
import { findHeadlessBrowserBinary } from '../packages/agent-core/src/websiteBrowserCapture';
import {
  renderRootLayoutDocument,
  resolveRootLayoutStudioTheme,
} from '../apps/web/app/layout';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import { EnglishI18nProvider } from '../apps/web/src/lib/i18nEnProvider';
import { StudioThemeProvider } from '../apps/web/src/lib/studioTheme';
import {
  buildBranchTintBackground,
  buildStudioThemePrepaintScript,
  DEFAULT_RESOLVED_STUDIO_THEME,
  DEFAULT_STUDIO_THEME_MODE,
  normalizeResolvedStudioTheme,
  normalizeStudioThemeMode,
  parseCookieHeaderStudioTheme,
  resolveBranchUiColor,
  resolveStudioTheme,
  STUDIO_THEME_COOKIE_NAME,
  STUDIO_THEME_RESOLVED_COOKIE_NAME,
  STUDIO_THEME_STORAGE_KEY,
} from '../apps/web/src/lib/studioThemeShared';
import { CommandPaletteModal } from '../apps/web/src/components/od/CommandPaletteModal';
import { HiDesignMark } from '../apps/web/src/components/od/HiDesignMark';
import { LanguageSwitcher } from '../apps/web/src/components/od/LanguageSwitcher';
import { StudioErrorBoundary } from '../apps/web/src/components/od/StudioErrorBoundary';
import { ThemeSwitcher } from '../apps/web/src/components/od/ThemeSwitcher';
import NotFoundPage from '../apps/web/app/not-found';
import RouteErrorBoundary from '../apps/web/app/error';
import GlobalError from '../apps/web/app/global-error';

const CJK_RE = /[\u4e00-\u9fff]/;

function walkSourceFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name.startsWith('.next') ||
      entry.name === 'dist'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, acc);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts'))
    ) {
      acc.push(full);
    }
  }
  return acc;
}

function parseRgbString(raw: string): [number, number, number, number] {
  const m = raw.match(
    /rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+))?\s*\)/
  );
  assert.ok(m, `Expected rgb/rgba color string, got: ${raw}`);
  return [
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    m[4] !== undefined ? Number(m[4]) : 1,
  ];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const chan = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}

function contrastRatio(
  fg: [number, number, number],
  bg: [number, number, number]
): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const bright = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (bright + 0.05) / (dark + 0.05);
}

function compositeOver(
  fg: [number, number, number, number],
  bg: [number, number, number]
): [number, number, number] {
  const a = fg[3];
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
  ];
}

test('studioThemeShared normalizes modes, parses cookies, resolves themes, and maps branch colors', () => {
  assert.equal(DEFAULT_STUDIO_THEME_MODE, 'system');
  assert.equal(DEFAULT_RESOLVED_STUDIO_THEME, 'light');
  assert.equal(STUDIO_THEME_STORAGE_KEY, 'hidesign_studio_theme');
  assert.equal(STUDIO_THEME_COOKIE_NAME, 'hidesign_studio_theme');
  assert.equal(STUDIO_THEME_RESOLVED_COOKIE_NAME, 'hidesign_studio_theme_resolved');

  assert.equal(normalizeStudioThemeMode('dark'), 'dark');
  assert.equal(normalizeStudioThemeMode('  LIGHT '), 'light');
  assert.equal(normalizeStudioThemeMode('SYSTEM'), 'system');
  assert.equal(normalizeStudioThemeMode('sepia'), 'system');
  assert.equal(normalizeStudioThemeMode(''), 'system');
  assert.equal(normalizeStudioThemeMode(null), 'system');
  assert.equal(normalizeStudioThemeMode(42), 'system');

  assert.equal(normalizeResolvedStudioTheme('dark'), 'dark');
  assert.equal(normalizeResolvedStudioTheme(' LIGHT '), 'light');
  assert.equal(normalizeResolvedStudioTheme('system'), null);
  assert.equal(normalizeResolvedStudioTheme(undefined), null);

  assert.equal(resolveStudioTheme('dark', false), 'dark');
  assert.equal(resolveStudioTheme('dark', true), 'dark');
  assert.equal(resolveStudioTheme('light', true), 'light');
  assert.equal(resolveStudioTheme('light', false), 'light');
  assert.equal(resolveStudioTheme('system', true), 'dark');
  assert.equal(resolveStudioTheme('system', false), 'light');

  assert.deepEqual(parseCookieHeaderStudioTheme(null), {
    mode: 'system',
    resolved: null,
  });
  assert.deepEqual(parseCookieHeaderStudioTheme('foo=bar; hidesign_locale=en'), {
    mode: 'system',
    resolved: null,
  });
  assert.deepEqual(
    parseCookieHeaderStudioTheme(
      'hidesign_studio_theme=system; hidesign_studio_theme_resolved=dark'
    ),
    { mode: 'system', resolved: 'dark' }
  );
  // Explicit light/dark mode must override a stale resolved cookie
  assert.deepEqual(
    parseCookieHeaderStudioTheme(
      'hidesign_studio_theme=light; hidesign_studio_theme_resolved=dark'
    ),
    { mode: 'light', resolved: 'light' }
  );
  assert.deepEqual(
    parseCookieHeaderStudioTheme(
      'bad=%E0%A4%A; hidesign_studio_theme=DARK; hidesign_studio_theme_resolved=light'
    ),
    { mode: 'dark', resolved: 'dark' }
  );

  // Prepaint script must never touch data-theme (which belongs strictly to user prototypes)
  const prepaint = buildStudioThemePrepaintScript();
  assert.ok(prepaint.includes('data-studio-theme'));
  assert.ok(prepaint.includes('data-studio-theme-mode'));
  assert.ok(prepaint.includes('style.colorScheme'));
  assert.ok(prepaint.includes('hidesign_studio_theme_resolved='));
  assert.equal(
    /setAttribute\(['"]data-theme['"]/.test(prepaint),
    false,
    'Studio prepaint script must never mutate data-theme'
  );

  // Every canonical branch color from @hidesign/shared maps to a CSS custom property with light fallback
  const branchIds = [
    'main',
    'sketch-sync',
    'manual-edit',
    'auto-backup',
    'fork-alpha',
    'fork-beta',
    'fork-gamma',
    'fork-delta',
    'fork-epsilon',
    'fork-zeta',
  ];
  for (const bid of branchIds) {
    const rawHex = getBranchColor(bid);
    const mapped = resolveBranchUiColor(rawHex);
    assert.match(
      mapped,
      /^var\(--branch-[a-z0-9-]+,\s*#[0-9a-f]{6}\)$/i,
      `Branch ${bid} (${rawHex}) should map to CSS variable with hex fallback, got ${mapped}`
    );
    const tint = buildBranchTintBackground(rawHex);
    assert.ok(tint.includes('color-mix(in srgb, var(--branch-'));
  }
  assert.equal(resolveBranchUiColor('#ff00aa'), '#ff00aa');
});

test('readDefaultSketchToolColor stays dark ink #1c1b1a on light Excalidraw paper even when Studio & OS are in Dark Mode', () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;

  try {
    // Case 1: OS prefers-color-scheme: dark AND html[data-studio-theme="dark"], but Excalidraw canvas is light paper
    const fakeLightExcalidraw = {
      classList: { contains: () => false },
      getAttribute: () => null,
      closest: () => null,
    };
    (globalThis as Record<string, unknown>).window = {
      matchMedia: (q: string) => ({
        matches: q.includes('prefers-color-scheme: dark'),
      }),
    };
    (globalThis as Record<string, unknown>).document = {
      documentElement: {
        getAttribute: (attr: string) =>
          attr === 'data-studio-theme' ? 'dark' : null,
      },
      querySelector: (sel: string) =>
        sel === '.excalidraw' ? fakeLightExcalidraw : null,
    };
    assert.equal(
      readDefaultSketchToolColor(),
      '#1c1b1a',
      'Must NOT pick invisible white #ffffff strokes when Excalidraw is on light paper'
    );

    // Case 2: Explicit dark canvas contract (data-theme="dark") -> returns #ffffff
    (globalThis as Record<string, unknown>).document = {
      documentElement: {
        getAttribute: (attr: string) => (attr === 'data-theme' ? 'dark' : null),
      },
    };
    assert.equal(readDefaultSketchToolColor(), '#ffffff');
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
    if (prevDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
  }
});

test('RootLayout SSR resolves theme cookies and emits Frame-0 Zero-FOUC attributes without leaking data-theme', async () => {
  assert.deepEqual(
    await resolveRootLayoutStudioTheme(() => ({ mode: undefined, resolved: undefined })),
    { mode: 'system', resolved: 'light' }
  );
  assert.deepEqual(
    await resolveRootLayoutStudioTheme(() => ({ mode: 'system', resolved: 'dark' })),
    { mode: 'system', resolved: 'dark' }
  );
  assert.deepEqual(
    await resolveRootLayoutStudioTheme(() => ({ mode: 'dark', resolved: 'light' })),
    { mode: 'dark', resolved: 'dark' }
  );
  assert.deepEqual(
    await resolveRootLayoutStudioTheme(() => ({ mode: 'light', resolved: 'dark' })),
    { mode: 'light', resolved: 'light' }
  );

  // Backwards-compatible 2-argument call defaults to system + light
  const defaultHtml = renderToStaticMarkup(
    renderRootLayoutDocument(React.createElement('main', null, 'hello'), 'zh')
  );
  assert.match(defaultHtml, /data-studio-theme="light"/);
  assert.match(defaultHtml, /data-studio-theme-mode="system"/);
  assert.match(defaultHtml, /style="color-scheme:light"/);
  assert.equal(/\sdata-theme=/.test(defaultHtml), false);

  // Explicit SSR Dark Mode
  const darkEnHtml = renderToStaticMarkup(
    renderRootLayoutDocument(React.createElement('main', null, 'hello'), 'en', {
      mode: 'dark',
      resolved: 'dark',
    })
  );
  assert.match(darkEnHtml, /lang="en"/);
  assert.match(darkEnHtml, /data-locale="en"/);
  assert.match(darkEnHtml, /data-studio-theme="dark"/);
  assert.match(darkEnHtml, /data-studio-theme-mode="dark"/);
  assert.match(darkEnHtml, /style="color-scheme:dark"/);
  assert.ok(darkEnHtml.includes('hidesign_studio_theme'));
  assert.equal(/\sdata-theme=/.test(darkEnHtml), false);
});

test('ThemeSwitcher, HiDesignMark, and CommandPaletteModal provide 100% bilingual coverage with zero CJK leaks in English', () => {
  // Exact i18n catalog verification for all newly added Appearance keys
  const requiredAppearancePhrases = [
    '界面外观',
    '界面外观：深色模式',
    '界面外观：浅色模式',
    '界面外观：跟随系统',
    '跟随系统',
    '当前：深色',
    '当前：浅色',
    '跟随系统（深色）',
    '跟随系统（浅色）',
    '切换为深色外观（当前跟随系统）',
    '切换为浅色外观（当前跟随系统）',
    '切换为深色外观（Option+点击跟随系统）',
    '切换为浅色外观（Option+点击跟随系统）',
  ];
  for (const zhPhrase of requiredAppearancePhrases) {
    const enPhrase = ZH_TO_EN_EXACT[zhPhrase];
    assert.ok(enPhrase, `Missing i18nCatalog translation for: ${zhPhrase}`);
    assert.equal(
      CJK_RE.test(enPhrase!),
      false,
      `English translation for "${zhPhrase}" leaked CJK: "${enPhrase}"`
    );
  }

  // ThemeSwitcher SSR in zh & en across chrome & surface variants
  for (const locale of ['zh', 'en'] as const) {
    for (const mode of ['system', 'light', 'dark'] as const) {
      for (const resolved of ['light', 'dark'] as const) {
        if (mode !== 'system' && mode !== resolved) continue;
        const inner = React.createElement(
          StudioThemeProvider,
          { initialMode: mode, initialResolvedTheme: resolved },
          React.createElement(ThemeSwitcher, { variant: 'chrome' }),
          React.createElement(ThemeSwitcher, { variant: 'surface' })
        );
        const tree =
          locale === 'en'
            ? React.createElement(
                EnglishI18nProvider,
                null,
                React.createElement(I18nProvider, { initialLocale: 'en' }, inner)
              )
            : React.createElement(I18nProvider, { initialLocale: 'zh' }, inner);
        const html = renderToStaticMarkup(tree);
        assert.match(html, /data-hidesign-theme-switcher="true"/);
        assert.match(html, new RegExp(`data-studio-theme-mode="${mode}"`));
        assert.match(html, new RegExp(`data-studio-theme-resolved="${resolved}"`));
        assert.match(html, /od-theme-icon-moon/);
        assert.match(html, /od-theme-icon-sun/);
        if (locale === 'en') {
          assert.equal(
            CJK_RE.test(html),
            false,
            `ThemeSwitcher (${mode}/${resolved}) leaked CJK in English: ${html}`
          );
        }
      }
    }
  }

  // HiDesignMark adaptive attribute contract
  const adaptiveMarkHtml = renderToStaticMarkup(React.createElement(HiDesignMark));
  assert.match(adaptiveMarkHtml, /data-hidesign-mark-adaptive="true"/);
  assert.match(adaptiveMarkHtml, /fill="#181715"/);
  assert.match(adaptiveMarkHtml, /fill="#b84a27"/);

  const explicitDarkMarkHtml = renderToStaticMarkup(
    React.createElement(HiDesignMark, { variant: 'dark' })
  );
  assert.equal(explicitDarkMarkHtml.includes('data-hidesign-mark-adaptive'), false);

  const explicitLightMarkHtml = renderToStaticMarkup(
    React.createElement(HiDesignMark, { variant: 'light' })
  );
  assert.equal(explicitLightMarkHtml.includes('data-hidesign-mark-adaptive'), false);

  // CommandPaletteModal Appearance commands in zh & en
  const noop = () => {};
  for (const locale of ['zh', 'en'] as const) {
    const modalEl = React.createElement(
      StudioThemeProvider,
      { initialMode: 'dark', initialResolvedTheme: 'dark' },
      React.createElement(CommandPaletteModal, {
        open: true,
        projects: [],
        activeProject: null,
        designSystems: [],
        onClose: noop,
        onOpenProject: noop,
        onNewProject: noop,
        onChangeStage: noop,
        onSelectDesignSystem: noop,
        onOpenModelSettings: noop,
        onOpenShare: noop,
      })
    );
    const wrapped =
      locale === 'en'
        ? React.createElement(
            EnglishI18nProvider,
            null,
            React.createElement(I18nProvider, { initialLocale: 'en' }, modalEl)
          )
        : React.createElement(I18nProvider, { initialLocale: 'zh' }, modalEl);
    const html = renderToStaticMarkup(wrapped);
    if (locale === 'zh') {
      assert.ok(html.includes('界面外观：深色模式'));
      assert.ok(html.includes('界面外观：浅色模式'));
      assert.ok(html.includes('界面外观：跟随系统'));
      assert.ok(html.includes('>当前<'));
    } else {
      assert.ok(html.includes('Appearance: Dark Mode'));
      assert.ok(html.includes('Appearance: Light Mode'));
      assert.ok(html.includes('Appearance: Follow System'));
      assert.ok(html.includes('>Active<'));
      const strippedAutonym = html.replace(/简体中文/g, '');
      assert.equal(
        CJK_RE.test(strippedAutonym),
        false,
        `CommandPaletteModal leaked CJK in English mode`
      );
    }
  }
});

test('repo-wide dark mode CSS coverage & forbidden-file red-line audit', () => {
  const repoRoot = process.cwd();
  const globalsCss = fs.readFileSync(
    path.join(repoRoot, 'apps/web/app/globals.css'),
    'utf8'
  );
  const darkSectionStart = globalsCss.indexOf('html[data-studio-theme="dark"]');
  assert.ok(darkSectionStart > 0, 'Expected html[data-studio-theme="dark"] rules in globals.css');
  const darkCss = globalsCss.slice(darkSectionStart);

  // Verify red-line untouched files have zero git diff against HEAD
  const forbiddenPaths = [
    'apps/web/webpack/excalidraw-perf-patches.cjs',
    'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx',
  ];
  for (const rel of forbiddenPaths) {
    assert.ok(fs.existsSync(path.join(repoRoot, rel)), `Expected ${rel} to exist`);
    const diffOut = execFileSync('git', ['status', '--porcelain', '--', rel], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    assert.equal(
      diffOut,
      '',
      `Red-line constraint violated: ${rel} must not have uncommitted modifications (${diffOut})`
    );
  }

  // Every light-paper surface background class used in apps/web & packages/open-design-kit
  // must be explicitly mapped in the dark mode section of globals.css
  const lightPaperHexes = new Set<string>();
  const files = [
    ...walkSourceFiles(path.join(repoRoot, 'apps/web')),
    ...walkSourceFiles(path.join(repoRoot, 'packages/open-design-kit')),
  ];
  const bgHexRe = /\bbg-\[#([0-9a-fA-F]{6})\](?:\/\[?[0-9.]+\]?)?/g;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    let m: RegExpExecArray | null;
    while ((m = bgHexRe.exec(src)) !== null) {
      const hex = m[1].toLowerCase();
      // Check light neutral paper hexes (R, G, B all >= 0xe5)
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (r >= 0xe5 && g >= 0xe5 && b >= 0xe0) {
        // Brand specimen / semantic rose-tint swatches (#fdf6f2, #fdf5f1, #fdf2ee) are also checked
        if (Math.max(r, g, b) - Math.min(r, g, b) <= 18) {
          lightPaperHexes.add(hex);
        }
      }
    }
  }

  assert.ok(lightPaperHexes.size >= 15, 'Expected to discover studio light paper hex tokens');
  const unmappedHexes: string[] = [];
  for (const hex of lightPaperHexes) {
    if (!darkCss.toLowerCase().includes(`\\#${hex}`)) {
      unmappedHexes.push(`#${hex}`);
    }
  }
  assert.deepEqual(
    unmappedHexes,
    [],
    `Unmapped light-paper bg-[#hex] utilities missing from globals.css dark mode: ${unmappedHexes.join(', ')}`
  );
});

test('Headless Chromium verifies Frame-0 Zero-FOUC, concentric ThemeSwitcher parity, WCAG contrast, and prototype/sketch isolation', async () => {
  const browser = findHeadlessBrowserBinary();
  if (!browser) return;

  const repoRoot = process.cwd();
  const globalsCss = fs.readFileSync(
    path.join(repoRoot, 'apps/web/app/globals.css'),
    'utf8'
  );
  // Strip Tailwind v4 build-time directives (@import / @source / @theme) so raw CSS rules load cleanly in standalone CDP harness
  const darkRulesOnly = globalsCss
    .replace(/@import\s+["'][^"']+["']\s*;/g, '')
    .replace(/@source\s+["'][^"']+["']\s*;/g, '')
    .replace(/@theme\s+inline\s*\{[\s\S]*?\}/g, '');

  const switcherPairHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(
        StudioThemeProvider,
        { initialMode: 'system', initialResolvedTheme: 'light' },
        React.createElement(
          'div',
          { id: 'chrome-controls', style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          React.createElement(ThemeSwitcher, { variant: 'surface' }),
          React.createElement(LanguageSwitcher, { variant: 'surface' }),
          React.createElement(HiDesignMark, { size: 22 })
        )
      )
    )
  );

  const docHtml = `<!doctype html>
<html lang="zh-CN" data-studio-theme="light" data-studio-theme-mode="system" style="color-scheme:light">
<head>
<meta charset="utf-8" />
<script>${buildStudioThemePrepaintScript()}</script>
<style>
  *, *::before, *::after { box-sizing: border-box; border: 0 solid transparent; margin: 0; padding: 0; }
  .inline-flex { display: inline-flex; }
  .flex { display: flex; }
  .items-center { align-items: center; }
  .justify-center { justify-content: center; }
  .shrink-0 { flex-shrink: 0; }
  .h-7 { height: calc(0.25rem * 7); }
  .w-7 { width: calc(0.25rem * 7); }
  .h-3\\.5 { height: calc(0.25rem * 3.5); }
  .w-3\\.5 { width: calc(0.25rem * 3.5); }
  .h-full { height: 100%; }
  .p-\\[2px\\] { padding: 2px; }
  .px-1\\.5 { padding-inline: calc(0.25rem * 1.5); }
  .gap-0\\.5 { gap: calc(0.25rem * 0.5); }
  .border { border-width: 1px; }
  .rounded-\\[6px\\] { border-radius: 6px; }
  .rounded-\\[3px\\] { border-radius: 3px; }
  .bg-white { background-color: #ffffff; }
  .bg-\\[\\#f4f3ef\\] { background-color: #f4f3ef; }
  .bg-\\[\\#faf9f6\\] { background-color: #faf9f6; }
  .bg-\\[\\#141413\\] { background-color: #141413; }
  .bg-\\[\\#181715\\] { background-color: #181715; }
  .bg-amber-50 { background-color: #fffbeb; }
  .bg-emerald-50 { background-color: #ecfdf5; }
  .bg-red-50 { background-color: #fef2f2; }
  .text-\\[\\#181715\\] { color: #181715; }
  .text-\\[\\#68665f\\] { color: #68665f; }
  .text-\\[\\#8a8880\\] { color: #8a8880; }
  .text-white { color: #ffffff; }
  .text-amber-800 { color: #92400e; }
  .text-emerald-800 { color: #065f46; }
  .text-red-800 { color: #991b1b; }
  .border-black\\/\\[0\\.08\\] { border-color: rgba(0, 0, 0, 0.08); }
  .border-white { border-color: #ffffff; }
  ${darkRulesOnly}
</style>
</head>
<body style="background:var(--bg);color:var(--text);padding:24px;">
  ${switcherPairHtml}
  <div id="card-surface" class="bg-white border border-black/[0.08]" style="padding:16px;margin-top:12px;">
    <h1 id="txt-primary" class="text-[#181715]">Primary Heading</h1>
    <p id="txt-secondary" class="text-[#68665f]">Secondary Description</p>
    <span id="txt-muted" class="text-[#8a8880]">Muted Metadata</span>
    <button id="cta-primary" class="bg-[#181715] text-white" style="padding:6px 12px;">Primary CTA</button>
  </div>
  <!-- Prototype light canvas overlaid by floating status badges -->
  <div id="proto-light" class="od-proto-surface-light" style="padding:16px;">
    <span id="proto-light-inner" class="text-[#181715]">User Light Prototype Text</span>
  </div>
  <span id="badge-amber" class="bg-amber-50 text-amber-800">评审中</span>
  <span id="badge-emerald" class="bg-emerald-50 text-emerald-800">已定稿</span>
  <span id="badge-red" class="bg-red-50 text-red-800">异常</span>
  <!-- Prototype dark canvas -->
  <div id="proto-dark" class="od-proto-surface-dark" style="padding:16px;"></div>
  <!-- Sketch SVG drafting vellum board -->
  <div id="sketch-board" data-sketch-paper-board="true">
    <div id="sketch-inner-white" class="bg-white text-[#181715]">Wireframe Box</div>
  </div>
  <!-- Dark code/handoff zone must not double-invert bg-[#141413] to ivory -->
  <div id="dark-code-zone" data-studio-dark-zone="true" class="bg-[#141413] text-white">
    <span id="dark-zone-child" class="bg-[#141413]">const x = 1;</span>
  </div>
  <!-- Comment pin over white canvas -->
  <button id="comment-pin" data-comment-pin="true" class="border border-white bg-[#181715] text-white">1</button>
  <!-- Excalidraw subtree isolation -->
  <div class="excalidraw"><div id="excalidraw-panel" class="bg-white text-[#181715]">Tool</div></div>
</body>
</html>`;

  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hidesign-darkmode-cdp-'));
  let stderrLog = '';
  let resolvedPort = 0;
  const chromeProc = spawn(
    browser.executablePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-proxy-server',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  chromeProc.stderr?.on('data', (chunk: Buffer) => {
    stderrLog += chunk.toString('utf8');
    if (!resolvedPort) {
      const m = stderrLog.match(/DevTools listening on ws:\/\/[^:/]+:(\d+)\//);
      if (m) resolvedPort = Number(m[1]);
    }
  });

  try {
    let wsUrl = '';
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (resolvedPort > 0) {
        try {
          const list = (await fetch(`http://127.0.0.1:${resolvedPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
          const page = list.find((p) => p.type === 'page');
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry
        }
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.ok(wsUrl, `Failed to attach CDP: ${stderrLog.slice(0, 400)}`);

    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });

    let seq = 0;
    const pending = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (msg.id && pending.has(msg.id)) {
        const h = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) h.reject(new Error(msg.error.message));
        else h.resolve(msg.result);
      }
    });

    const sendCdp = (method: string, params: Record<string, unknown> = {}) => {
      const id = ++seq;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    };

    await sendCdp('Page.enable');
    await sendCdp('Runtime.enable');
    await sendCdp('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'dark' }],
    });

    for (const dpr of [1, 1.25, 1.5, 2]) {
      await sendCdp('Emulation.setDeviceMetricsOverride', {
        width: 1024,
        height: 768,
        deviceScaleFactor: dpr,
        mobile: false,
      });
      if (dpr === 1) {
        await sendCdp('Page.navigate', {
          url: `data:text/html;charset=utf-8,${encodeURIComponent(docHtml)}`,
        });
      }
      await new Promise((r) => setTimeout(r, 120));

      const evalRes = (await sendCdp('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const themeBtn = document.querySelector('[data-hidesign-theme-switcher="true"]');
          const langBtn = document.querySelector('[data-active-locale]');
          const moon = themeBtn.querySelector('.od-theme-icon-moon');
          const sun = themeBtn.querySelector('.od-theme-icon-sun');
          const markBg = document.querySelector('[data-hidesign-mark-adaptive="true"] [data-mark-part="bg"]');
          const cs = (id) => getComputedStyle(document.getElementById(id));
          return {
            htmlTheme: document.documentElement.getAttribute('data-studio-theme'),
            htmlMode: document.documentElement.getAttribute('data-studio-theme-mode'),
            leakedDataTheme: document.documentElement.getAttribute('data-theme'),
            colorScheme: getComputedStyle(document.documentElement).colorScheme,
            themeH: themeBtn.getBoundingClientRect().height,
            themeW: themeBtn.getBoundingClientRect().width,
            themeR: parseFloat(getComputedStyle(themeBtn).borderRadius),
            langH: langBtn.getBoundingClientRect().height,
            langR: parseFloat(getComputedStyle(langBtn).borderRadius),
            moonDisplay: getComputedStyle(moon).display,
            sunDisplay: getComputedStyle(sun).display,
            markFill: getComputedStyle(markBg).fill,
            bodyBg: getComputedStyle(document.body).backgroundColor,
            cardBg: cs('card-surface').backgroundColor,
            primaryFg: cs('txt-primary').color,
            secondaryFg: cs('txt-secondary').color,
            mutedFg: cs('txt-muted').color,
            ctaBg: cs('cta-primary').backgroundColor,
            ctaFg: cs('cta-primary').color,
            amberBg: cs('badge-amber').backgroundColor,
            amberFg: cs('badge-amber').color,
            emeraldBg: cs('badge-emerald').backgroundColor,
            emeraldFg: cs('badge-emerald').color,
            redBg: cs('badge-red').backgroundColor,
            redFg: cs('badge-red').color,
            protoLightBg: cs('proto-light').backgroundColor,
            protoDarkBg: cs('proto-dark').backgroundColor,
            sketchBoardBg: cs('sketch-board').backgroundColor,
            sketchInnerBg: cs('sketch-inner-white').backgroundColor,
            sketchInnerFg: cs('sketch-inner-white').color,
            darkZoneBg: cs('dark-code-zone').backgroundColor,
            darkZoneChildBg: cs('dark-zone-child').backgroundColor,
            pinBg: cs('comment-pin').backgroundColor,
            pinFg: cs('comment-pin').color,
            pinBorder: cs('comment-pin').borderTopColor,
            excalidrawBg: cs('excalidraw-panel').backgroundColor,
            excalidrawFg: cs('excalidraw-panel').color,
          };
        })()`,
      })) as { result?: { value?: Record<string, any> } };

      const m = evalRes.result?.value;
      assert.ok(m, `Expected metrics at DPR=${dpr}`);

      // 1. Frame-0 Zero-FOUC & attribute hygiene
      assert.equal(m.htmlTheme, 'dark');
      assert.equal(m.htmlMode, 'system');
      assert.equal(m.leakedDataTheme, null);
      assert.equal(m.colorScheme, 'dark');
      assert.equal(m.moonDisplay, 'none');
      assert.notEqual(m.sunDisplay, 'none');
      assert.equal(m.markFill, 'rgb(242, 240, 234)');

      // 2. Equal-height concentric geometry alongside LanguageSwitcher across all DPRs
      assert.ok(
        Math.abs(m.themeH - m.langH) <= 0.05,
        `DPR=${dpr}: ThemeSwitcher height (${m.themeH}) must equal LanguageSwitcher height (${m.langH})`
      );
      assert.ok(Math.abs(m.themeH - m.themeW) <= 0.05);
      assert.equal(m.themeR, m.langR);

      if (dpr === 2) {
        // 3. WCAG AA/AAA Contrast Audit on dark surfaces & overlaid status badges
        const bodyRgb = parseRgbString(m.bodyBg).slice(0, 3) as [number, number, number];
        const cardRgb = parseRgbString(m.cardBg).slice(0, 3) as [number, number, number];
        const primaryRgb = parseRgbString(m.primaryFg).slice(0, 3) as [number, number, number];
        const secondaryRgb = parseRgbString(m.secondaryFg).slice(0, 3) as [number, number, number];
        const mutedRgb = parseRgbString(m.mutedFg).slice(0, 3) as [number, number, number];
        const ctaBgRgb = parseRgbString(m.ctaBg).slice(0, 3) as [number, number, number];
        const ctaFgRgb = parseRgbString(m.ctaFg).slice(0, 3) as [number, number, number];

        assert.ok(
          contrastRatio(primaryRgb, bodyRgb) >= 13,
          `Expected primary text contrast >= 13:1 on body, got ${contrastRatio(primaryRgb, bodyRgb)}`
        );
        assert.ok(
          contrastRatio(primaryRgb, cardRgb) >= 11,
          `Expected primary text contrast >= 11:1 on card, got ${contrastRatio(primaryRgb, cardRgb)}`
        );
        assert.ok(
          contrastRatio(secondaryRgb, cardRgb) >= 6.5,
          `Expected secondary text contrast >= 6.5:1 on card, got ${contrastRatio(secondaryRgb, cardRgb)}`
        );
        assert.ok(
          contrastRatio(mutedRgb, cardRgb) >= 4.5,
          `Expected muted text contrast >= 4.5:1 on card, got ${contrastRatio(mutedRgb, cardRgb)}`
        );
        assert.ok(
          contrastRatio(ctaFgRgb, ctaBgRgb) >= 11,
          `Expected inverted ivory CTA contrast >= 11:1, got ${contrastRatio(ctaFgRgb, ctaBgRgb)}`
        );

        // Status badges must maintain >= 7.5:1 contrast even when composited over pure white #ffffff prototype thumbnails
        const whiteBg: [number, number, number] = [255, 255, 255];
        for (const [name, bgStr, fgStr] of [
          ['amber', m.amberBg, m.amberFg],
          ['emerald', m.emeraldBg, m.emeraldFg],
          ['red', m.redBg, m.redFg],
        ] as const) {
          const effBg = compositeOver(parseRgbString(bgStr), whiteBg);
          const fg = parseRgbString(fgStr).slice(0, 3) as [number, number, number];
          const ratio = contrastRatio(fg, effBg);
          assert.ok(
            ratio >= 7.5,
            `Expected ${name} badge overlaid on #ffffff thumbnail to maintain >= 7.5:1 contrast, got ${ratio}`
          );
        }

        // 4. Strict Isolation Boundaries
        assert.equal(m.protoLightBg, 'rgb(255, 255, 255)');
        assert.equal(m.protoDarkBg, 'rgb(20, 20, 19)');
        assert.equal(m.sketchBoardBg, 'rgb(236, 233, 225)');
        assert.equal(m.sketchInnerBg, 'rgb(255, 255, 255)');
        assert.equal(m.sketchInnerFg, 'rgb(24, 23, 21)');
        assert.equal(m.darkZoneBg, 'rgb(20, 20, 19)');
        assert.equal(m.darkZoneChildBg, 'rgb(20, 20, 19)');
        assert.equal(m.pinBg, 'rgb(24, 23, 21)');
        assert.equal(m.pinFg, 'rgb(255, 255, 255)');
        assert.equal(m.pinBorder, 'rgb(255, 255, 255)');
        assert.equal(m.excalidrawBg, 'rgb(255, 255, 255)');
        assert.equal(m.excalidrawFg, 'rgb(24, 23, 21)');
      }
    }

    ws.close();
  } finally {
    chromeProc.kill('SIGKILL');
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('NotFoundPage, RouteErrorBoundary, GlobalError, and StudioErrorBoundary provide ThemeSwitcher + LanguageSwitcher with 100% bilingual parity', () => {
  const noop = () => {};
  const sampleErr = new Error('连接模型接口超时或网络不可达');

  for (const locale of ['zh', 'en'] as const) {
    const wrap = (el: React.ReactElement) => {
      const themed = React.createElement(
        StudioThemeProvider,
        { initialMode: 'dark', initialResolvedTheme: 'dark' },
        el
      );
      return locale === 'en'
        ? React.createElement(
            EnglishI18nProvider,
            null,
            React.createElement(I18nProvider, { initialLocale: 'en' }, themed)
          )
        : React.createElement(I18nProvider, { initialLocale: 'zh' }, themed);
    };

    const notFoundHtml = renderToStaticMarkup(wrap(React.createElement(NotFoundPage)));
    assert.match(notFoundHtml, /data-hidesign-not-found="true"/);
    assert.match(notFoundHtml, /data-hidesign-theme-switcher="true"/);
    assert.match(notFoundHtml, /data-hidesign-lang-switcher="true"/);

    const routeErrHtml = renderToStaticMarkup(
      wrap(React.createElement(RouteErrorBoundary, { error: sampleErr, reset: noop }))
    );
    assert.match(routeErrHtml, /data-hidesign-route-error="true"/);
    assert.match(routeErrHtml, /data-hidesign-theme-switcher="true"/);
    assert.match(routeErrHtml, /data-hidesign-lang-switcher="true"/);

    // StudioErrorBoundary fallback state
    const boundary = new StudioErrorBoundary({ children: null });
    boundary.state = { hasError: true, message: '界面渲染出现异常' };
    const studioErrHtml = renderToStaticMarkup(wrap(boundary.render() as React.ReactElement));
    assert.match(studioErrHtml, /data-hidesign-theme-switcher="true"/);
    assert.match(studioErrHtml, /data-hidesign-lang-switcher="true"/);

    if (locale === 'en') {
      for (const [name, html] of [
        ['NotFoundPage', notFoundHtml],
        ['RouteErrorBoundary', routeErrHtml],
        ['StudioErrorBoundary', studioErrHtml],
      ] as const) {
        const stripped = html
          .replace(/>中</g, '><')
          .replace(/\(切换为中文\)/g, '');
        assert.equal(
          CJK_RE.test(stripped),
          false,
          `${name} leaked CJK in English mode: ${stripped}`
        );
      }
      assert.ok(notFoundHtml.includes('Page Not Found'));
      assert.ok(routeErrHtml.includes('Page Load Error'));
      assert.ok(routeErrHtml.includes('Model API connection timed out or network unreachable'));
    } else {
      assert.ok(notFoundHtml.includes('页面不存在或已移除'));
      assert.ok(routeErrHtml.includes('页面加载出现异常'));
    }
  }

  // GlobalError renders its own <html> + prepaint Zero-FOUC script + ThemeSwitcher
  const globalErrHtml = renderToStaticMarkup(
    React.createElement(GlobalError, { error: sampleErr, reset: noop })
  );
  assert.match(globalErrHtml, /data-hidesign-global-error="true"/);
  assert.match(globalErrHtml, /data-hidesign-theme-switcher="true"/);
  assert.ok(
    globalErrHtml.includes('hidesign_studio_theme'),
    'GlobalError must inject Zero-FOUC theme prepaint script in <head>'
  );
});

test('Headless Chromium verifies inverted-keycap descendant contrast, responsive shadow-none resets, dual-polarity curtain divider, Tier-5 WCAG AA contrast, and vermilion hover', async () => {
  const browser = findHeadlessBrowserBinary();
  if (!browser) return;

  const repoRoot = process.cwd();
  const globalsCss = fs.readFileSync(
    path.join(repoRoot, 'apps/web/app/globals.css'),
    'utf8'
  );
  const darkRulesOnly = globalsCss
    .replace(/@import\s+["'][^"']+["']\s*;/g, '')
    .replace(/@source\s+["'][^"']+["']\s*;/g, '')
    .replace(/@theme\s+inline\s*\{[\s\S]*?\}/g, '');

  const docHtml = `<!doctype html>
<html lang="zh-CN" data-studio-theme="dark" data-studio-theme-mode="dark" style="color-scheme:dark">
<head>
<meta charset="utf-8" />
<style>
  *, *::before, *::after { box-sizing: border-box; border: 0 solid transparent; margin: 0; padding: 0; }
  .bg-white { background-color: #ffffff; }
  .bg-\\[\\#f4f3ef\\] { background-color: #f4f3ef; }
  .bg-\\[\\#141413\\] { background-color: #141413; }
  .bg-\\[\\#181715\\] { background-color: #181715; }
  .bg-\\[\\#181715\\]\\/45 { background-color: rgba(24, 23, 21, 0.45); }
  .bg-white\\/15 { background-color: rgba(255, 255, 255, 0.15); }
  .bg-white\\/40 { background-color: rgba(255, 255, 255, 0.40); }
  .bg-emerald-300 { background-color: #6ee7b7; }
  .text-white { color: #ffffff; }
  .text-white\\/85 { color: rgba(255, 255, 255, 0.85); }
  .text-white\\/75 { color: rgba(255, 255, 255, 0.75); }
  .text-white\\/70 { color: rgba(255, 255, 255, 0.70); }
  .text-\\[\\#a2a19b\\] { color: #a2a19b; }
  .text-\\[\\#9b9a94\\] { color: #9b9a94; }
  .text-\\[\\#b84a27\\] { color: #b84a27; }
  .border-2 { border-width: 2px; }
  .border-white\\/30 { border-color: rgba(255, 255, 255, 0.30); }
  .border-t-white { border-top-color: #ffffff; }
  .shadow-xl { --tw-shadow: 0 20px 25px -5px rgba(0,0,0,0.1); box-shadow: var(--tw-shadow); }
  .shadow-lg { --tw-shadow: 0 10px 15px -3px rgba(0,0,0,0.1); box-shadow: var(--tw-shadow); }
  @media (min-width: 768px) { .md\\:shadow-none { --tw-shadow: 0 0 #0000; box-shadow: var(--tw-shadow); } }
  @media (min-width: 1280px) { .xl\\:shadow-none { --tw-shadow: 0 0 #0000; box-shadow: var(--tw-shadow); } }
  ${darkRulesOnly}
</style>
</head>
<body style="background:var(--bg);color:var(--text);padding:24px;">
  <!-- 1. Inverted active DS pill & View-State row with fractional white children -->
  <div id="active-ds-pill" class="bg-[#141413] text-white" style="padding:8px;">
    <span id="ds-badge" class="bg-white/15 text-white/85">自建</span>
    <button id="ds-edit-btn" class="text-white/75 hover:bg-white/15 hover:text-white">Edit</button>
    <div id="state-desc" class="text-white/70">完整业务数据视图</div>
    <span id="state-dot-native" class="bg-emerald-300" style="display:inline-block;width:6px;height:6px;"></span>
    <span id="state-dot-fallback" class="bg-white/40" style="display:inline-block;width:6px;height:6px;"></span>
  </div>
  <!-- 2. Create-project .od-send-btn spinner -->
  <button id="send-btn" class="od-send-btn" style="padding:8px;">
    <span id="send-spinner" class="animate-spin border-2 border-white/30 border-t-white" style="display:inline-block;width:12px;height:12px;"></span>
  </button>
  <!-- 3. Tier 5 stepper index on card & sidebar hint on rail -->
  <div id="dark-card" class="bg-white" style="padding:8px;">
    <span id="stepper-idx" class="text-[#a2a19b]">1</span>
  </div>
  <aside id="dark-rail" class="bg-[#f4f3ef] shadow-xl md:shadow-none" style="padding:8px;">
    <span id="rail-hint" class="text-[#9b9a94]">原型</span>
  </aside>
  <aside id="docked-inspector" class="bg-white shadow-lg xl:shadow-none" style="padding:8px;">Inspector</aside>
  <!-- 4. PrototypeCompareStage dual-polarity curtain divider & scroll rail thumb -->
  <div id="curtain-line" data-curtain-divider-line="true" class="bg-[#181715]" style="width:2px;height:40px;"></div>
  <div id="curtain-thumb" class="bg-[#181715]/45 hover:bg-[#181715]/70" style="width:10px;height:40px;"></div>
  <!-- 5. VersionTreeModal archive vermilion hover button -->
  <button id="archive-btn" class="bg-white text-[#b84a27] hover:bg-[#b84a27] hover:text-white" style="padding:4px 8px;">立即留档</button>
</body>
</html>`;

  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hidesign-darkmode-reg-'));
  let stderrLog = '';
  let resolvedPort = 0;
  const chromeProc = spawn(
    browser.executablePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-proxy-server',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  chromeProc.stderr?.on('data', (chunk: Buffer) => {
    stderrLog += chunk.toString('utf8');
    if (!resolvedPort) {
      const m = stderrLog.match(/DevTools listening on ws:\/\/[^:/]+:(\d+)\//);
      if (m) resolvedPort = Number(m[1]);
    }
  });

  try {
    let wsUrl = '';
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (resolvedPort > 0) {
        try {
          const list = (await fetch(`http://127.0.0.1:${resolvedPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
          const page = list.find((p) => p.type === 'page');
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry
        }
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.ok(wsUrl, `Failed to attach CDP: ${stderrLog.slice(0, 400)}`);

    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });

    let seq = 0;
    const pending = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (msg.id && pending.has(msg.id)) {
        const h = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) h.reject(new Error(msg.error.message));
        else h.resolve(msg.result);
      }
    });

    const sendCdp = (method: string, params: Record<string, unknown> = {}) => {
      const id = ++seq;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    };

    await sendCdp('Page.enable');
    await sendCdp('Runtime.enable');
    await sendCdp('DOM.enable');
    await sendCdp('CSS.enable');
    await sendCdp('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await sendCdp('Page.navigate', {
      url: `data:text/html;charset=utf-8,${encodeURIComponent(docHtml)}`,
    });
    await new Promise((r) => setTimeout(r, 150));

    const docRoot = (await sendCdp('DOM.getDocument')) as { root: { nodeId: number } };
    const archiveNode = (await sendCdp('DOM.querySelector', {
      nodeId: docRoot.root.nodeId,
      selector: '#archive-btn',
    })) as { nodeId: number };
    await sendCdp('CSS.forcePseudoState', {
      nodeId: archiveNode.nodeId,
      forcedPseudoClasses: ['hover'],
    });

    const evalRes = (await sendCdp('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const cs = (id) => getComputedStyle(document.getElementById(id));
        return {
          pillBg: cs('active-ds-pill').backgroundColor,
          badgeBg: cs('ds-badge').backgroundColor,
          badgeFg: cs('ds-badge').color,
          editFg: cs('ds-edit-btn').color,
          descFg: cs('state-desc').color,
          nativeDotBg: cs('state-dot-native').backgroundColor,
          fallbackDotBg: cs('state-dot-fallback').backgroundColor,
          sendBg: cs('send-btn').backgroundColor,
          spinnerTopBorder: cs('send-spinner').borderTopColor,
          cardBg: cs('dark-card').backgroundColor,
          stepperFg: cs('stepper-idx').color,
          railBg: cs('dark-rail').backgroundColor,
          railHintFg: cs('rail-hint').color,
          railShadow: cs('dark-rail').boxShadow,
          inspectorShadow: cs('docked-inspector').boxShadow,
          curtainLineBg: cs('curtain-line').backgroundColor,
          curtainThumbBg: cs('curtain-thumb').backgroundColor,
          archiveHoverBg: cs('archive-btn').backgroundColor,
          archiveHoverFg: cs('archive-btn').color,
        };
      })()`,
    })) as { result?: { value?: Record<string, string> } };

    const m = evalRes.result?.value;
    assert.ok(m, 'Expected computed regression metrics');

    // 1. Inverted warm-ivory pill children maintain high WCAG AA contrast
    const pillBg = parseRgbString(m.pillBg).slice(0, 3) as [number, number, number];
    const badgeEffBg = compositeOver(parseRgbString(m.badgeBg), pillBg);
    const badgeEffFg = compositeOver(parseRgbString(m.badgeFg), badgeEffBg);
    assert.ok(
      contrastRatio(badgeEffFg, badgeEffBg) >= 5.5,
      `Expected DS badge text contrast >= 5.5:1 on ivory pill, got ${contrastRatio(badgeEffFg, badgeEffBg)}`
    );
    const editEffFg = compositeOver(parseRgbString(m.editFg), pillBg);
    assert.ok(
      contrastRatio(editEffFg, pillBg) >= 6.0,
      `Expected DS edit/preview icon contrast >= 6.0:1 on ivory pill, got ${contrastRatio(editEffFg, pillBg)}`
    );
    const descEffFg = compositeOver(parseRgbString(m.descFg), pillBg);
    assert.ok(
      contrastRatio(descEffFg, pillBg) >= 6.0,
      `Expected View-State active description contrast >= 6.0:1 on ivory row, got ${contrastRatio(descEffFg, pillBg)}`
    );
    const nativeDotRgb = parseRgbString(m.nativeDotBg).slice(0, 3) as [number, number, number];
    assert.ok(
      contrastRatio(nativeDotRgb, pillBg) >= 4.0,
      `Expected native emerald dot contrast >= 4.0:1 on ivory row, got ${contrastRatio(nativeDotRgb, pillBg)}`
    );

    // 2. .od-send-btn loading spinner top border is crisp dark ink on ivory button
    const sendBg = parseRgbString(m.sendBg).slice(0, 3) as [number, number, number];
    const spinnerTop = parseRgbString(m.spinnerTopBorder).slice(0, 3) as [number, number, number];
    assert.ok(
      contrastRatio(spinnerTop, sendBg) >= 11,
      `Expected .od-send-btn spinner contrast >= 11:1, got ${contrastRatio(spinnerTop, sendBg)}`
    );

    // 3. Tier-5 stepper index & sidebar hint meet WCAG AA (>= 4.5:1)
    const cardBg = parseRgbString(m.cardBg).slice(0, 3) as [number, number, number];
    const stepperFg = parseRgbString(m.stepperFg).slice(0, 3) as [number, number, number];
    assert.ok(
      contrastRatio(stepperFg, cardBg) >= 4.5,
      `Expected Tier-5 stepper index contrast >= 4.5:1 on card, got ${contrastRatio(stepperFg, cardBg)}`
    );
    const railBg = parseRgbString(m.railBg).slice(0, 3) as [number, number, number];
    const railHintFg = parseRgbString(m.railHintFg).slice(0, 3) as [number, number, number];
    assert.ok(
      contrastRatio(railHintFg, railBg) >= 4.5,
      `Expected Tier-5 sidebar hint contrast >= 4.5:1 on rail, got ${contrastRatio(railHintFg, railBg)}`
    );

    // 4. Docked md:shadow-none and xl:shadow-none are NOT crushed by unlayered dark shadow rules
    assert.equal(m.railShadow, 'none', `Expected md:shadow-none to resolve to 'none', got ${m.railShadow}`);
    assert.equal(
      m.inspectorShadow,
      'none',
      `Expected xl:shadow-none to resolve to 'none', got ${m.inspectorShadow}`
    );

    // 5. Dual-polarity curtain divider stays dark #181715 (>15:1 on #ffffff light prototypes) & scroll thumb is visible on dark stage
    assert.equal(m.curtainLineBg, 'rgb(24, 23, 21)');
    const darkGround: [number, number, number] = [18, 18, 16];
    const thumbEff = compositeOver(parseRgbString(m.curtainThumbBg), darkGround);
    assert.ok(
      contrastRatio(thumbEff, darkGround) >= 2.6,
      `Expected curtain scroll rail thumb contrast >= 2.6:1 on dark ground, got ${contrastRatio(thumbEff, darkGround)}`
    );

    // 6. Vermilion archive button :hover transitions cleanly to vermilion fill + white ink
    const hoverBg = parseRgbString(m.archiveHoverBg).slice(0, 3) as [number, number, number];
    const hoverFg = parseRgbString(m.archiveHoverFg).slice(0, 3) as [number, number, number];
    assert.equal(m.archiveHoverFg, 'rgb(255, 255, 255)');
    assert.ok(
      contrastRatio(hoverFg, hoverBg) >= 3.8,
      `Expected vermilion hover button contrast >= 3.8:1, got ${contrastRatio(hoverFg, hoverBg)}`
    );

    ws.close();
  } finally {
    chromeProc.kill('SIGKILL');
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
});
