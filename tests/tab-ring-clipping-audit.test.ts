import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

function walkTsxFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next' || entry.name === 'dist') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsxFiles(full, acc);
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      acc.push(full);
    }
  }
  return acc;
}

/**
 * Reads root `font-size` and `:focus-visible` outline extent from `apps/web/app/globals.css`
 * so padding sufficiency checks use the app's true `1rem` pixel value (13px, not 16px).
 */
function readGlobalsFocusMetrics(): { rootFontSizePx: number; focusOutlineExtentPx: number } {
  const css = fs.readFileSync(path.resolve(process.cwd(), 'apps/web/app/globals.css'), 'utf8');
  const rootSizeMatch = css.match(/html,\s*body\s*\{[^}]*font-size:\s*([0-9.]+)px/);
  const rootFontSizePx = rootSizeMatch ? Number(rootSizeMatch[1]) : 16;

  const focusBlock = css.match(/:focus-visible\s*\{([^}]*)\}/)?.[1] || '';
  const widthMatch = focusBlock.match(/outline:\s*([0-9.]+)px/);
  const offsetMatch = focusBlock.match(/outline-offset:\s*([0-9.]+)px/);
  const focusOutlineExtentPx =
    (widthMatch ? Number(widthMatch[1]) : 2) + (offsetMatch ? Number(offsetMatch[1]) : 1);

  return { rootFontSizePx, focusOutlineExtentPx };
}

/**
 * Advances `cur` from right after `<tagName` to the matching closing `>` of the opening JSX tag,
 * respecting quoted strings and balanced `{...}` expressions (e.g. `onClick={() => ...}`).
 */
function scanOpeningTagEnd(src: string, startAfterName: number): { end: number; selfClosing: boolean } {
  let cur = startAfterName;
  let braceDepth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let selfClosing = false;

  while (cur < src.length) {
    const ch = src[cur];
    if (quote) {
      if (ch === '\\') {
        cur += 2;
        continue;
      }
      if (ch === quote) quote = null;
    } else {
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      else if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === '>' && braceDepth === 0) {
        selfClosing = src[cur - 1] === '/';
        cur += 1;
        break;
      }
    }
    cur += 1;
  }

  return { end: cur, selfClosing };
}

interface ScrollableBlock {
  tagName: string;
  openTag: string;
  innerBody: string;
  line: number;
  axis: 'x' | 'y';
}

/**
 * Extracts every JSX element whose opening tag has `overflow-x-(auto|scroll)` or
 * `overflow-y-(auto|scroll)`, along with its balanced inner JSX content using quote- and
 * brace-aware scanning (safe against `=>` or `>` inside JSX attribute expressions).
 */
function findScrollableElements(src: string): ScrollableBlock[] {
  const results: ScrollableBlock[] = [];
  const cleaned = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  const openRe = /<(div|nav|ul|ol|section|header|aside|main|pre)\b/g;
  let match: RegExpExecArray | null;

  while ((match = openRe.exec(cleaned)) !== null) {
    const start = match.index;
    const tagName = match[1];
    const { end, selfClosing } = scanOpeningTagEnd(cleaned, start + match[0].length);
    const openTag = cleaned.slice(start, end);

    const hasX = /\boverflow-x-(auto|scroll)\b/.test(openTag);
    const hasY = /\boverflow-y-(auto|scroll)\b/.test(openTag);
    if (!hasX && !hasY) continue;

    let innerBody = '';
    if (!selfClosing) {
      let depth = 1;
      let scan = end;
      const sameTagRe = new RegExp(`<(\\/?)${tagName}(?=[\\s/>])`, 'g');
      sameTagRe.lastIndex = end;
      let tok: RegExpExecArray | null;
      while ((tok = sameTagRe.exec(cleaned)) !== null) {
        const isClosing = tok[1] === '/';
        if (isClosing) {
          const closeGt = cleaned.indexOf('>', tok.index + tok[0].length);
          depth -= 1;
          if (depth === 0) {
            scan = tok.index;
            break;
          }
          if (closeGt >= 0) sameTagRe.lastIndex = closeGt + 1;
        } else {
          const tagInfo = scanOpeningTagEnd(cleaned, tok.index + tok[0].length);
          if (!tagInfo.selfClosing) depth += 1;
          sameTagRe.lastIndex = tagInfo.end;
        }
      }
      innerBody = cleaned.slice(end, scan);
    }

    const line = cleaned.slice(0, start).split('\n').length;
    if (hasX) results.push({ tagName, openTag, innerBody, line, axis: 'x' });
    if (hasY) results.push({ tagName, openTag, innerBody, line, axis: 'y' });
  }

  return results;
}

