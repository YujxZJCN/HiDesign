import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import sharp from 'sharp';
import { HiDesignMark } from '../apps/web/src/components/od/HiDesignMark.tsx';
import { WorkspaceChrome } from '../apps/web/src/components/od/WorkspaceChrome.tsx';
import { AuthModal } from '../apps/web/src/components/StudioModals.tsx';

const REPO_ROOT = path.resolve(process.cwd());

function toGithubHeadingSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-');
}

test('HiDesignMark renders consistent geometry across dark/light variants and size thresholds', () => {
  const compactDark = renderToStaticMarkup(React.createElement(HiDesignMark, { size: 15 }));
  assert.match(compactDark, /data-hidesign-mark="true"/);
  assert.match(compactDark, /width="15" height="15"/);
  assert.match(compactDark, /fill="#181715"/);
  assert.match(compactDark, /fill="#b84a27"/);
  // Compact icons (<28px) omit micro corner registration marks for legibility
  assert.equal(compactDark.includes('M4.75 7.25V4.75H7.25'), false);

  const largeLight = renderToStaticMarkup(
    React.createElement(HiDesignMark, { size: 32, variant: 'light', className: 'custom-cls' })
  );
  assert.match(largeLight, /width="32" height="32"/);
  assert.match(largeLight, /fill="#faf9f6"/);
  assert.match(largeLight, /M4.75 7.25V4.75H7.25/);
  assert.match(largeLight, /custom-cls/);
});

test('HiDesignMark is wired across collapsed/project WorkspaceChrome, unauthenticated AuthModal, EntryHomeView, ProjectChatPane, reset-password, and share pages', async () => {
  const baseChromeProps = {
    activeProjectId: null,
    openProjectIds: [] as string[],
    projects: [],
    isLiveModel: false,
    modelLabel: '',
    onToggleRail: () => {},
    onGoHome: () => {},
    onSelectProjectTab: () => {},
    onCloseProjectTab: () => {},
    onOpenNewProject: () => {},
    onOpenCommandPalette: () => {},
    onOpenModelSettings: () => {},
  };

  // Expanded rail on Home keeps Home icon in chrome (since rail displays HiDesignMark directly below)
  const expandedHomeHtml = renderToStaticMarkup(
    React.createElement(WorkspaceChrome, {
      ...baseChromeProps,
      activeView: 'home',
      railOpen: true,
    })
  );
  assert.equal(expandedHomeHtml.includes('data-hidesign-mark="true"'), false);

  // Collapsed rail on Home surfaces HiDesignMark in WorkspaceChrome
  const collapsedHomeHtml = renderToStaticMarkup(
    React.createElement(WorkspaceChrome, {
      ...baseChromeProps,
      activeView: 'home',
      railOpen: false,
    })
  );
  assert.ok(collapsedHomeHtml.includes('data-hidesign-mark="true"'));

  // Project view surfaces HiDesignMark in WorkspaceChrome regardless of railOpen
  const projectChromeHtml = renderToStaticMarkup(
    React.createElement(WorkspaceChrome, {
      ...baseChromeProps,
      activeView: 'project',
      railOpen: true,
    })
  );
  assert.ok(projectChromeHtml.includes('data-hidesign-mark="true"'));

  // Unauthenticated AuthModal renders HiDesignMark in header
  const unauthedModalHtml = renderToStaticMarkup(
    React.createElement(AuthModal, {
      open: true,
      user: null,
      authMode: 'accounts',
      authRequired: true,
      onAuthed: () => {},
      onLogout: async () => {},
      onClose: () => {},
    })
  );
  assert.ok(unauthedModalHtml.includes('data-hidesign-mark="true"'));

  for (const [rel, pattern] of [
    ['apps/web/src/components/od/EntryHomeView.tsx', /<HiDesignMark\b/],
    ['apps/web/src/components/od/ProjectChatPane.tsx', /<HiDesignMark\b/],
    ['apps/web/src/components/StudioModals.tsx', /<HiDesignMark\b/],
    ['apps/web/app/reset-password/page.tsx', /<HiDesignMark\b/],
    ['apps/web/app/share/[slug]/page.tsx', /<HiDesignMark\b/],
    [
      'apps/web/app/share/[slug]/page.tsx',
      /flex min-w-0 flex-wrap items-center gap-x-2\.5 gap-y-1\.5[\s\S]*?min-w-0 basis-full sm:basis-auto/,
    ],
  ] as const) {
    const src = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(src, pattern, `Expected ${rel} to match ${pattern}`);
  }
});

