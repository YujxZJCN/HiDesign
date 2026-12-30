import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  getBranchColor,
  type ProjectRecord,
  type WorkspaceBrandAssetRecord,
} from '../packages/shared/src/index';
import { ZH_TO_EN_EXACT } from '../packages/shared/src/i18nCatalog';
import { readDefaultSketchToolColor } from '../packages/open-design-kit/src/sketch/sketch-colors';
import {
  parseSketchWorkspaceDocument,
  sanitizeExcalidrawAppState,
  serializeExcalidrawSketchScene,
  STRIPPED_EXCALIDRAW_APP_STATE_KEYS,
} from '../packages/open-design-kit/src/sketch/sketch-model';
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
import { buildStandaloneSketchSvgMarkup } from '../apps/web/src/lib/sketchRasterizer';
import { buildMergedProductSpecDocument } from '../apps/web/src/lib/productSpecExporter';
import { BrandAssetsModal } from '../apps/web/src/components/od/BrandAssetsModal';
import { CommandPaletteModal } from '../apps/web/src/components/od/CommandPaletteModal';
import { HiDesignMark } from '../apps/web/src/components/od/HiDesignMark';
import { LanguageSwitcher } from '../apps/web/src/components/od/LanguageSwitcher';
import { ProjectThumbnailCover } from '../apps/web/src/components/od/ProjectThumbnailCover';
import {
  computeExcalidrawDarkHostBgColor,
  SketchCanvasHost,
  syncLiveExcalidrawTheme,
} from '../apps/web/src/components/od/SketchCanvasHost';
import { StudioErrorBoundary } from '../apps/web/src/components/od/StudioErrorBoundary';
import { ThemeSwitcher } from '../apps/web/src/components/od/ThemeSwitcher';
import { VersionVisualStage } from '../apps/web/src/components/od/VersionVisualStage';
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
  <!-- Sketch SVG obsidian drafting board (wireframe SVG filtered, inner HTML chrome & Lucide icons unfiltered) -->
  <div id="sketch-board" data-sketch-paper-board="true" class="bg-[#fcfbf9]">
    <svg id="sketch-wireframe-svg" data-sketch-wireframe-svg="true" viewBox="0 0 100 40"></svg>
    <div id="sketch-inner-white" class="bg-white text-[#181715]">
      Wireframe Box
      <svg id="sketch-lucide-icon" class="lucide" viewBox="0 0 24 24"></svg>
    </div>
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
            sketchWireframeFilter: cs('sketch-wireframe-svg').filter,
            sketchLucideFilter: cs('sketch-lucide-icon').filter,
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

        // 4. Strict Isolation Boundaries & Dark Sketch Board Parity
        assert.equal(m.protoLightBg, 'rgb(255, 255, 255)');
        assert.equal(m.protoDarkBg, 'rgb(20, 20, 19)');
        assert.equal(m.sketchBoardBg, 'rgb(20, 20, 18)');
        assert.match(m.sketchWireframeFilter, /invert\(0\.93\)\s+hue-rotate\(180deg\)/);
        assert.equal(m.sketchLucideFilter, 'none');
        assert.equal(m.sketchInnerBg, 'rgb(30, 30, 27)');
        assert.equal(m.sketchInnerFg, 'rgb(242, 240, 234)');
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

interface DecodedPngImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngBuffer(buf: Buffer): DecodedPngImage {
  assert.equal(
    buf.subarray(0, 8).toString('hex'),
    '89504e470d0a1a0a',
    'Expected valid PNG signature'
  );
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  assert.ok(width > 0 && height > 0, 'Expected positive PNG dimensions');
  assert.equal(bitDepth, 8, `Expected 8-bit PNG, got ${bitDepth}`);
  assert.ok(colorType === 6 || colorType === 2, `Unsupported PNG colorType ${colorType}`);
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const unfiltered = new Uint8Array(height * stride);

  let inPos = 0;
  for (let y = 0; y < height; y += 1) {
    const filterType = raw[inPos++];
    const rowStart = y * stride;
    const prevRowStart = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const byte = raw[inPos++];
      const left = x >= bpp ? unfiltered[rowStart + x - bpp] : 0;
      const up = y > 0 ? unfiltered[prevRowStart + x] : 0;
      const upLeft = y > 0 && x >= bpp ? unfiltered[prevRowStart + x - bpp] : 0;
      let recon = byte;
      if (filterType === 1) recon = (byte + left) & 0xff;
      else if (filterType === 2) recon = (byte + up) & 0xff;
      else if (filterType === 3) recon = (byte + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) recon = (byte + paethPredictor(left, up, upLeft)) & 0xff;
      unfiltered[rowStart + x] = recon;
    }
  }

  if (bpp === 4) {
    return { width, height, rgba: unfiltered };
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < unfiltered.length; i += 3, j += 4) {
    rgba[j] = unfiltered[i];
    rgba[j + 1] = unfiltered[i + 1];
    rgba[j + 2] = unfiltered[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

function readPngPixel(
  img: DecodedPngImage,
  px: number,
  py: number
): [number, number, number, number] {
  const x = Math.max(0, Math.min(img.width - 1, Math.round(px)));
  const y = Math.max(0, Math.min(img.height - 1, Math.round(py)));
  const idx = (y * img.width + x) * 4;
  return [img.rgba[idx], img.rgba[idx + 1], img.rgba[idx + 2], img.rgba[idx + 3]];
}

test('SketchCanvasHost syncLiveExcalidrawTheme pins Excalidraw Fiber theme across initializeScene & updateScene resets, maps dark host backgrounds, and preserves light-paper Spec PDF / SVG exports', () => {
  // 1. Exact W3C invert(93%) + hue-rotate(180deg) dark host ground mapping across all wireframe templates + CSS Color 4 / HSL / Named colors
  assert.equal(computeExcalidrawDarkHostBgColor('#ffffff'), '#121212');
  assert.equal(computeExcalidrawDarkHostBgColor('#fff'), '#121212');
  assert.equal(computeExcalidrawDarkHostBgColor('rgb(255, 255, 255)'), '#121212');
  assert.equal(computeExcalidrawDarkHostBgColor('rgb(251 246 236)'), '#1d1910');
  assert.equal(computeExcalidrawDarkHostBgColor('rgb(251 246 236 / 0.9)'), '#1d1910');
  assert.equal(computeExcalidrawDarkHostBgColor('rgb(100%, 100%, 100%)'), '#121212');
  assert.equal(computeExcalidrawDarkHostBgColor('hsl(210, 100%, 95%)'), '#15202b');
  assert.equal(computeExcalidrawDarkHostBgColor('hsl(210deg 100% 95% / 1)'), '#15202b');
  assert.equal(computeExcalidrawDarkHostBgColor('hsl(0.5turn, 0%, 100%)'), '#121212');
  assert.equal(computeExcalidrawDarkHostBgColor('transparent'), '#121212');
  assert.equal(computeExcalidrawDarkHostBgColor('#ffffff00'), '#121212');
  assert.equal(computeExcalidrawDarkHostBgColor('rgba(0, 0, 0, 0)'), '#121212');
  assert.equal(computeExcalidrawDarkHostBgColor('white'), '#121212');
  assert.equal(computeExcalidrawDarkHostBgColor('whitesmoke'), '#1a1a1a');
  assert.equal(computeExcalidrawDarkHostBgColor('aliceblue'), '#131a20');
  assert.equal(computeExcalidrawDarkHostBgColor('ivory'), '#141407');
  assert.equal(computeExcalidrawDarkHostBgColor('#fcfbf9'), '#161513');
  assert.equal(computeExcalidrawDarkHostBgColor('#fbf6ec'), '#1d1910');
  assert.equal(computeExcalidrawDarkHostBgColor('#f5f5f7'), '#1a1a1c');
  assert.equal(computeExcalidrawDarkHostBgColor('#f6f6f7'), '#19191a');
  assert.equal(computeExcalidrawDarkHostBgColor(''), '#121212');
  assert.equal(computeExcalidrawDarkHostBgColor(null), '#121212');
  assert.equal(computeExcalidrawDarkHostBgColor('var(--custom)'), '#121212');

  // 1b. Model-layer STRIPPED_EXCALIDRAW_APP_STATE_KEYS strips ephemeral `theme` on import, sanitize, and serialize
  assert.equal(STRIPPED_EXCALIDRAW_APP_STATE_KEYS.has('theme'), true);
  const importedDarkExcalidrawDoc = parseSketchWorkspaceDocument(
    JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [],
      appState: { viewBackgroundColor: '#ffffff', theme: 'dark', gridSize: 20 },
      files: {},
    })
  );
  assert.equal('theme' in (importedDarkExcalidrawDoc.scene.appState || {}), false);
  assert.equal(
    'theme' in sanitizeExcalidrawAppState({ viewBackgroundColor: '#ffffff', theme: 'dark' }),
    false
  );
  const serializedScene = JSON.parse(
    serializeExcalidrawSketchScene({
      elements: [],
      appState: { viewBackgroundColor: '#ffffff', theme: 'dark' },
      files: {},
    })
  );
  assert.equal('theme' in (serializedScene.appState || {}), false);

  // 2. Graceful false return on empty / unmounted containers
  assert.equal(syncLiveExcalidrawTheme(null, 'dark'), false);
  assert.equal(
    syncLiveExcalidrawTheme({ querySelector: () => null } as unknown as HTMLElement, 'dark'),
    false
  );

  // 3. React Fiber stateNode theme synchronization + setState guard against Excalidraw updateScene/initializeScene light resets
  const classes = new Set<string>(['excalidraw', 'excalidraw-container']);
  const mockStateNode: {
    state: Record<string, unknown>;
    scene: Record<string, unknown>;
    setState: (
      updater:
        | Record<string, unknown>
        | ((prev: Record<string, unknown>, props: unknown) => Record<string, unknown> | null),
      cb?: () => void
    ) => void;
  } = {
    state: {
      theme: 'light',
      isLoading: true,
      scrollX: 0,
      selectedElementIds: {},
    },
    scene: {},
    setState(updater, cb) {
      const patch = typeof updater === 'function' ? updater(this.state, {}) : updater;
      if (patch && typeof patch === 'object') {
        this.state = { ...this.state, ...patch };
      }
      cb?.();
    },
  };

  const mockContainer: Record<string, unknown> = {
    classList: {
      toggle(cls: string, force?: boolean) {
        const next = force === undefined ? !classes.has(cls) : Boolean(force);
        if (next) classes.add(cls);
        else classes.delete(cls);
        return next;
      },
      contains(cls: string) {
        return classes.has(cls);
      },
    },
    __reactFiber$excalidraw: {
      return: {
        return: {
          stateNode: mockStateNode,
        },
      },
    },
  };

  const mockRoot = {
    querySelector: (sel: string) =>
      sel === '.excalidraw-container' ? mockContainer : null,
  } as unknown as HTMLElement;

  assert.equal(syncLiveExcalidrawTheme(mockRoot, 'dark'), true);
  assert.equal(mockStateNode.state.theme, 'dark');
  assert.equal(classes.has('theme--dark'), true);

  // 3b. Excalidraw built-in MainMenu / CommandPalette (`executeAction(toggleTheme)`) & Alt+Shift+D (`actions.toggleTheme.perform`) bridge to Studio theme
  const userToggledThemes: string[] = [];
  const moduleToggleAction = {
    name: 'toggleTheme',
    perform: (_els: unknown, appState: Record<string, unknown>, val: unknown) => ({
      appState: {
        ...appState,
        theme:
          typeof val === 'string' && val
            ? val
            : appState.theme === 'dark'
              ? 'light'
              : 'dark',
      },
    }),
  };
  const mockActionManager = {
    actions: {
      toggleTheme: moduleToggleAction,
    },
    executeAction(action: { name?: string; perform?: typeof moduleToggleAction.perform }) {
      const res = action.perform?.([], mockStateNode.state, undefined);
      if (res?.appState) {
        mockStateNode.setState(res.appState);
      }
    },
  };
  (mockStateNode as Record<string, unknown>).actionManager = mockActionManager;

  assert.equal(
    syncLiveExcalidrawTheme(mockRoot, 'dark', (next) => userToggledThemes.push(next)),
    true
  );
  // Click Excalidraw MainMenu `[data-testid="toggle-dark-mode"]` -> `executeAction(moduleToggleAction)`
  mockActionManager.executeAction(moduleToggleAction);
  assert.equal(mockStateNode.state.theme, 'light');
  assert.equal(classes.has('theme--dark'), false);
  assert.deepEqual(userToggledThemes, ['light']);

  // Press `Alt+Shift+D` -> `actionManager.actions.toggleTheme.perform` directly via ActionManager.handleKeyDown
  const keyRes = mockActionManager.actions.toggleTheme.perform([], mockStateNode.state, undefined);
  if (keyRes?.appState) {
    mockStateNode.setState(keyRes.appState);
  }
  assert.equal(mockStateNode.state.theme, 'dark');
  assert.equal(classes.has('theme--dark'), true);
  assert.deepEqual(userToggledThemes, ['light', 'dark']);

  // Simulate Excalidraw's async initializeScene() microtask attempting to restore default `theme: 'light'`
  mockStateNode.setState({ isLoading: false, theme: 'light', scrollX: 48 });
  assert.equal(
    mockStateNode.state.theme,
    'dark',
    'Async initializeScene() must not clobber pinned dark theme'
  );
  assert.equal(mockStateNode.state.isLoading, false);
  assert.equal(mockStateNode.state.scrollX, 48);

  // Simulate Excalidraw's api.updateScene({ appState }) functional updater (`let l = t?.appState?.theme || this.props.theme || THEME.LIGHT`)
  mockStateNode.setState((prev) => ({
    ...prev,
    scrollY: 120,
    theme: 'light',
  }));
  assert.equal(
    mockStateNode.state.theme,
    'dark',
    'api.updateScene({ appState }) functional setState must preserve pinned dark theme'
  );
  assert.equal(mockStateNode.state.scrollY, 120);

  // Live toggle Dark -> Light -> Dark
  assert.equal(syncLiveExcalidrawTheme(mockRoot, 'light'), true);
  assert.equal(mockStateNode.state.theme, 'light');
  assert.equal(classes.has('theme--dark'), false);

  assert.equal(syncLiveExcalidrawTheme(mockRoot, 'dark'), true);
  assert.equal(mockStateNode.state.theme, 'dark');
  assert.equal(classes.has('theme--dark'), true);

  // 4. SketchCanvasHost SSR pre-hydration shell emits --od-sketch-dark-host-bg and data-hidesign-sketch-backdrop
  const sampleSketchJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      {
        id: 'wf-card-1',
        type: 'rectangle',
        x: 40,
        y: 36,
        width: 320,
        height: 180,
        strokeColor: '#1c1b1a',
        backgroundColor: '#ffffff',
        fillStyle: 'solid',
        strokeWidth: 2,
        version: 1,
        versionNonce: 11,
        boundElements: [{ id: 'wf-card-1__label', type: 'text' }],
      },
      {
        id: 'wf-card-1__label',
        type: 'text',
        containerId: 'wf-card-1',
        x: 80,
        y: 110,
        width: 240,
        height: 28,
        text: '主控仪表盘线框',
        originalText: '主控仪表盘线框',
        strokeColor: '#1c1b1a',
        fontSize: 20,
        version: 1,
        versionNonce: 12,
      },
    ],
    appState: { viewBackgroundColor: '#fbf6ec' },
    files: {},
  });
  const parsedSketch = JSON.parse(sampleSketchJson);
  const ssrHostHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(
        StudioThemeProvider,
        { initialMode: 'dark', initialResolvedTheme: 'dark' },
        React.createElement(SketchCanvasHost, {
          projectId: 'proj-dark-sketch',
          scene: parsedSketch,
          sceneRevision: 'rev-1',
          deferCanvasMount: true,
        })
      )
    )
  );
  assert.match(ssrHostHtml, /--od-sketch-dark-host-bg:#1d1910/);
  assert.match(ssrHostHtml, /data-hidesign-sketch-host="true"/);
  assert.match(ssrHostHtml, /data-hidesign-sketch-backdrop="true"/);

  // 5. Standalone SVG rasterizer & Spec PDF export stay 100% light-paper invariant (#fcfbf9, zero dark filter leak)
  const standaloneSvg = buildStandaloneSketchSvgMarkup(sampleSketchJson);
  assert.ok(standaloneSvg);
  assert.match(standaloneSvg.svgMarkup, /fill="#fcfbf9"/);
  assert.doesNotMatch(standaloneSvg.svgMarkup, /invert\(93%\)/);
  assert.doesNotMatch(standaloneSvg.svgMarkup, /theme--dark/);

  const nowIso = new Date().toISOString();
  const sampleProject: ProjectRecord = {
    id: 'proj-pdf-check',
    workspaceId: 'ws-demo',
    name: 'Spec PDF Light Invariance',
    slug: 'spec-pdf-light',
    shareSlug: 'share-spec-pdf-light',
    activeStage: 'sketch',
    activeScreenFilePath: 'index.html',
    productGraph: {
      brief: '验证深色模式工作台不会污染规格 PDF 导出的白底线框图。',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'minimal',
      screens: [],
    },
    sketchSceneJson: sampleSketchJson,
    files: {},
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: nowIso,
  };
  const specDoc = buildMergedProductSpecDocument(sampleProject, {
    tokensCss: ':root { --bg: #ffffff; --fg: #181715; }',
    locale: 'zh',
  });
  assert.match(specDoc.html, /fill="#fcfbf9"/);
  assert.doesNotMatch(specDoc.html, /data-studio-theme="dark"/);
});