function parseTailwindSpacingPx(token: string, rootFontSizePx: number): number {
  const arbPx = token.match(/^\[([0-9.]+)px\]$/);
  if (arbPx) return Number(arbPx[1]);
  const arbRem = token.match(/^\[([0-9.]+)rem\]$/);
  if (arbRem) return Number(arbRem[1]) * rootFontSizePx;
  if (token === 'px') return 1;
  const num = Number(token);
  if (Number.isFinite(num)) {
    // Tailwind spacing scale: 1 unit = 0.25rem
    return num * 0.25 * rootFontSizePx;
  }
  return 0;
}

/**
 * Resolves base (unprefixed) Tailwind padding in pixels on all 4 sides of an opening JSX tag.
 */
function resolvePaddingPx(
  openTag: string,
  rootFontSizePx: number
): { top: number; right: number; bottom: number; left: number } {
  const pads = { top: 0, right: 0, bottom: 0, left: 0 };
  const tokenRe = /(?:^|[\s'"`])(p[xytrbl]?)-(\[[0-9.]+(?:px|rem)\]|px|[0-9]+(?:\.5)?)(?=[\s'"`}]|$)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(openTag)) !== null) {
    const prop = m[1];
    const px = parseTailwindSpacingPx(m[2], rootFontSizePx);
    if (prop === 'p') {
      pads.top = Math.max(pads.top, px);
      pads.right = Math.max(pads.right, px);
      pads.bottom = Math.max(pads.bottom, px);
      pads.left = Math.max(pads.left, px);
    } else if (prop === 'px') {
      pads.left = Math.max(pads.left, px);
      pads.right = Math.max(pads.right, px);
    } else if (prop === 'py') {
      pads.top = Math.max(pads.top, px);
      pads.bottom = Math.max(pads.bottom, px);
    } else if (prop === 'pt') {
      pads.top = Math.max(pads.top, px);
    } else if (prop === 'pb') {
      pads.bottom = Math.max(pads.bottom, px);
    } else if (prop === 'pl') {
      pads.left = Math.max(pads.left, px);
    } else if (prop === 'pr') {
      pads.right = Math.max(pads.right, px);
    }
  }
  return pads;
}

function hasUninsetOuterRingClass(snippet: string): boolean {
  // Match standalone outer `ring`, `ring-1`, `ring-2`, `ring-4`, `ring-[1px]`, etc.
  // (excluding variant-prefixed `focus-*:ring-*`, `ring-0`, and `ring-inset` combinations).
  const outerRingRe = /(?:^|[\s'"`])ring(?:-(?:[1-9]\d*|\[[0-9.]+(?:px|rem)\]))?(?=[\s'"`}]|$)/;
  for (const line of snippet.split('\n')) {
    if (outerRingRe.test(line) && !/\bring-inset\b/.test(line)) {
      return true;
    }
  }
  return false;
}

test('Interactive overflow-x-auto strips provide >= 3px 4-sided scrollport padding (at 13px root), hide layout-shifting horizontal scrollbars, and avoid outer ring-* clipping', () => {
  const { rootFontSizePx, focusOutlineExtentPx } = readGlobalsFocusMetrics();
  assert.equal(rootFontSizePx, 13, 'Expected globals.css root font-size to be 13px');
  assert.equal(focusOutlineExtentPx, 3, 'Expected globals.css focus-visible extent to be 3px');

  const roots = [
    path.resolve(process.cwd(), 'apps/web/src'),
    path.resolve(process.cwd(), 'apps/web/app'),
    path.resolve(process.cwd(), 'packages'),
  ];
  const files = roots.flatMap((r) => walkTsxFiles(r));
  const paddingViolations: string[] = [];
  const outerRingViolations: string[] = [];
  const scrollbarJitterViolations: string[] = [];
  let interactiveStripsChecked = 0;

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    for (const block of findScrollableElements(src)) {
      if (block.axis !== 'x' || block.tagName === 'pre') continue;
      if (/<table\b/.test(block.innerBody) && !/<button\b/.test(block.innerBody)) continue;

      const isInteractiveStrip =
        /<button\b/.test(block.innerBody) ||
        /onClick=/.test(block.innerBody) ||
        /\bshadow-/.test(block.innerBody);
      if (!isInteractiveStrip) continue;

      interactiveStripsChecked += 1;
      const pads = resolvePaddingPx(block.openTag, rootFontSizePx);
      const minPad = Math.min(pads.top, pads.right, pads.bottom, pads.left);
      if (minPad < focusOutlineExtentPx) {
        paddingViolations.push(
          `${rel}:${block.line} (minPad=${minPad.toFixed(2)}px < ${focusOutlineExtentPx}px, pads=${JSON.stringify(pads)})`
        );
      }
      if (hasUninsetOuterRingClass(block.innerBody)) {
        outerRingViolations.push(`${rel}:${block.line}`);
      }
      if (/\bthin-scroll\b/.test(block.openTag)) {
        scrollbarJitterViolations.push(`${rel}:${block.line}`);
      }
    }
  }

  assert.ok(
    interactiveStripsChecked >= 3,
    `Expected to audit at least 3 horizontal interactive strips (WorkspaceChrome, prototype screen tabs, deck tabs), got ${interactiveStripsChecked}`
  );
  assert.deepEqual(
    paddingViolations,
    [],
    `overflow-x-auto forces overflow-y:auto and clips shadows/focus outlines unless all 4 sides have >= ${focusOutlineExtentPx}px padding: ${paddingViolations.join(', ')}`
  );
  assert.deepEqual(
    outerRingViolations,
    [],
    `Found un-inset outer ring class inside overflow-x-auto strip (causes clipped gray corner crescents): ${outerRingViolations.join(', ')}`
  );
  assert.deepEqual(
    scrollbarJitterViolations,
    [],
    `Interactive horizontal tab strips should use no-scrollbar (not thin-scroll) to prevent 5px layout-taking horizontal scrollbar jitter: ${scrollbarJitterViolations.join(', ')}`
  );
});

test('Compact overflow-y-auto interactive lists provide >= 3px 4-sided padding under 13px root so :focus-visible outlines never clip', () => {
  const { rootFontSizePx, focusOutlineExtentPx } = readGlobalsFocusMetrics();
  const roots = [
    path.resolve(process.cwd(), 'apps/web/src'),
    path.resolve(process.cwd(), 'apps/web/app'),
  ];
  const files = roots.flatMap((r) => walkTsxFiles(r));
  const violations: string[] = [];

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    for (const block of findScrollableElements(src)) {
      if (block.axis !== 'y' || block.tagName === 'pre' || block.tagName === 'main') continue;
      // Full-screen centered viewport fallbacks & split-pane layout wrappers delegate padding to inner panes
      if (/\bh-screen\b/.test(block.openTag) || /\blg:overflow-hidden\b/.test(block.openTag)) continue;
      if (!/<button\b/.test(block.innerBody) && !/onClick=/.test(block.innerBody)) continue;

      const pads = resolvePaddingPx(block.openTag, rootFontSizePx);
      const minPad = Math.min(pads.top, pads.right, pads.bottom, pads.left);
      if (minPad < focusOutlineExtentPx) {
        violations.push(
          `${rel}:${block.line} (minPad=${minPad.toFixed(2)}px < ${focusOutlineExtentPx}px, pads=${JSON.stringify(pads)})`
        );
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found overflow-y-auto interactive container with < ${focusOutlineExtentPx}px padding (clips globals.css :focus-visible outline): ${violations.join(', ')}`
  );
});

test('WorkspaceChrome, Prototype screen tabs, Deck tabs, DesignSystemModals, and exported HTML tabs satisfy border, padding, and scrollIntoView contracts', () => {
  const workspaceChrome = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/src/components/od/WorkspaceChrome.tsx'),
    'utf8'
  );
  assert.equal(/\bring-1\b/.test(workspaceChrome), false);
  assert.match(
    workspaceChrome,
    /no-scrollbar\s+-my-1\s+-ml-1\s+flex\s+min-w-0\s+items-center\s+gap-1\s+overflow-x-auto\s+px-1\s+py-1\s+scroll-px-1/
  );
  assert.ok(workspaceChrome.includes('border-black/[0.08] bg-white font-medium text-[#181715]'));
  assert.ok(workspaceChrome.includes('border-transparent text-[#68665f]'));

  const rightWorkspace = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  assert.match(
    rightWorkspace,
    /ref=\{screenTabsRef\}\s+className="no-scrollbar\s+-my-1\s+-ml-1\s+flex\s+min-w-0\s+flex-1\s+items-center\s+gap-0\.5\s+overflow-x-auto\s+px-1\s+py-1\s+scroll-px-1"/
  );
  assert.ok(
    rightWorkspace.includes('screenTabsRef.current?.querySelector<HTMLElement>(\'[aria-current="page"]\')'),
    'Prototype screen tabs should scroll active tab into view on screen change'
  );
  assert.ok(
    rightWorkspace.includes(
      'border-black/[0.08] bg-white font-medium text-[#141413] shadow-[0_1px_2px_rgba(20,20,19,0.06)]'
    )
  );
  assert.equal(rightWorkspace.includes('ring-1 ring-black/[0.06]'), false);
  assert.ok(
    rightWorkspace.includes(
      'no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto -my-1 px-1 py-1 scroll-px-1'
    )
  );

  const dsModals = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/src/components/od/DesignSystemModals.tsx'),
    'utf8'
  );
  assert.equal(dsModals.includes('ring-1 ring-black/[0.06]'), false);
  assert.equal(dsModals.includes('ring-1 ring-black/[0.08]'), false);

  const home = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/src/components/od/EntryHomeView.tsx'),
    'utf8'
  );
  assert.ok(home.includes('thin-scroll -mx-1 -my-1 min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1'));

  const chat = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/src/components/od/ProjectChatPane.tsx'),
    'utf8'
  );
  assert.ok(chat.includes('thin-scroll -mx-1 mt-0.5 grid max-h-64 grid-cols-2 gap-0.5 overflow-y-auto p-1'));

  const studioModals = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/src/components/StudioModals.tsx'),
    'utf8'
  );
  assert.ok(studioModals.includes('thin-scroll -mx-1 mt-1.5 min-h-0 flex-1 space-y-2.5 overflow-y-auto p-1'));

  const sharePage = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/app/share/[slug]/page.tsx'),
    'utf8'
  );
  assert.ok(sharePage.includes('thin-scroll -mx-1 my-2 flex-1 space-y-3 overflow-y-auto p-1 text-[12px]'));

  const exporters = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/src/lib/exporters.ts'),
    'utf8'
  );
  assert.ok(
    exporters.includes(
      '.tabs { display: flex; align-items: center; gap: 4px; overflow-x: auto; max-width: 44vw; padding: 4px; margin: -4px 0; scroll-padding-inline: 4px; scrollbar-width: none; }'
    )
  );
  assert.ok(exporters.includes('.tabs::-webkit-scrollbar { display: none; }'));
  assert.ok(exporters.includes('.tabs .btn { flex-shrink: 0; }'));
});

test('Audit helpers accurately catch 13px-root under-padding, nested arrow-function JSX, and all outer ring variants', () => {
  // 1. Under-padded p-0.5 / py-0.5 under 13px root computes to 1.625px (< 3px outline extent)
  const underPadded = resolvePaddingPx('<div className="overflow-y-auto px-1 py-0.5">', 13);
  assert.equal(underPadded.left, 3.25);
  assert.equal(underPadded.top, 1.625);
  assert.ok(Math.min(underPadded.top, underPadded.right, underPadded.bottom, underPadded.left) < 3);

  const safePadded = resolvePaddingPx('<div className="overflow-x-auto px-1 py-1">', 13);
  assert.ok(Math.min(safePadded.top, safePadded.right, safePadded.bottom, safePadded.left) >= 3);

  // 2. Nested <div> with arrow-function `=>` inside onClick must not truncate innerBody early
  const nestedArrowSample = `
    <div className="flex overflow-x-auto px-1 py-1">
      <div onClick={() => select(1)}>
        <span className="ring-1 ring-black/10">Tab</span>
      </div>
      <div onClick={() => select(2)}>
        <button className="ring">Second</button>
      </div>
    </div>
  `;
  const [nested] = findScrollableElements(nestedArrowSample);
  assert.ok(nested);
  assert.ok(nested.innerBody.includes('Second'), 'Scanner must keep balanced innerBody past nested => handlers');
  assert.equal(hasUninsetOuterRingClass(nested.innerBody), true);

  // 3. Outer ring detection covers bare `ring`, `ring-1`, `ring-4`, `ring-[1px]` while allowing focus-*:ring-* and ring-inset
  assert.equal(hasUninsetOuterRingClass('className="bg-white ring ring-black/10"'), true);
  assert.equal(hasUninsetOuterRingClass('className="bg-white ring-[1.5px] ring-black/10"'), true);
  assert.equal(hasUninsetOuterRingClass('className="bg-white ring-4 ring-black/10"'), true);
  assert.equal(hasUninsetOuterRingClass('className="bg-white focus-visible:ring-1 ring-inset"'), false);
  assert.equal(hasUninsetOuterRingClass('className="bg-white focus-visible:ring-2"'), false);
  assert.equal(hasUninsetOuterRingClass('className="bg-white ring-0"'), false);
});