test('apple-icon.png, logo SVGs, live Studio screenshots, and English README anchors/assets are valid and size-optimized', async () => {
  const applePath = path.join(REPO_ROOT, 'apps/web/app/apple-icon.png');
  const [appleMeta, appleRaw] = await Promise.all([
    sharp(applePath).metadata(),
    sharp(applePath).ensureAlpha().raw().toBuffer(),
  ]);
  assert.equal(appleMeta.format, 'png');
  assert.equal(appleMeta.width, 180);
  assert.equal(appleMeta.height, 180);
  // Apple HIG requires full-bleed opaque corners (alpha = 255 at (0,0)) so iOS squircle masking never introduces black corners
  assert.equal(appleRaw[3], 255);

  for (const logoName of ['logo.svg', 'logo-dark.svg']) {
    const svg = await fs.readFile(path.join(REPO_ROOT, 'docs/assets', logoName), 'utf8');
    assert.match(svg, /<svg\b/);
    assert.match(svg, /#181715/);
    assert.match(svg, /#faf9f6/);
    assert.match(svg, /#b84a27/);
  }

  const demoGifAbs = path.join(REPO_ROOT, 'docs/assets/demo-en.gif');
  const [demoStat, demoMeta] = await Promise.all([
    fs.stat(demoGifAbs),
    sharp(demoGifAbs, { pages: 1 }).metadata(),
  ]);
  assert.equal(demoMeta.format, 'gif', 'docs/assets/demo-en.gif must be an animated GIF');
  assert.equal(demoMeta.width, 1280, `Expected demo-en.gif width to be 1280, got ${demoMeta.width}`);
  assert.equal(demoMeta.height, 720, `Expected demo-en.gif height to be 720, got ${demoMeta.height}`);
  assert.ok((demoMeta.pages ?? 1) > 100, 'Expected demo-en.gif to contain animated walkthrough frames');
  assert.ok(
    demoStat.size > 500 * 1024 && demoStat.size < 10 * 1024 * 1024,
    `Expected demo-en.gif to stay under GitHub 10MB autoplay limit, got ${demoStat.size} bytes`
  );

  const demoWebpAbs = path.join(REPO_ROOT, 'docs/assets/demo-en.webp');
  const [demoWebpStat, demoWebpMeta] = await Promise.all([
    fs.stat(demoWebpAbs),
    sharp(demoWebpAbs, { animated: true, limitInputPixels: false }).metadata(),
  ]);
  assert.equal(demoWebpMeta.format, 'webp', 'docs/assets/demo-en.webp must be an animated WebP');
  assert.equal(demoWebpMeta.width, 1280, `Expected demo-en.webp width to be 1280, got ${demoWebpMeta.width}`);
  assert.equal(
    demoWebpMeta.pageHeight ?? demoWebpMeta.height,
    720,
    `Expected demo-en.webp frame height to be 720, got ${demoWebpMeta.pageHeight ?? demoWebpMeta.height}`
  );
  assert.ok((demoWebpMeta.pages ?? 1) > 100, 'Expected demo-en.webp to contain animated walkthrough frames');
  assert.ok(
    demoWebpStat.size > 300 * 1024 && demoWebpStat.size < demoStat.size,
    `Expected demo-en.webp (${demoWebpStat.size} bytes) to be smaller than demo-en.gif (${demoStat.size} bytes)`
  );

  const expectedScreenshots = [
    'docs/assets/idea-en.png',
    'docs/assets/sketch-en.png',
    'docs/assets/prototype-en.png',
    'docs/assets/design-systems-en.png',
    'docs/assets/versions-review-en.png',
    'docs/assets/models-en.png',
  ];

  for (const shotRel of expectedScreenshots) {
    const abs = path.join(REPO_ROOT, shotRel);
    const [stat, meta, raw] = await Promise.all([
      fs.stat(abs),
      sharp(abs).metadata(),
      sharp(abs).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
    ]);
    assert.equal(meta.format, 'png', `${shotRel} must be a PNG`);
    assert.equal(meta.width, 1600, `Expected ${shotRel} width to be 1600, got ${meta.width}`);
    assert.equal(meta.height, 1000, `Expected ${shotRel} height to be 1000, got ${meta.height}`);
    assert.ok(
      stat.size > 40 * 1024 && stat.size < 300 * 1024,
      `Expected ${shotRel} to stay optimized between 40KB and 300KB, got ${stat.size} bytes`
    );
    // All 4 rounded corners must remain cleanly transparent (alpha === 0) with no palette-quantization halos on dark backgrounds
    const { data, info } = raw;
    const cornerAlpha = [
      data[3],
      data[(info.width - 1) * 4 + 3],
      data[(info.height - 1) * info.width * 4 + 3],
      data[((info.height - 1) * info.width + (info.width - 1)) * 4 + 3],
    ];
    assert.deepEqual(
      cornerAlpha,
      [0, 0, 0, 0],
      `Expected ${shotRel} to have clean transparent corners (alpha=0), got ${JSON.stringify(cornerAlpha)}`
    );
  }

  const zhStat = await fs.stat(path.join(REPO_ROOT, 'README.zh-CN.md'));
  assert.ok(zhStat.isFile(), 'README.zh-CN.md must exist alongside README.md');

  const referencedAssets = new Set<string>();
  const requiredShots = [
    './docs/assets/idea-en.png',
    './docs/assets/sketch-en.png',
    './docs/assets/prototype-en.png',
    './docs/assets/design-systems-en.png',
    './docs/assets/versions-review-en.png',
    './docs/assets/models-en.png',
  ];

  for (const readmeRel of ['README.md', 'README.zh-CN.md'] as const) {
    const md = await fs.readFile(path.join(REPO_ROOT, readmeRel), 'utf8');
    if (readmeRel === 'README.md') {
      assert.ok(
        md.includes('<a href="./README.zh-CN.md">简体中文</a>'),
        'README.md must cross-link to ./README.zh-CN.md at the top'
      );
      const withoutLangSwitcher = md.replace('<a href="./README.zh-CN.md">简体中文</a>', '');
      assert.equal(
        /[\u4e00-\u9fff]/.test(withoutLangSwitcher),
        false,
        'README.md must remain English-only outside the ./README.zh-CN.md language switcher link'
      );
      assert.ok(md.includes('## Contributing'), 'README.md must contain "## Contributing"');
    } else {
      assert.ok(
        md.includes('<a href="./README.md">English</a>'),
        'README.zh-CN.md must cross-link back to ./README.md at the top'
      );
      assert.ok(/[\u4e00-\u9fff]/.test(md), 'README.zh-CN.md must contain Chinese documentation');
      assert.ok(md.includes('## 参与贡献'), 'README.zh-CN.md must contain "## 参与贡献"');
    }

    assert.ok(
      md.includes('src="./docs/assets/demo-en.gif"'),
      `${readmeRel} must embed the autoplaying ./docs/assets/demo-en.gif hero walkthrough`
    );
    const heroPictureMatch = md.match(
      /<picture>\s*<source\s+srcset="\.\/docs\/assets\/demo-en\.webp"\s+type="image\/webp"\s*\/>\s*<img\s+([^>]*src="\.\/docs\/assets\/demo-en\.gif"[^>]*)\/>\s*<\/picture>/
    );
    assert.ok(
      heroPictureMatch,
      `${readmeRel} must wrap hero walkthrough in <picture> with ./docs/assets/demo-en.webp source and ./docs/assets/demo-en.gif fallback to bypass GitHub <animated-image> blank collapse`
    );
    assert.equal(
      /\bheight=/.test(heroPictureMatch[1]),
      false,
      `${readmeRel} hero <img> inside <picture> must not set a fixed pixel height attribute (GitHub themed-picture strips inline height:auto)`
    );
    assert.equal(
      /\bloading="lazy"/.test(heroPictureMatch[1]),
      false,
      `${readmeRel} above-the-fold hero <img> must load eagerly without loading="lazy"`
    );
    for (const shotName of requiredShots) {
      assert.ok(
        md.includes(`<a href="${shotName}">`),
        `${readmeRel} must wrap ${shotName} in a click-to-zoom link`
      );
      const escapedShot = shotName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const shotImgMatch = md.match(new RegExp(`<img\\s+[^>]*src="${escapedShot}"[^>]*\\/>`));
      assert.ok(shotImgMatch, `${readmeRel} must include an <img> tag for ${shotName}`);
      assert.match(
        shotImgMatch[0],
        /\bwidth="1600"\s+height="1000"/,
        `${readmeRel} ${shotName} <img> must declare intrinsic width="1600" height="1000" to prevent layout collapse`
      );
      assert.match(
        shotImgMatch[0],
        /\bloading="lazy"\s+decoding="async"/,
        `${readmeRel} ${shotName} <img> must include loading="lazy" decoding="async"`
      );
    }
    assert.ok(
      md.includes('assets/design-systems/<slug>/'),
      `${readmeRel} must document assets/design-systems/<slug>/`
    );
    assert.ok(
      md.includes('designSystemTaxonomy.ts') && md.includes('i18nCatalog.ts'),
      `${readmeRel} must document category taxonomy and bilingual tag mapping files`
    );

    const slugs = new Set(
      [...md.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => toGithubHeadingSlug(m[1]))
    );
    const refs = [
      ...[...md.matchAll(/(?:href|src|srcset)="([^"]+)"/g)].map((m) => m[1]),
      ...[...md.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]),
    ];
    for (const ref of refs) {
      if (/^https?:\/\//.test(ref)) continue;
      if (ref.startsWith('#')) {
        assert.ok(slugs.has(ref.slice(1)), `Broken heading anchor "${ref}" in ${readmeRel}`);
      } else {
        const cleanRel = ref.split('#')[0];
        if (cleanRel) {
          const absRef = path.resolve(REPO_ROOT, cleanRel);
          const st = await fs.stat(absRef);
          assert.ok(st.isFile(), `Missing local asset "${cleanRel}" referenced in ${readmeRel}`);
          const relFromRepo = path.relative(REPO_ROOT, absRef).replaceAll(path.sep, '/');
          if (relFromRepo.startsWith('docs/assets/')) {
            referencedAssets.add(relFromRepo);
          }
        }
      }
    }
  }

  // Ensure docs/assets/ contains no orphaned or unreferenced files
  const diskAssets = (await fs.readdir(path.join(REPO_ROOT, 'docs/assets')))
    .filter((f) => !f.startsWith('.'))
    .map((f) => `docs/assets/${f}`)
    .sort();
  assert.deepEqual(
    diskAssets,
    [...referencedAssets].sort(),
    'Every file in docs/assets/ must be referenced by README.md'
  );
});