test('Headless Chromium compositor screenshot & pixel/contrast audit verifies dark ProjectThumbnailCover sketch cards, VersionVisualStage spatial diff & curtain boards, BrandAssetsModal transparent black/white Logos, SketchCanvasHost pre-paint backdrop, and inverted-pill swatch borders', async () => {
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

  const baseSketchScene = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      {
        id: 'unchanged-box',
        type: 'rectangle',
        x: 20,
        y: 20,
        width: 150,
        height: 110,
        strokeColor: '#1c1b1a',
        backgroundColor: '#ffffff',
        fillStyle: 'solid',
        strokeWidth: 4,
        version: 1,
        versionNonce: 101,
        boundElements: [{ id: 'unchanged-box__lbl', type: 'text' }],
      },
      {
        id: 'unchanged-box__lbl',
        type: 'text',
        containerId: 'unchanged-box',
        x: 40,
        y: 62,
        width: 110,
        height: 24,
        text: '导航侧栏',
        originalText: '导航侧栏',
        strokeColor: '#1c1b1a',
        fontSize: 18,
        version: 1,
        versionNonce: 102,
      },
      {
        id: 'removed-box',
        type: 'rectangle',
        x: 200,
        y: 20,
        width: 150,
        height: 110,
        strokeColor: '#1c1b1a',
        backgroundColor: '#ffffff',
        fillStyle: 'solid',
        strokeWidth: 4,
        version: 1,
        versionNonce: 103,
        boundElements: [{ id: 'removed-box__lbl', type: 'text' }],
      },
      {
        id: 'removed-box__lbl',
        type: 'text',
        containerId: 'removed-box',
        x: 220,
        y: 62,
        width: 110,
        height: 24,
        text: '旧版横幅',
        originalText: '旧版横幅',
        strokeColor: '#1c1b1a',
        fontSize: 18,
        version: 1,
        versionNonce: 104,
      },
      {
        id: 'mod-box',
        type: 'rectangle',
        x: 20,
        y: 160,
        width: 150,
        height: 100,
        strokeColor: '#1c1b1a',
        backgroundColor: '#ffffff',
        fillStyle: 'solid',
        strokeWidth: 4,
        version: 1,
        versionNonce: 105,
        boundElements: [{ id: 'mod-box__lbl', type: 'text' }],
      },
      {
        id: 'mod-box__lbl',
        type: 'text',
        containerId: 'mod-box',
        x: 40,
        y: 198,
        width: 110,
        height: 24,
        text: '旧筛选区',
        originalText: '旧筛选区',
        strokeColor: '#1c1b1a',
        fontSize: 18,
        version: 1,
        versionNonce: 106,
      },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });

  const nextSketchScene = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      {
        id: 'unchanged-box',
        type: 'rectangle',
        x: 20,
        y: 20,
        width: 150,
        height: 110,
        strokeColor: '#1c1b1a',
        backgroundColor: '#ffffff',
        fillStyle: 'solid',
        strokeWidth: 4,
        version: 1,
        versionNonce: 101,
        boundElements: [{ id: 'unchanged-box__lbl', type: 'text' }],
      },
      {
        id: 'unchanged-box__lbl',
        type: 'text',
        containerId: 'unchanged-box',
        x: 40,
        y: 62,
        width: 110,
        height: 24,
        text: '导航侧栏',
        originalText: '导航侧栏',
        strokeColor: '#1c1b1a',
        fontSize: 18,
        version: 1,
        versionNonce: 102,
      },
      {
        id: 'mod-box',
        type: 'rectangle',
        x: 20,
        y: 160,
        width: 164,
        height: 100,
        strokeColor: '#1c1b1a',
        backgroundColor: '#ffffff',
        fillStyle: 'solid',
        strokeWidth: 4,
        version: 2,
        versionNonce: 205,
        boundElements: [{ id: 'mod-box__lbl', type: 'text' }],
      },
      {
        id: 'mod-box__lbl',
        type: 'text',
        containerId: 'mod-box',
        x: 40,
        y: 198,
        width: 120,
        height: 24,
        text: '新版智能筛选',
        originalText: '新版智能筛选',
        strokeColor: '#1c1b1a',
        fontSize: 18,
        version: 2,
        versionNonce: 206,
      },
      {
        id: 'added-box',
        type: 'rectangle',
        x: 200,
        y: 160,
        width: 150,
        height: 100,
        strokeColor: '#1c1b1a',
        backgroundColor: '#ffffff',
        fillStyle: 'solid',
        strokeWidth: 4,
        version: 1,
        versionNonce: 207,
        boundElements: [{ id: 'added-box__lbl', type: 'text' }],
      },
      {
        id: 'added-box__lbl',
        type: 'text',
        containerId: 'added-box',
        x: 220,
        y: 198,
        width: 110,
        height: 24,
        text: '新增转化卡片',
        originalText: '新增转化卡片',
        strokeColor: '#1c1b1a',
        fontSize: 18,
        version: 1,
        versionNonce: 208,
      },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });

  // Solid centered glyph blocks inside transparent SVGs so pixel sampling at center of each logo is deterministic
  const makeTransparentLogoSvgDataUrl = (fillHex: string) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="64" viewBox="0 0 120 64"><rect x="34" y="14" width="52" height="36" rx="6" fill="${fillHex}"/></svg>`;
    return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
  };

  const brandAssets: WorkspaceBrandAssetRecord[] = [
    {
      id: 'asset-black-logo',
      workspaceId: 'ws-demo',
      slug: 'black-logo',
      name: 'Pure Black Logo',
      kind: 'logo',
      mimeType: 'image/svg+xml',
      byteSize: 210,
      dataUrl: makeTransparentLogoSvgDataUrl('#000000'),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'asset-ink-logo',
      workspaceId: 'ws-demo',
      slug: 'ink-logo',
      name: 'Studio Ink Logo',
      kind: 'logo',
      mimeType: 'image/svg+xml',
      byteSize: 210,
      dataUrl: makeTransparentLogoSvgDataUrl('#181715'),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'asset-white-logo',
      workspaceId: 'ws-demo',
      slug: 'white-logo',
      name: 'Pure White Logo',
      kind: 'logo',
      mimeType: 'image/svg+xml',
      byteSize: 210,
      dataUrl: makeTransparentLogoSvgDataUrl('#ffffff'),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'asset-font',
      workspaceId: 'ws-demo',
      slug: 'brand-sans',
      name: 'Brand Sans',
      kind: 'font',
      mimeType: 'font/woff2',
      fontFamily: 'Brand Sans',
      fontWeight: '400',
      byteSize: 1024,
      dataUrl: 'data:font/woff2;base64,d09GMgABAAAAAA==',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ];

  // 1x1 pure white PNG simulating an Excalidraw light static canvas cached in sessionStorage
  const whiteCachedCanvasPng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==';

  const noop = () => {};
  const asyncNoop = async () => {};

  const thumbMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(ProjectThumbnailCover, {
        activeStage: 'sketch',
        html: '',
        title: 'Sketch Card',
        sketchSceneJson: nextSketchScene,
      })
    )
  );

  const overlayDiffMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(VersionVisualStage, {
        kind: 'sketch',
        viewMode: 'overlay',
        viewport: 'desktop',
        syncScroll: true,
        beforeLabel: 'v1 初稿',
        beforeContent: baseSketchScene,
        afterLabel: 'v2 迭代',
        afterContent: nextSketchScene,
        inspectedContent: nextSketchScene,
        inspectedLabel: 'v2 迭代',
      })
    )
  );

  const curtainDiffMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(VersionVisualStage, {
        kind: 'sketch',
        viewMode: 'slider',
        viewport: 'desktop',
        syncScroll: true,
        beforeLabel: 'v1 初稿',
        beforeContent: baseSketchScene,
        afterLabel: 'v2 迭代',
        afterContent: nextSketchScene,
        inspectedContent: nextSketchScene,
        inspectedLabel: 'v2 迭代',
      })
    )
  );

  const brandModalMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(BrandAssetsModal, {
        open: true,
        assets: brandAssets,
        canWrite: true,
        onUploadAsset: asyncNoop,
        onDeleteAsset: asyncNoop,
        onClose: noop,
      })
    )
  );

  const docHtml = `<!doctype html>
<html lang="zh-CN" data-studio-theme="dark" data-studio-theme-mode="dark" style="color-scheme:dark">
<head>
<meta charset="utf-8" />
<style>
  *, *::before, *::after { box-sizing: border-box; border: 0 solid transparent; margin: 0; padding: 0; }
  .relative { position: relative; }
  .absolute { position: absolute; }
  .inset-0 { inset: 0; }
  .flex { display: flex; }
  .inline-flex { display: inline-flex; }
  .grid { display: grid; }
  .hidden { display: none; }
  .flex-col { flex-direction: column; }
  .flex-1 { flex: 1 1 0%; }
  .shrink-0 { flex-shrink: 0; }
  .items-center { align-items: center; }
  .justify-center { justify-content: center; }
  .justify-between { justify-content: space-between; }
  .justify-end { justify-content: flex-end; }
  .place-items-center { place-items: center; }
  .overflow-hidden { overflow: hidden; }
  .h-full { height: 100%; }
  .w-full { width: 100%; }
  .h-28 { height: 112px; }
  .max-h-20 { max-height: 80px; }
  .max-w-full { max-width: 100%; }
  .object-contain { object-fit: contain; }
  .min-h-0 { min-height: 0; }
  .p-3 { padding: 12px; }
  .p-4 { padding: 16px; }
  .px-2\\.5 { padding-inline: 10px; }
  .px-3 { padding-inline: 12px; }
  .pt-2\\.5 { padding-top: 10px; }
  .pb-1 { padding-bottom: 4px; }
  .pb-1\\.5 { padding-bottom: 6px; }
  .py-0\\.5 { padding-block: 2px; }
  .py-1\\.5 { padding-block: 6px; }
  .gap-1\\.5 { gap: 6px; }
  .gap-3\\.5 { gap: 14px; }
  .grid-cols-1 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .border { border-width: 1px; }
  .border-b { border-bottom-width: 1px; }
  .border-t { border-top-width: 1px; }
  .rounded-full { border-radius: 9999px; }
  .rounded-\\[5px\\] { border-radius: 5px; }
  .rounded-\\[7px\\] { border-radius: 7px; }
  .rounded-\\[8px\\] { border-radius: 8px; }
  .aspect-\\[16\\/10\\] { aspect-ratio: 16 / 10; }
  .h-2\\.5 { height: 10px; }
  .w-2\\.5 { width: 10px; }
  .h-3\\.5 { height: 14px; }
  .w-3\\.5 { width: 14px; }
  .h-8 { height: 32px; }
  .w-8 { width: 32px; }
  .w-\\[2px\\] { width: 2px; }
  .top-1\\/2 { top: 50%; }
  .left-0 { left: 0; }
  .-translate-x-1\\/2 { transform: translateX(-50%); }
  .-translate-y-1\\/2 { transform: translateY(-50%); }
  .bg-white { background-color: #ffffff; }
  .bg-white\\/90 { background-color: rgba(255, 255, 255, 0.9); }
  .bg-\\[\\#fcfbf9\\] { background-color: #fcfbf9; }
  .bg-\\[\\#faf9f6\\] { background-color: #faf9f6; }
  .bg-\\[\\#f4f3ef\\] { background-color: #f4f3ef; }
  .bg-\\[\\#141413\\] { background-color: #141413; }
  .bg-\\[\\#181715\\] { background-color: #181715; }
  .bg-amber-300 { background-color: #fcd34d; }
  .bg-amber-400 { background-color: #fbbf24; }
  .text-white { color: #ffffff; }
  .text-\\[\\#181715\\] { color: #181715; }
  .text-\\[\\#666560\\] { color: #666560; }
  .border-\\[\\#ededed\\] { border-color: #ededed; }
  .border-\\[\\#141413\\] { border-color: #141413; }
  .border-\\[\\#181715\\] { border-color: #181715; }
  .border-black\\/\\[0\\.06\\] { border-color: rgba(0, 0, 0, 0.06); }
  .border-black\\/\\[0\\.08\\] { border-color: rgba(0, 0, 0, 0.08); }
  .border-black\\/\\[0\\.09\\] { border-color: rgba(0, 0, 0, 0.09); }
  .border-black\\/\\[0\\.1\\] { border-color: rgba(0, 0, 0, 0.1); }
  .border-black\\/10 { border-color: rgba(0, 0, 0, 0.1); }
  .border-black\\/15 { border-color: rgba(0, 0, 0, 0.15); }
  .border-black\\/\\[0\\.18\\] { border-color: rgba(0, 0, 0, 0.18); }
  .ring-black\\/15 { --tw-ring-color: rgba(0, 0, 0, 0.15); }
  ${darkRulesOnly}
  /* Lay out BrandAssetsModal inline inside the audit grid so all surfaces are simultaneously visible in one viewport */
  .od-safe-modal-overlay { position: static !important; padding: 0 !important; background: transparent !important; display: block !important; }
  [data-hidesign-brand-assets-modal="true"] { max-height: none !important; max-width: none !important; }
</style>
</head>
<body style="background:var(--bg);color:var(--text);padding:16px;display:grid;grid-template-columns:360px 440px 440px;gap:16px;align-items:start;">
  <!-- Column 1: Sketch Thumbnail Card + SketchCanvasHost Pre-Paint Backdrop + Inverted DS Pills -->
  <div style="display:flex;flex-direction:column;gap:12px;">
    <div id="thumb-card-wrap" class="bg-white border border-black/[0.08] rounded-[8px] overflow-hidden" style="width:340px;">
      ${thumbMarkup}
    </div>
    <div id="prepaint-host" data-hidesign-sketch-host="true" style="position:relative;width:340px;height:54px;background-color:#ffffff;">
      <div id="prepaint-backdrop" data-hidesign-sketch-backdrop="true" style="position:absolute;inset:0;width:170px;background-image:url('${whiteCachedCanvasPng}');background-size:100% 100%;"></div>
    </div>
    <div id="prepaint-hsl-host" data-hidesign-sketch-host="true" style="--od-sketch-dark-host-bg:${computeExcalidrawDarkHostBgColor('hsl(210, 100%, 95%)')};position:relative;width:340px;height:36px;background-color:hsl(210, 100%, 95%);">
      <div id="prepaint-hsl-backdrop" data-hidesign-sketch-backdrop="true" style="position:absolute;inset:0;width:170px;background-color:hsl(210, 100%, 95%);"></div>
    </div>
    <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
      <div id="inv-pill-14" class="bg-[#141413] border border-[#141413] text-white rounded-[7px] px-2.5 py-1.5 inline-flex items-center gap-1.5">
        <span id="inv-swatch-15" class="h-2.5 w-2.5 rounded-full border border-black/15" style="background:#ffffff;display:inline-block;"></span>
        <span id="inv-amber-300" class="bg-amber-300 rounded-full" style="width:6px;height:6px;display:inline-block;"></span>
        <span>Vercel Light</span>
      </div>
      <div id="inv-pill-18" class="bg-[#181715] border border-[#181715] text-white rounded-[7px] px-2.5 py-1.5 inline-flex items-center gap-1.5">
        <span id="inv-swatch-10" class="h-2.5 w-2.5 rounded-full border border-black/10 ring-black/15" style="background:#f4f3ef;display:inline-block;"></span>
        <span id="inv-amber-400" class="bg-amber-400 rounded-full" style="width:6px;height:6px;display:inline-block;"></span>
        <span>Minimal</span>
      </div>
      <div id="inv-pill-brand" class="od-brand-pill-active border rounded-[7px] px-2.5 py-1.5 inline-flex items-center gap-1.5">
        <span id="inv-swatch-brand" class="h-2.5 w-2.5 rounded-full border border-black/15" style="background:#ffffff;display:inline-block;"></span>
        <span>Brand</span>
      </div>
      <div id="normal-dark-card" class="bg-white p-3">
        <span id="normal-card-swatch" class="h-2.5 w-2.5 rounded-full border border-black/15" style="background:#141413;display:inline-block;"></span>
      </div>
    </div>
  </div>

  <!-- Column 2: VersionVisualStage Spatial Diff Overlay + Curtain Slider -->
  <div style="display:flex;flex-direction:column;gap:12px;">
    <div id="overlay-stage-wrap" style="width:420px;height:300px;" class="border border-black/[0.08] rounded-[8px] overflow-hidden">
      ${overlayDiffMarkup}
    </div>
    <div id="curtain-stage-wrap" style="width:420px;height:240px;" class="border border-black/[0.08] rounded-[8px] overflow-hidden">
      ${curtainDiffMarkup}
    </div>
  </div>

  <!-- Column 3: BrandAssetsModal (Black Logo, #181715 Ink Logo, White Logo, Font) -->
  <div id="brand-modal-wrap" style="width:440px;">
    ${brandModalMarkup}
  </div>
</body>
</html>`;

  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hidesign-darkmode-pixels-'));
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
    await sendCdp('Emulation.setDeviceMetricsOverride', {
      width: 1320,
      height: 760,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sendCdp('Page.navigate', {
      url: `data:text/html;charset=utf-8,${encodeURIComponent(docHtml)}`,
    });

    // Wait for all 3 inline base64 SVG <img> logos to finish decoding
    const waitDeadline = Date.now() + 8_000;
    while (Date.now() < waitDeadline) {
      const readyRes = (await sendCdp('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const imgs = [...document.querySelectorAll('img')];
          return imgs.length === 3 && imgs.every((im) => im.complete && im.naturalWidth > 0);
        })()`,
      })) as { result?: { value?: boolean } };
      if (readyRes.result?.value) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    await new Promise((r) => setTimeout(r, 100));

    // Measure exact layout coordinates & computed styles in Dark Mode
    const layoutRes = (await sendCdp('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const rectOf = (el) => {
          const r = el.getBoundingClientRect();
          return { x: r.left, y: r.top, w: r.width, h: r.height };
        };
        const cs = (id) => getComputedStyle(document.getElementById(id));
        const thumbBoard = document.querySelector('#thumb-card-wrap [data-sketch-paper-board="true"]');
        const thumbSvg = thumbBoard.querySelector('svg[data-sketch-wireframe-svg="true"]');
        const thumbBadge = thumbBoard.querySelector('[data-hidesign-sketch-badge-bar="true"] span');
        const overlayBoard = document.querySelector('#overlay-stage-wrap [data-sketch-paper-board="true"]');
        const overlayPolysAndRects = [...overlayBoard.querySelectorAll('svg rect')].map((el) => ({
          stroke: el.getAttribute('stroke'),
          rect: rectOf(el),
        }));
        const curtainLine = document.querySelector('#curtain-stage-wrap [data-sketch-curtain-line="true"]');
        const curtainGripSvg = document.querySelector('#curtain-stage-wrap svg.lucide');
        const slotInfo = (assetId) => {
          const card = document.querySelector('[data-brand-asset-id="' + assetId + '"]');
          const slot = card.querySelector('[data-brand-asset-preview]');
          const img = slot.querySelector('img');
          return {
            slot: rectOf(slot),
            img: img ? rectOf(img) : null,
          };
        };
        return {
          invPill14Bg: cs('inv-pill-14').backgroundColor,
          invSwatch15Border: cs('inv-swatch-15').borderTopColor,
          invSwatch10Border: cs('inv-swatch-10').borderTopColor,
          invSwatch10Ring: cs('inv-swatch-10').getPropertyValue('--tw-ring-color').trim(),
          invSwatchBrandBorder: cs('inv-swatch-brand').borderTopColor,
          invAmber300Bg: cs('inv-amber-300').backgroundColor,
          invAmber400Bg: cs('inv-amber-400').backgroundColor,
          normalCardSwatchBorder: cs('normal-card-swatch').borderTopColor,
          thumbBadgeBg: getComputedStyle(thumbBadge).backgroundColor,
          thumbBadgeFg: getComputedStyle(thumbBadge).color,
          curtainLineBg: getComputedStyle(curtainLine).backgroundColor,
          curtainLineShadow: getComputedStyle(curtainLine).boxShadow,
          curtainGripFilter: getComputedStyle(curtainGripSvg).filter,
          thumbBoardRect: rectOf(thumbBoard),
          thumbSvgRects: [...thumbSvg.querySelectorAll('rect')]
            .filter((r) => r.getAttribute('stroke') && r.getAttribute('stroke') !== 'none')
            .map((r) => rectOf(r)),
          prepaintHostRect: rectOf(document.getElementById('prepaint-host')),
          prepaintBackdropRect: rectOf(document.getElementById('prepaint-backdrop')),
          prepaintHslHostRect: rectOf(document.getElementById('prepaint-hsl-host')),
          prepaintHslBackdropRect: rectOf(document.getElementById('prepaint-hsl-backdrop')),
          overlayBoardRect: rectOf(overlayBoard),
          overlayRects: overlayPolysAndRects,
          blackLogo: slotInfo('asset-black-logo'),
          inkLogo: slotInfo('asset-ink-logo'),
          whiteLogo: slotInfo('asset-white-logo'),
          fontAsset: slotInfo('asset-font'),
        };
      })()`,
    })) as { result?: { value?: Record<string, any> } };

    const L = layoutRes.result?.value;
    assert.ok(L, 'Expected Dark Mode layout & computed metrics');

    // Capture real Dark Mode compositor PNG screenshot
    const darkShot = (await sendCdp('Page.captureScreenshot', { format: 'png' })) as {
      data?: string;
    };
    assert.ok(darkShot.data, 'Expected Dark Mode PNG screenshot data');
    const darkBuf = Buffer.from(darkShot.data, 'base64');
    if (process.env.HD_DARK_AUDIT_SCREENSHOT_DIR) {
      await fsp.mkdir(process.env.HD_DARK_AUDIT_SCREENSHOT_DIR, { recursive: true });
      await fsp.writeFile(
        path.join(process.env.HD_DARK_AUDIT_SCREENSHOT_DIR, 'components-dark.png'),
        darkBuf
      );
    }
    const darkImg = decodePngBuffer(darkBuf);

    // A. Inverted warm-ivory (#edeae3) DS pill swatch borders MUST be dark ink, while normal dark card swatches stay light
    const pillIvoryRgb = parseRgbString(L.invPill14Bg).slice(0, 3) as [number, number, number];
    assert.equal(L.invPill14Bg, 'rgb(237, 234, 227)');
    for (const [label, borderCss] of [
      ['.bg-[#141413] > .border-black/15', L.invSwatch15Border],
      ['.bg-[#181715] > .border-black/10', L.invSwatch10Border],
      ['.od-brand-pill-active > .border-black/15', L.invSwatchBrandBorder],
    ] as const) {
      const rgba = parseRgbString(borderCss);
      assert.ok(
        rgba[0] <= 30 && rgba[1] <= 30 && rgba[2] <= 30 && rgba[3] >= 0.2,
        `Expected ${label} on #edeae3 pill to resolve to dark ink border, got ${borderCss}`
      );
      const compositedBorder = compositeOver(rgba, pillIvoryRgb);
      assert.ok(
        contrastRatio([255, 255, 255], compositedBorder) >= 1.55,
        `Expected white #ffffff swatch dot border (${label}) to have crisp visual boundary, got ratio ${contrastRatio([255, 255, 255], compositedBorder)}`
      );
    }
    assert.match(L.invSwatch10Ring, /rgba\(20,\s*20,\s*18,\s*0\.20?\)/);
    for (const [dotLabel, dotBg] of [
      ['.bg-[#141413] > .bg-amber-300', L.invAmber300Bg],
      ['.bg-[#181715] > .bg-amber-400', L.invAmber400Bg],
    ] as const) {
      const dotRgb = parseRgbString(dotBg).slice(0, 3) as [number, number, number];
      assert.ok(
        contrastRatio(pillIvoryRgb, dotRgb) >= 5.5,
        `Expected ${dotLabel} inside #edeae3 inverted pill to achieve >= 5.5:1 WCAG AA contrast, got ${dotBg} (${contrastRatio(pillIvoryRgb, dotRgb)}:1)`
      );
    }
    const normalSwatchRgba = parseRgbString(L.normalCardSwatchBorder);
    assert.ok(
      normalSwatchRgba[0] >= 240 && normalSwatchRgba[3] >= 0.2,
      `Normal dark-card swatch border must remain subtle white, got ${L.normalCardSwatchBorder}`
    );

    // B. SketchCanvasHost pre-paint zero-white-flash: BOTH cold host ground (right half) and filtered white/HSL cached bitmap (left half) match 1:1
    const coldHostPx = readPngPixel(
      darkImg,
      L.prepaintHostRect.x + L.prepaintHostRect.w * 0.78,
      L.prepaintHostRect.y + L.prepaintHostRect.h * 0.5
    );
    const cachedBackdropPx = readPngPixel(
      darkImg,
      L.prepaintBackdropRect.x + L.prepaintBackdropRect.w * 0.5,
      L.prepaintBackdropRect.y + L.prepaintBackdropRect.h * 0.5
    );
    assert.ok(
      coldHostPx[0] <= 24 && coldHostPx[1] <= 24 && coldHostPx[2] <= 24,
      `Expected cold pre-paint sketch host pixel to be dark #121212, got rgba(${coldHostPx.join(',')})`
    );
    assert.ok(
      cachedBackdropPx[0] <= 24 && cachedBackdropPx[1] <= 24 && cachedBackdropPx[2] <= 24,
      `Expected white sessionStorage cached preview backdrop pixel to filter to dark #121212, got rgba(${cachedBackdropPx.join(',')})`
    );
    const hslHostPx = readPngPixel(
      darkImg,
      L.prepaintHslHostRect.x + L.prepaintHslHostRect.w * 0.78,
      L.prepaintHslHostRect.y + L.prepaintHslHostRect.h * 0.5
    );
    const hslBackdropPx = readPngPixel(
      darkImg,
      L.prepaintHslBackdropRect.x + L.prepaintHslBackdropRect.w * 0.5,
      L.prepaintHslBackdropRect.y + L.prepaintHslBackdropRect.h * 0.5
    );
    assert.ok(
      Math.abs(hslHostPx[0] - hslBackdropPx[0]) <= 2 &&
        Math.abs(hslHostPx[1] - hslBackdropPx[1]) <= 2 &&
        Math.abs(hslHostPx[2] - hslBackdropPx[2]) <= 2,
      `Expected hsl(210, 100%, 95%) computeExcalidrawDarkHostBgColor pre-paint ground rgba(${hslHostPx.join(',')}) to match CSS-filtered backdrop rgba(${hslBackdropPx.join(',')}) within <= 2 RGB`
    );

    // C. ProjectThumbnailCover sketch card: dark obsidian board + high-contrast light wireframe strokes + dark frosted footer badge
    const thumbCornerPx = readPngPixel(
      darkImg,
      L.thumbBoardRect.x + 5,
      L.thumbBoardRect.y + 5
    );
    assert.ok(
      thumbCornerPx[0] <= 30 && thumbCornerPx[1] <= 30 && thumbCornerPx[2] <= 30,
      `Expected dark sketch thumbnail board corner pixel <= 30 RGB, got rgba(${thumbCornerPx.join(',')})`
    );
    // Scan along the top edge of the first wireframe rectangle in the thumbnail to verify bright post-filter stroke pixels
    const firstThumbBox = L.thumbSvgRects[0];
    assert.ok(firstThumbBox, 'Expected rendered wireframe rect inside ProjectThumbnailCover');
    let maxThumbStrokeContrast = 0;
    const scanX = Math.round(firstThumbBox.x + firstThumbBox.w * 0.5);
    for (let dy = -3; dy <= 3; dy += 1) {
      const px = readPngPixel(darkImg, scanX, Math.round(firstThumbBox.y) + dy);
      const ratio = contrastRatio(
        [px[0], px[1], px[2]],
        [thumbCornerPx[0], thumbCornerPx[1], thumbCornerPx[2]]
      );
      if (ratio > maxThumbStrokeContrast) maxThumbStrokeContrast = ratio;
    }
    assert.ok(
      maxThumbStrokeContrast >= 6.5,
      `Expected dark sketch thumbnail wireframe stroke compositor contrast >= 6.5:1, got ${maxThumbStrokeContrast}`
    );
    const thumbBadgeBgRgba = parseRgbString(L.thumbBadgeBg);
    assert.ok(
      thumbBadgeBgRgba[0] <= 45 && thumbBadgeBgRgba[1] <= 45,
      `Expected sketch thumbnail footer badge to use dark chrome, got ${L.thumbBadgeBg}`
    );

    // D. VersionVisualStage Spatial Diff Overlay & Curtain Slider in Dark Mode
    const overlayCornerPx = readPngPixel(
      darkImg,
      L.overlayBoardRect.x + 6,
      L.overlayBoardRect.y + 6
    );
    assert.ok(
      overlayCornerPx[0] <= 30 && overlayCornerPx[1] <= 30 && overlayCornerPx[2] <= 30,
      `Expected dark spatial diff board background <= 30 RGB, got rgba(${overlayCornerPx.join(',')})`
    );

    const findBestEdgePixel = (
      strokeAttr: string,
      scoreFn: (rgb: [number, number, number]) => number
    ) => {
      const target = (L.overlayRects as Array<{ stroke: string | null; rect: { x: number; y: number; w: number; h: number } }>).find(
        (r) => r.stroke === strokeAttr && r.rect.w > 20
      );
      assert.ok(target, `Expected spatial diff rect with stroke=${strokeAttr}`);
      let bestRgb: [number, number, number] = [0, 0, 0];
      let bestScore = -Infinity;
      const midX = Math.round(target.rect.x + target.rect.w * 0.35);
      for (let dy = -4; dy <= 4; dy += 1) {
        const p = readPngPixel(darkImg, midX, Math.round(target.rect.y) + dy);
        const rgb: [number, number, number] = [p[0], p[1], p[2]];
        const s = scoreFn(rgb);
        if (s > bestScore) {
          bestScore = s;
          bestRgb = rgb;
        }
      }
      return bestRgb;
    };

    const removedStrokeRgb = findBestEdgePixel('#dc2626', ([r, g]) => r - g * 0.3);
    const modifiedStrokeRgb = findBestEdgePixel('#b45309', ([r, g, b]) => r + g * 0.5 - b);
    const addedStrokeRgb = findBestEdgePixel('#15803d', ([r, g]) => g - r * 0.3);
    const boardBaseRgb: [number, number, number] = [
      overlayCornerPx[0],
      overlayCornerPx[1],
      overlayCornerPx[2],
    ];

    assert.ok(
      removedStrokeRgb[0] > removedStrokeRgb[1] + 45 &&
        contrastRatio(removedStrokeRgb, boardBaseRgb) >= 5.0,
      `Expected Removed (#dc2626) diff stroke to render high-contrast coral-red on dark board, got rgb(${removedStrokeRgb.join(',')}) CR=${contrastRatio(removedStrokeRgb, boardBaseRgb)}`
    );
    assert.ok(
      modifiedStrokeRgb[0] > modifiedStrokeRgb[2] + 55 &&
        contrastRatio(modifiedStrokeRgb, boardBaseRgb) >= 4.5,
      `Expected Modified (#b45309) diff stroke to render high-contrast warm amber on dark board, got rgb(${modifiedStrokeRgb.join(',')}) CR=${contrastRatio(modifiedStrokeRgb, boardBaseRgb)}`
    );
    assert.ok(
      addedStrokeRgb[1] > addedStrokeRgb[0] + 35 &&
        contrastRatio(addedStrokeRgb, boardBaseRgb) >= 4.5,
      `Expected Added (#15803d) diff stroke to render high-contrast emerald on dark board, got rgb(${addedStrokeRgb.join(',')}) CR=${contrastRatio(addedStrokeRgb, boardBaseRgb)}`
    );

    assert.equal(L.curtainLineBg, 'rgb(237, 234, 227)');
    assert.equal(
      L.curtainGripFilter,
      'none',
      'Curtain handle Lucide GripVertical SVG icon must NOT be inverted by wireframe filter'
    );

    // E. BrandAssetsModal Dark Mode Checkerboard vs Transparent #000000, #181715 & #ffffff Logos + Solid Font Slot
    const sampleCheckerCells = (slot: { x: number; y: number; w: number; h: number }, img: DecodedPngImage) => {
      const seen = new Map<string, [number, number, number]>();
      // Sample left margin of the 16x16 repeating-conic-gradient (8px cell size) outside the centered logo
      for (let ox = 4; ox <= 22; ox += 8) {
        for (let oy = 4; oy <= 22; oy += 8) {
          const p = readPngPixel(img, slot.x + ox, slot.y + oy);
          const key = `${Math.round(p[0] / 4)}:${Math.round(p[1] / 4)}:${Math.round(p[2] / 4)}`;
          if (!seen.has(key)) seen.set(key, [p[0], p[1], p[2]]);
        }
      }
      return [...seen.values()];
    };

    const darkCheckerCells = sampleCheckerCells(L.blackLogo.slot, darkImg);
    assert.ok(
      darkCheckerCells.length >= 2,
      `Expected 2 distinct checkerboard tones in Dark Mode logo slot, got ${JSON.stringify(darkCheckerCells)}`
    );
    const brighterDarkCell = darkCheckerCells.reduce((best, cur) =>
      relativeLuminance(cur) > relativeLuminance(best) ? cur : best
    );

    const blackLogoCenterPx = readPngPixel(
      darkImg,
      L.blackLogo.img.x + L.blackLogo.img.w * 0.5,
      L.blackLogo.img.y + L.blackLogo.img.h * 0.5
    );
    const inkLogoCenterPx = readPngPixel(
      darkImg,
      L.inkLogo.img.x + L.inkLogo.img.w * 0.5,
      L.inkLogo.img.y + L.inkLogo.img.h * 0.5
    );
    const whiteLogoCenterPx = readPngPixel(
      darkImg,
      L.whiteLogo.img.x + L.whiteLogo.img.w * 0.5,
      L.whiteLogo.img.y + L.whiteLogo.img.h * 0.5
    );

    assert.ok(
      brighterDarkCell[0] - blackLogoCenterPx[0] >= 65 &&
        contrastRatio(brighterDarkCell, [
          blackLogoCenterPx[0],
          blackLogoCenterPx[1],
          blackLogoCenterPx[2],
        ]) >= 2.1,
      `Expected #000000 transparent Logo to stand out clearly against dark checkerboard (${JSON.stringify(brighterDarkCell)} vs ${JSON.stringify(blackLogoCenterPx)})`
    );
    assert.ok(
      brighterDarkCell[0] - inkLogoCenterPx[0] >= 42 &&
        contrastRatio(brighterDarkCell, [
          inkLogoCenterPx[0],
          inkLogoCenterPx[1],
          inkLogoCenterPx[2],
        ]) >= 1.85,
      `Expected #181715 transparent Logo to stand out clearly against dark checkerboard (${JSON.stringify(brighterDarkCell)} vs ${JSON.stringify(inkLogoCenterPx)})`
    );
    assert.ok(
      contrastRatio(
        [whiteLogoCenterPx[0], whiteLogoCenterPx[1], whiteLogoCenterPx[2]],
        brighterDarkCell
      ) >= 8.5,
      'Expected #ffffff transparent Logo to retain >= 8.5:1 contrast in Dark Mode'
    );

    // Font slot must remain a uniform solid dark surface (#171715) with ZERO checkerboard cells
    const fontSlotSamples = sampleCheckerCells(L.fontAsset.slot, darkImg);
    assert.equal(
      fontSlotSamples.length,
      1,
      `Font preview slot must remain uniform solid surface without checkerboard, got ${JSON.stringify(fontSlotSamples)}`
    );

    // F. Flip live to Light Mode (`data-studio-theme="light"`) and verify Light Mode checkerboard + light vellum sketch board invariance
    await sendCdp('Runtime.evaluate', {
      expression: `(() => {
        document.documentElement.setAttribute('data-studio-theme', 'light');
        document.documentElement.style.colorScheme = 'light';
      })()`,
    });
    await new Promise((r) => setTimeout(r, 100));

    const lightShot = (await sendCdp('Page.captureScreenshot', { format: 'png' })) as {
      data?: string;
    };
    assert.ok(lightShot.data, 'Expected Light Mode PNG screenshot data');
    const lightBuf = Buffer.from(lightShot.data, 'base64');
    if (process.env.HD_DARK_AUDIT_SCREENSHOT_DIR) {
      await fsp.writeFile(
        path.join(process.env.HD_DARK_AUDIT_SCREENSHOT_DIR, 'components-light.png'),
        lightBuf
      );
    }
    const lightImg = decodePngBuffer(lightBuf);

    const lightThumbCornerPx = readPngPixel(
      lightImg,
      L.thumbBoardRect.x + 5,
      L.thumbBoardRect.y + 5
    );
    assert.ok(
      lightThumbCornerPx[0] >= 245 &&
        lightThumbCornerPx[1] >= 245 &&
        lightThumbCornerPx[2] >= 242,
      `Expected Light Mode sketch thumbnail board to stay warm light paper #fcfbf9, got rgba(${lightThumbCornerPx.join(',')})`
    );

    const lightCheckerCells = sampleCheckerCells(L.whiteLogo.slot, lightImg);
    assert.ok(
      lightCheckerCells.length >= 2,
      `Expected 2 distinct checkerboard tones in Light Mode logo slot, got ${JSON.stringify(lightCheckerCells)}`
    );
    const darkerLightCell = lightCheckerCells.reduce((best, cur) =>
      relativeLuminance(cur) < relativeLuminance(best) ? cur : best
    );
    const lightWhiteLogoPx = readPngPixel(
      lightImg,
      L.whiteLogo.img.x + L.whiteLogo.img.w * 0.5,
      L.whiteLogo.img.y + L.whiteLogo.img.h * 0.5
    );
    assert.ok(
      lightWhiteLogoPx[0] - darkerLightCell[0] >= 28 &&
        contrastRatio(
          [lightWhiteLogoPx[0], lightWhiteLogoPx[1], lightWhiteLogoPx[2]],
          darkerLightCell
        ) >= 1.32,
      `Expected #ffffff transparent Logo in Light Mode to separate clearly from #dfdcd3 checkerboard squares (${JSON.stringify(lightWhiteLogoPx)} vs ${JSON.stringify(darkerLightCell)})`
    );
    const lightFontSamples = sampleCheckerCells(L.fontAsset.slot, lightImg);
    assert.equal(lightFontSamples.length, 1, 'Light Mode font slot must stay uniform solid surface');

    ws.close();
  } finally {
    chromeProc.kill('SIGKILL');
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
});

async function allocateFreeLocalPort(): Promise<number> {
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

test(
  'Real Headless Chrome Full-Stack E2E (RUN_CHROME_E2E=1): live Stage 2 Excalidraw 0.18.1 dark canvas (.Island toolbar, property panel, stamp updateScene, live theme toggle, refresh zero-white-flash), Home sketch thumbnail, VersionTreeModal sketch diff, and BrandAssetsModal transparent black/white Logos',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const browser = findHeadlessBrowserBinary();
    assert.ok(browser, 'Expected Headless Chrome binary when RUN_CHROME_E2E=1');

    const repoRoot = process.cwd();
    const buildIdPath = path.join(repoRoot, 'apps/web/.next/BUILD_ID');
    assert.ok(
      fs.existsSync(buildIdPath),
      'Expected apps/web/.next production build before running RUN_CHROME_E2E=1'
    );

    const tmpDataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'hidesign-dark-e2e-data-'));
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hidesign-dark-e2e-chrome-'));
    const appPort = await allocateFreeLocalPort();
    const baseUrl = `http://127.0.0.1:${appPort}`;

    let serverProc: ChildProcess | null = null;
    let chromeProc: ChildProcess | null = null;

    try {
      const nextBin = path.join(repoRoot, 'node_modules/next/dist/bin/next');
      let serverLog = '';
      serverProc = spawn(
        process.execPath,
        [nextBin, 'start', '-p', String(appPort), '-H', '127.0.0.1'],
        {
          cwd: path.join(repoRoot, 'apps/web'),
          env: {
            ...process.env,
            NODE_ENV: 'production',
            HIDESIGN_DATA_ROOT: tmpDataRoot,
            HIDESIGN_STORAGE_DRIVER: 'local-fs',
            HIDESIGN_AUTH_MODE: 'none',
            HIDESIGN_REQUIRE_AUTH: '',
            DATABASE_URL: '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      serverProc.stdout?.on('data', (d: Buffer) => {
        serverLog += d.toString('utf8');
      });
      serverProc.stderr?.on('data', (d: Buffer) => {
        serverLog += d.toString('utf8');
      });

      const serverDeadline = Date.now() + 25_000;
      let serverReady = false;
      while (Date.now() < serverDeadline) {
        try {
          const r = await fetch(`${baseUrl}/api/health`);
          if (r.ok) {
            serverReady = true;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(serverReady, `Next.js server failed to boot: ${serverLog.slice(0, 600)}`);

      // Seed workspace brand assets (pure black transparent SVG Logo, studio ink Logo, pure white Logo)
      const makeLogoUrl = (hex: string) => {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="56" viewBox="0 0 160 56"><rect x="18" y="10" width="36" height="36" rx="8" fill="${hex}"/><rect x="64" y="18" width="78" height="8" rx="4" fill="${hex}"/><rect x="64" y="32" width="52" height="6" rx="3" fill="${hex}"/></svg>`;
        return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
      };
      for (const item of [
        { kind: 'logo', name: 'Mono Black Mark', dataUrl: makeLogoUrl('#000000') },
        { kind: 'logo', name: 'Obsidian Ink Mark', dataUrl: makeLogoUrl('#181715') },
        { kind: 'logo', name: 'Mono White Mark', dataUrl: makeLogoUrl('#ffffff') },
      ]) {
        const res = await fetch(`${baseUrl}/api/workspace/brand-assets`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(item),
        });
        assert.equal(res.status, 201, `Expected 201 creating brand asset ${item.name}`);
      }

      // Seed a Stage 2 (sketch) project with 2 wireframe versions so Home card, Excalidraw & VersionTreeModal all have rich wireframe data
      const createProjRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '深色草图全链路核验',
          brief: '面向产品设计师的深色模式线框工作台与版本对比。',
          stage: 'sketch',
          designSystemSlug: 'vercel',
        }),
      });
      assert.equal(createProjRes.ok, true);
      const createdJson = (await createProjRes.json()) as { project: ProjectRecord };
      const projectId = createdJson.project.id;

      const v1Sketch = JSON.stringify({
        type: 'excalidraw',
        version: 2,
        elements: [
          {
            id: 'hero-frame',
            type: 'rectangle',
            x: 80,
            y: 60,
            width: 560,
            height: 360,
            strokeColor: '#1e1e1e',
            backgroundColor: '#ffffff',
            fillStyle: 'solid',
            strokeWidth: 2,
            roundness: { type: 3 },
            version: 1,
            versionNonce: 11,
          },
          {
            id: 'old-banner',
            type: 'rectangle',
            x: 112,
            y: 92,
            width: 496,
            height: 64,
            strokeColor: '#404040',
            backgroundColor: '#f5f5f4',
            fillStyle: 'solid',
            strokeWidth: 2,
            version: 1,
            versionNonce: 12,
            boundElements: [{ id: 'old-banner__lbl', type: 'text' }],
          },
          {
            id: 'old-banner__lbl',
            type: 'text',
            containerId: 'old-banner',
            x: 240,
            y: 114,
            width: 240,
            height: 24,
            text: 'v1 旧版顶部通栏',
            originalText: 'v1 旧版顶部通栏',
            strokeColor: '#1e1e1e',
            fontSize: 18,
            version: 1,
            versionNonce: 13,
          },
        ],
        appState: { viewBackgroundColor: '#ffffff' },
        files: {},
      });

      const v2Sketch = JSON.stringify({
        type: 'excalidraw',
        version: 2,
        elements: [
          {
            id: 'hero-frame',
            type: 'rectangle',
            x: 80,
            y: 60,
            width: 560,
            height: 360,
            strokeColor: '#1e1e1e',
            backgroundColor: '#ffffff',
            fillStyle: 'solid',
            strokeWidth: 2,
            roundness: { type: 3 },
            version: 1,
            versionNonce: 11,
          },
          {
            id: 'nav-rail',
            type: 'rectangle',
            x: 108,
            y: 92,
            width: 152,
            height: 296,
            strokeColor: '#404040',
            backgroundColor: '#f8f8f7',
            fillStyle: 'solid',
            strokeWidth: 2,
            version: 1,
            versionNonce: 21,
            boundElements: [{ id: 'nav-rail__lbl', type: 'text' }],
          },
          {
            id: 'nav-rail__lbl',
            type: 'text',
            containerId: 'nav-rail',
            x: 132,
            y: 228,
            width: 104,
            height: 24,
            text: '侧边导航栏',
            originalText: '侧边导航栏',
            strokeColor: '#1e1e1e',
            fontSize: 18,
            version: 1,
            versionNonce: 22,
          },
          {
            id: 'main-card',
            type: 'rectangle',
            x: 280,
            y: 92,
            width: 332,
            height: 296,
            strokeColor: '#1e1e1e',
            backgroundColor: '#ffffff',
            fillStyle: 'solid',
            strokeWidth: 2,
            version: 1,
            versionNonce: 23,
            boundElements: [{ id: 'main-card__lbl', type: 'text' }],
          },
          {
            id: 'main-card__lbl',
            type: 'text',
            containerId: 'main-card',
            x: 340,
            y: 228,
            width: 210,
            height: 24,
            text: 'v2 核心线框工作区',
            originalText: 'v2 核心线框工作区',
            strokeColor: '#1e1e1e',
            fontSize: 18,
            version: 1,
            versionNonce: 24,
          },
        ],
        appState: { viewBackgroundColor: '#ffffff' },
        files: {},
      });

      const now = Date.now();
      const putRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          activeStage: 'sketch',
          sketchSceneJson: v2Sketch,
          addedVersionIds: ['ver-sk-1', 'ver-sk-2'],
          versions: [
            {
              id: 'ver-sk-1',
              projectId,
              parentVersionId: null,
              branchName: 'main',
              stage: 'sketch',
              kind: 'excalidraw_scene',
              filePath: 'sketch.excalidraw',
              label: '初版线框结构',
              content: v1Sketch,
              createdAt: new Date(now - 60_000).toISOString(),
            },
            {
              id: 'ver-sk-2',
              projectId,
              parentVersionId: 'ver-sk-1',
              branchName: 'main',
              stage: 'sketch',
              kind: 'excalidraw_scene',
              filePath: 'sketch.excalidraw',
              label: '双栏导航迭代',
              content: v2Sketch,
              createdAt: new Date(now - 10_000).toISOString(),
            },
          ],
        }),
      });
      assert.equal(putRes.ok, true);

      // Launch Headless Chrome
      let stderrLog = '';
      let cdpPort = 0;
      chromeProc = spawn(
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
        if (!cdpPort) {
          const m = stderrLog.match(/DevTools listening on ws:\/\/[^:/]+:(\d+)\//);
          if (m) cdpPort = Number(m[1]);
        }
      });

      let wsUrl = '';
      const cdpDeadline = Date.now() + 20_000;
      while (Date.now() < cdpDeadline) {
        if (cdpPort > 0) {
          try {
            const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
              r.json()
            )) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
            const page = list.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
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
      assert.ok(wsUrl, `Failed to attach Chrome CDP: ${stderrLog.slice(0, 400)}`);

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

      const evalJs = async <T = unknown>(expression: string): Promise<T> => {
        const r = (await sendCdp('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        })) as {
          result?: { value?: T };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        };
        if (r.exceptionDetails) {
          throw new Error(
            r.exceptionDetails.exception?.description ||
              r.exceptionDetails.text ||
              'Runtime.evaluate error'
          );
        }
        return r.result?.value as T;
      };

      const waitFor = async (label: string, predExpr: string, timeoutMs = 15_000) => {
        const dl = Date.now() + timeoutMs;
        while (Date.now() < dl) {
          try {
            if (await evalJs<boolean>(predExpr)) return;
          } catch {
            // transient navigation race
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        throw new Error(`Timed out waiting for: ${label}`);
      };

      const saveScreenshot = async (fileName: string): Promise<DecodedPngImage> => {
        const shot = (await sendCdp('Page.captureScreenshot', { format: 'png' })) as {
          data?: string;
        };
        assert.ok(shot.data, `Expected PNG data for ${fileName}`);
        const buf = Buffer.from(shot.data, 'base64');
        if (process.env.HD_DARK_AUDIT_SCREENSHOT_DIR) {
          await fsp.mkdir(process.env.HD_DARK_AUDIT_SCREENSHOT_DIR, { recursive: true });
          await fsp.writeFile(
            path.join(process.env.HD_DARK_AUDIT_SCREENSHOT_DIR, fileName),
            buf
          );
        }
        return decodePngBuffer(buf);
      };

      await sendCdp('Page.enable');
      await sendCdp('Runtime.enable');
      await sendCdp('Network.enable');
      await sendCdp('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: 'dark' }],
      });
      await sendCdp('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await sendCdp('Network.setCookie', {
        name: STUDIO_THEME_COOKIE_NAME,
        value: 'dark',
        url: baseUrl,
        path: '/',
      });
      await sendCdp('Network.setCookie', {
        name: STUDIO_THEME_RESOLVED_COOKIE_NAME,
        value: 'dark',
        url: baseUrl,
        path: '/',
      });

      // Install early Frame-0 white-flash detector that runs on EVERY navigation before body paint
      await sendCdp('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          window.__hdSketchHostBgLog = [];
          const check = () => {
            const host = document.querySelector('[data-hidesign-sketch-host="true"]');
            if (host) {
              window.__hdSketchHostBgLog.push(getComputedStyle(host).backgroundColor);
            }
          };
          document.addEventListener('readystatechange', check);
          document.addEventListener('DOMContentLoaded', check);
          const poll = () => {
            check();
            if (window.__hdSketchHostBgLog.length < 24) requestAnimationFrame(poll);
          };
          requestAnimationFrame(poll);
        })();`,
      });

      // 1. Home (`/`) Sketch Project Card Thumbnail & BrandAssetsModal in Dark Mode
      await sendCdp('Page.navigate', { url: `${baseUrl}/` });
      await waitFor(
        'Home dark sketch project card SVG hydrated',
        `document.documentElement.getAttribute('data-studio-theme') === 'dark' &&
         Boolean(document.querySelector('[data-hidesign-thumb-kind="sketch"][data-sketch-paper-board="true"] svg[data-sketch-wireframe-svg="true"]'))`
      );
      await new Promise((r) => setTimeout(r, 250));

      const homeMetrics = await evalJs<{
        boardBg: string;
        svgFilter: string;
        badgeBg: string;
        boardRect: { x: number; y: number; w: number; h: number };
      }>(`(() => {
        const board = document.querySelector('[data-hidesign-thumb-kind="sketch"][data-sketch-paper-board="true"]');
        const svg = board.querySelector('svg[data-sketch-wireframe-svg="true"]');
        const badge = board.querySelector('[data-hidesign-sketch-badge-bar="true"] span');
        const r = board.getBoundingClientRect();
        return {
          boardBg: getComputedStyle(board).backgroundColor,
          svgFilter: getComputedStyle(svg).filter,
          badgeBg: getComputedStyle(badge).backgroundColor,
          boardRect: { x: r.left, y: r.top, w: r.width, h: r.height },
        };
      })()`);
      assert.equal(homeMetrics.boardBg, 'rgb(20, 20, 18)');
      assert.match(homeMetrics.svgFilter, /invert\(0\.93\)\s+hue-rotate\(180deg\)/);
      await saveScreenshot('e2e-1-home-dark-sketch-card.png');

      // Open BrandAssetsModal via `/design-systems?modal=brand-assets`
      await sendCdp('Page.navigate', { url: `${baseUrl}/design-systems?modal=brand-assets` });
      await waitFor(
        'BrandAssetsModal opened with 3 transparent SVG Logos',
        `Boolean(document.querySelector('[data-hidesign-brand-assets-modal="true"]')) &&
         document.querySelectorAll('[data-hidesign-brand-assets-modal="true"] [data-brand-asset-preview="logo"] img').length >= 3 &&
         [...document.querySelectorAll('[data-hidesign-brand-assets-modal="true"] [data-brand-asset-preview="logo"] img')].every((i) => i.complete && i.naturalWidth > 0)`
      );
      await new Promise((r) => setTimeout(r, 150));
      await saveScreenshot('e2e-2-brand-assets-dark.png');

      // 2. Navigate to Stage 2 (`/p/[id]?stage=sketch`) Live Excalidraw 0.18.1 in Dark Mode
      await sendCdp('Page.navigate', {
        url: `${baseUrl}/p/${encodeURIComponent(projectId)}?stage=sketch`,
      });
      await waitFor(
        'Stage 2 Excalidraw mounted with .theme--dark and Island toolbar',
        `Boolean(document.querySelector('.excalidraw.excalidraw-container.theme--dark')) &&
         Boolean(document.querySelector('.excalidraw .App-toolbar .Island, .excalidraw .Island')) &&
         Boolean(document.querySelector('canvas.excalidraw__canvas.static'))`
      );

      // Select the Rectangle tool inside Excalidraw so the left Property Panel (.App-menu__left .Island) ALSO opens!
      await evalJs(`(() => {
        const rectTool = document.querySelector('.excalidraw [data-testid="toolbar-rectangle"], .excalidraw label[title*="矩形"], .excalidraw label[title*="Rectangle"]');
        if (rectTool) rectTool.click();
      })()`);
      await waitFor(
        'Excalidraw left property panel Island opened for Rectangle tool',
        `document.querySelectorAll('.excalidraw .Island').length >= 2`
      );
      await new Promise((r) => setTimeout(r, 250));

      const excalidrawDarkMetrics = await evalJs<{
        hasThemeDark: boolean;
        islandBgs: string[];
        canvasFilter: string;
        hostBgLog: string[];
        canvasRect: { x: number; y: number; w: number; h: number };
      }>(`(() => {
        const exc = document.querySelector('.excalidraw.excalidraw-container');
        const islands = [...exc.querySelectorAll('.Island')].map((el) => getComputedStyle(el).backgroundColor);
        const canvas = exc.querySelector('canvas.excalidraw__canvas.static');
        const r = canvas.getBoundingClientRect();
        return {
          hasThemeDark: exc.classList.contains('theme--dark'),
          islandBgs: islands,
          canvasFilter: getComputedStyle(canvas).filter,
          hostBgLog: window.__hdSketchHostBgLog || [],
          canvasRect: { x: r.left, y: r.top, w: r.width, h: r.height },
        };
      })()`);

      assert.equal(excalidrawDarkMetrics.hasThemeDark, true);
      assert.ok(excalidrawDarkMetrics.islandBgs.length >= 2);
      for (const bg of excalidrawDarkMetrics.islandBgs) {
        const rgb = parseRgbString(bg);
        assert.ok(
          rgb[0] <= 50 && rgb[1] <= 50 && rgb[2] <= 56,
          `Expected Excalidraw .Island toolbar/property panel to have dark background, got ${bg}`
        );
      }
      assert.match(excalidrawDarkMetrics.canvasFilter, /invert\(0\.93\)\s+hue-rotate\(180deg\)/);
      for (const sampleBg of excalidrawDarkMetrics.hostBgLog) {
        const rgb = parseRgbString(sampleBg);
        assert.ok(
          rgb[0] <= 36 && rgb[1] <= 36 && rgb[2] <= 36,
          `Detected pre-hydration white flash on [data-hidesign-sketch-host]: ${sampleBg}`
        );
      }

      const excDarkPng = await saveScreenshot('e2e-3-excalidraw-dark-toolbar-and-props.png');
      // Sample actual DPR=2 compositor pixel on Excalidraw canvas background (bottom-right corner inside canvas)
      const canvasCornerPx = readPngPixel(
        excDarkPng,
        (excalidrawDarkMetrics.canvasRect.x + excalidrawDarkMetrics.canvasRect.w - 24) * 2,
        (excalidrawDarkMetrics.canvasRect.y + excalidrawDarkMetrics.canvasRect.h - 64) * 2
      );
      assert.ok(
        canvasCornerPx[0] <= 30 && canvasCornerPx[1] <= 30 && canvasCornerPx[2] <= 30,
        `Expected Excalidraw dark canvas compositor pixel <= 30 RGB, got rgba(${canvasCornerPx.join(',')})`
      );

      // Click "桌面框架" wireframe stamp button (invokes api.updateScene!) and verify .theme--dark stays pinned AND persisted sketchSceneJson never stores appState.theme
      await evalJs(`(() => {
        const stampBtn = [...document.querySelectorAll('[data-hidesign-top-region="sketch-stamp-bar"] button')]
          .find((b) => (b.textContent || '').includes('桌面框架'));
        if (stampBtn) stampBtn.click();
      })()`);
      await new Promise((r) => setTimeout(r, 350));
      const afterStampDark = await evalJs<boolean>(
        `document.querySelector('.excalidraw.excalidraw-container')?.classList.contains('theme--dark') === true`
      );
      assert.equal(
        afterStampDark,
        true,
        'Wireframe stamp api.updateScene() must NOT reset Excalidraw dark theme to light'
      );

      // Live real-time toggle Dark -> Light -> Dark via top-bar ThemeSwitcher
      await evalJs(`document.querySelector('[data-hidesign-theme-switcher="true"]').click()`);
      await waitFor(
        'Excalidraw switched live to Light Mode',
        `document.documentElement.getAttribute('data-studio-theme') === 'light' &&
         document.querySelector('.excalidraw.excalidraw-container')?.classList.contains('theme--dark') === false`
      );
      await new Promise((r) => setTimeout(r, 150));
      await saveScreenshot('e2e-4-excalidraw-live-toggled-light.png');

      await evalJs(`document.querySelector('[data-hidesign-theme-switcher="true"]').click()`);
      await waitFor(
        'Excalidraw switched live back to Dark Mode',
        `document.documentElement.getAttribute('data-studio-theme') === 'dark' &&
         document.querySelector('.excalidraw.excalidraw-container')?.classList.contains('theme--dark') === true`
      );

      // Verify Excalidraw's own internal MainMenu `[data-testid="toggle-dark-mode"]` bridges cleanly to Studio theme (never a dead button!)
      await evalJs(`(() => {
        const burger = document.querySelector('.excalidraw [data-testid="main-menu-trigger"], .excalidraw .dropdown-menu-button');
        if (burger) burger.click();
      })()`);
      await waitFor(
        'Excalidraw MainMenu opened with [data-testid="toggle-dark-mode"]',
        `Boolean(document.querySelector('.excalidraw [data-testid="toggle-dark-mode"]'))`
      );
      await evalJs(`document.querySelector('.excalidraw [data-testid="toggle-dark-mode"]').click()`);
      await waitFor(
        'Excalidraw MainMenu toggle-dark-mode switched both Studio & Excalidraw to Light Mode',
        `document.documentElement.getAttribute('data-studio-theme') === 'light' &&
         document.querySelector('.excalidraw.excalidraw-container')?.classList.contains('theme--dark') === false`
      );

      // Toggle back to Dark Mode via Excalidraw's own MainMenu `[data-testid="toggle-dark-mode"]`
      await evalJs(`(() => {
        let item = document.querySelector('.excalidraw [data-testid="toggle-dark-mode"]');
        if (!item) {
          const burger = document.querySelector('.excalidraw [data-testid="main-menu-trigger"], .excalidraw .dropdown-menu-button');
          if (burger) burger.click();
        }
      })()`);
      await waitFor(
        'Excalidraw MainMenu toggle-dark-mode visible in Light Mode',
        `Boolean(document.querySelector('.excalidraw [data-testid="toggle-dark-mode"]'))`
      );
      await evalJs(`document.querySelector('.excalidraw [data-testid="toggle-dark-mode"]').click()`);
      await waitFor(
        'Excalidraw MainMenu toggle-dark-mode switched both Studio & Excalidraw back to Dark Mode',
        `document.documentElement.getAttribute('data-studio-theme') === 'dark' &&
         document.querySelector('.excalidraw.excalidraw-container')?.classList.contains('theme--dark') === true`
      );

      // Multi-client real-time WebSocket/SSE collaboration: User A in Dark Mode + User B in Light Mode simultaneously editing Stage 2!
      const peerProfileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hidesign-light-peer-chrome-'));
      let peerProc: ChildProcess | null = null;
      try {
        let peerStderr = '';
        let peerPort = 0;
        peerProc = spawn(
          browser.executablePath,
          [
            '--headless=new',
            '--disable-gpu',
            '--no-first-run',
            '--no-default-browser-check',
            '--no-proxy-server',
            ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
            `--user-data-dir=${peerProfileDir}`,
            '--remote-debugging-port=0',
            'about:blank',
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] }
        );
        peerProc.stderr?.on('data', (chunk: Buffer) => {
          peerStderr += chunk.toString('utf8');
          if (!peerPort) {
            const m = peerStderr.match(/DevTools listening on ws:\/\/[^:/]+:(\d+)\//);
            if (m) peerPort = Number(m[1]);
          }
        });

        let peerWsUrl = '';
        const peerDl = Date.now() + 15_000;
        while (Date.now() < peerDl) {
          if (peerPort > 0) {
            try {
              const list = (await fetch(`http://127.0.0.1:${peerPort}/json/list`).then((r) =>
                r.json()
              )) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
              const pg = list.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
              if (pg?.webSocketDebuggerUrl) {
                peerWsUrl = pg.webSocketDebuggerUrl;
                break;
              }
            } catch {
              // retry
            }
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(peerWsUrl, `Failed to attach Light Peer Chrome CDP: ${peerStderr.slice(0, 300)}`);

        const peerWs = new WebSocket(peerWsUrl);
        await new Promise((res, rej) => {
          peerWs.addEventListener('open', res, { once: true });
          peerWs.addEventListener('error', rej, { once: true });
        });
        let peerSeq = 0;
        const peerPending = new Map<
          number,
          { resolve: (v: unknown) => void; reject: (e: Error) => void }
        >();
        peerWs.addEventListener('message', (ev) => {
          const msg = JSON.parse(String(ev.data)) as {
            id?: number;
            result?: unknown;
            error?: { message: string };
          };
          if (msg.id && peerPending.has(msg.id)) {
            const h = peerPending.get(msg.id)!;
            peerPending.delete(msg.id);
            if (msg.error) h.reject(new Error(msg.error.message));
            else h.resolve(msg.result);
          }
        });
        const sendPeerCdp = (method: string, params: Record<string, unknown> = {}) => {
          const id = ++peerSeq;
          return new Promise<Record<string, unknown>>((resolve, reject) => {
            peerPending.set(id, { resolve: resolve as (v: unknown) => void, reject });
            peerWs.send(JSON.stringify({ id, method, params }));
          });
        };
        const evalPeerJs = async <T = unknown>(expression: string): Promise<T> => {
          const r = (await sendPeerCdp('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true,
          })) as { result?: { value?: T } };
          return r.result?.value as T;
        };

        await sendPeerCdp('Page.enable');
        await sendPeerCdp('Runtime.enable');
        await sendPeerCdp('Network.enable');
        await sendPeerCdp('Emulation.setDeviceMetricsOverride', {
          width: 1280,
          height: 800,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await sendPeerCdp('Network.setCookie', {
          name: STUDIO_THEME_COOKIE_NAME,
          value: 'light',
          url: baseUrl,
          path: '/',
        });
        await sendPeerCdp('Network.setCookie', {
          name: STUDIO_THEME_RESOLVED_COOKIE_NAME,
          value: 'light',
          url: baseUrl,
          path: '/',
        });

        const countBeforeCollab = await evalJs<number>(`(() => {
          const txt = document.querySelector('[data-hidesign-top-region="sketch-stamp-bar"]')?.textContent || '';
          const m = txt.match(/\\((\\d+)\\)/);
          return m ? Number(m[1]) : 0;
        })()`);

        await sendPeerCdp('Page.navigate', {
          url: `${baseUrl}/p/${encodeURIComponent(projectId)}?stage=sketch`,
        });
        const peerMountDl = Date.now() + 15_000;
        while (Date.now() < peerMountDl) {
          const ok = await evalPeerJs<boolean>(
            `document.documentElement.getAttribute('data-studio-theme') === 'light' &&
             Boolean(document.querySelector('.excalidraw.excalidraw-container')) &&
             !document.querySelector('.excalidraw.excalidraw-container').classList.contains('theme--dark')`
          );
          if (ok) break;
          await new Promise((r) => setTimeout(r, 120));
        }

        // Light Mode User B inserts "移动框架" stamp -> streams CRDT ops to Dark Mode User A!
        await evalPeerJs(`(() => {
          const btn = [...document.querySelectorAll('[data-hidesign-top-region="sketch-stamp-bar"] button')]
            .find((b) => (b.textContent || '').includes('移动框架'));
          if (btn) btn.click();
        })()`);

        await waitFor(
          'Dark Mode User A received live CRDT elements from Light Mode User B while keeping .theme--dark pinned',
          `(() => {
            const txt = document.querySelector('[data-hidesign-top-region="sketch-stamp-bar"]')?.textContent || '';
            const m = txt.match(/\\((\\d+)\\)/);
            const cnt = m ? Number(m[1]) : 0;
            const isDark = document.querySelector('.excalidraw.excalidraw-container')?.classList.contains('theme--dark') === true;
            return cnt > ${countBeforeCollab} && isDark;
          })()`
        );
        const peerStayedLight = await evalPeerJs<boolean>(
          `document.documentElement.getAttribute('data-studio-theme') === 'light' &&
           document.querySelector('.excalidraw.excalidraw-container')?.classList.contains('theme--dark') === false`
        );
        assert.equal(peerStayedLight, true, 'Light Mode peer must remain in Light Mode during Dark peer sync');
        peerWs.close();
      } finally {
        peerProc?.kill('SIGKILL');
        await fsp.rm(peerProfileDir, { recursive: true, force: true }).catch(() => {});
      }

      // Hard reload `/p/[id]?stage=sketch` in Dark Mode to verify sessionStorage SKETCH_PREVIEW_PREPAINT_SCRIPT + Frame-0 zero-white-flash
      await evalJs(`window.__hdPreReloadMarker = true`);
      await sendCdp('Page.reload', { ignoreCache: false });
      await waitFor(
        'Excalidraw re-mounted in Dark Mode after hard reload',
        `!window.__hdPreReloadMarker &&
         Boolean(document.querySelector('.excalidraw.excalidraw-container.theme--dark')) &&
         (window.__hdSketchHostBgLog || []).length > 0`
      );
      const reloadBgLog = await evalJs<string[]>(`window.__hdSketchHostBgLog || []`);
      assert.ok(reloadBgLog.length >= 1);
      for (const sampleBg of reloadBgLog) {
        const rgb = parseRgbString(sampleBg);
        assert.ok(
          rgb[0] <= 36 && rgb[1] <= 36 && rgb[2] <= 36,
          `Detected white flash during Dark Mode hard reload: ${sampleBg}`
        );
      }

      // Verify persisted project JSON on server has zero `appState.theme` pollution
      const projAfterRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}`);
      const projAfterJson = (await projAfterRes.json()) as { project: ProjectRecord };
      const persistedAppState = JSON.parse(projAfterJson.project.sketchSceneJson).appState || {};
      assert.equal(
        'theme' in persistedAppState,
        false,
        `Persisted sketchSceneJson.appState must not store ephemeral theme, got ${JSON.stringify(persistedAppState)}`
      );

      // 3. Open VersionTreeModal on Sketch stage (`?stage=sketch&panel=versions`) and verify Spatial Diff Overlay in Dark Mode
      await sendCdp('Page.navigate', {
        url: `${baseUrl}/p/${encodeURIComponent(projectId)}?stage=sketch&panel=versions`,
      });
      await waitFor(
        'VersionTreeModal opened on Sketch stage with dark [data-sketch-paper-board="true"]',
        `Boolean(document.querySelector('[role="dialog"] [data-sketch-paper-board="true"] svg[data-sketch-wireframe-svg="true"]'))`
      );
      await new Promise((r) => setTimeout(r, 250));

      const versionModalMetrics = await evalJs<{
        boardBg: string;
        svgFilter: string;
      }>(`(() => {
        const board = document.querySelector('[role="dialog"] [data-sketch-paper-board="true"]');
        const svg = board.querySelector('svg[data-sketch-wireframe-svg="true"]');
        return {
          boardBg: getComputedStyle(board).backgroundColor,
          svgFilter: getComputedStyle(svg).filter,
        };
      })()`);
      assert.equal(versionModalMetrics.boardBg, 'rgb(20, 20, 18)');
      assert.match(versionModalMetrics.svgFilter, /invert\(0\.93\)\s+hue-rotate\(180deg\)/);
      await saveScreenshot('e2e-5-version-tree-modal-sketch-dark.png');

      // Switch VersionTreeModal into Compare Diff ("对比上一版" / "对比差异") -> Spatial Overlay ("空间叠加")
      await evalJs(`(() => {
        const cmpBtn = [...document.querySelectorAll('[role="dialog"] button')]
          .find((b) => (b.textContent || '').includes('对比上一版') || (b.textContent || '').includes('对比差异'));
        if (cmpBtn) cmpBtn.click();
      })()`);
      await new Promise((r) => setTimeout(r, 200));
      await evalJs(`(() => {
        const overlayBtn = [...document.querySelectorAll('[role="dialog"] button')]
          .find((b) => (b.textContent || '').includes('空间叠加') || (b.textContent || '').includes('叠加'));
        if (overlayBtn) overlayBtn.click();
      })()`);
      await new Promise((r) => setTimeout(r, 250));
      await saveScreenshot('e2e-5b-version-tree-modal-sketch-diff-dark.png');

      // 4. Also check Stage 1 (`?stage=idea`) active Vercel Design System pill swatch border in Dark Mode!
      await sendCdp('Page.navigate', {
        url: `${baseUrl}/p/${encodeURIComponent(projectId)}?stage=idea`,
      });
      await waitFor(
        'Stage 1 Idea workspace mounted with active Design System pill',
        `Boolean(document.querySelector('.bg-\\\\[\\\\#141413\\\\] .border-black\\\\/15'))`
      );
      const ideaSwatchMetrics = await evalJs<{
        pillBg: string;
        swatchBorder: string;
      }>(`(() => {
        const swatch = document.querySelector('.bg-\\\\[\\\\#141413\\\\] .border-black\\\\/15');
        const pill = swatch.closest('.bg-\\\\[\\\\#141413\\\\]');
        return {
          pillBg: getComputedStyle(pill).backgroundColor,
          swatchBorder: getComputedStyle(swatch).borderTopColor,
        };
      })()`);
      assert.equal(ideaSwatchMetrics.pillBg, 'rgb(237, 234, 227)');
      const ideaBorderRgba = parseRgbString(ideaSwatchMetrics.swatchBorder);
      assert.ok(
        ideaBorderRgba[0] <= 30 && ideaBorderRgba[3] >= 0.2,
        `Expected Stage 1 active DS pill swatch border to be dark ink on ivory pill, got ${ideaSwatchMetrics.swatchBorder}`
      );
      await saveScreenshot('e2e-6-stage1-active-ds-pill-swatch-dark.png');

      ws.close();
    } finally {
      chromeProc?.kill('SIGKILL');
      serverProc?.kill('SIGKILL');
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(tmpDataRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
);
