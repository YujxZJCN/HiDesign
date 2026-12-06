import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildSketchBackdropToken,
  dimensionsMatchSketchPreview,
  isSafeSketchPreviewDataUrl,
  parseSketchPreviewCacheEntry,
  readMatchingSketchPreview,
  SKETCH_PREVIEW_MAX_DATA_URL_LEN,
  SKETCH_PREVIEW_PREPAINT_SCRIPT,
  SKETCH_PREVIEW_STORAGE_KEY,
  SKETCH_PREVIEW_STYLE_ATTR,
  writeSketchPreviewCache,
} from '../apps/web/src/lib/sketchPreviewCache.ts';
import { resolveUserFromSessionToken } from '../packages/db/src/auth.ts';

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    clear() {
      map.clear();
    },
  };
}

const VALID_WEBP_URL = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
const VALID_PNG_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8BQDwAEgAF/pooBPQAAAABJRU5ErkJggg==';

test('sketchPreviewCache validates safe image data URLs, CSS-safe backdrop tokens, and viewport dimension tolerance', () => {
  assert.equal(isSafeSketchPreviewDataUrl(VALID_WEBP_URL), true);
  assert.equal(isSafeSketchPreviewDataUrl(VALID_PNG_URL), true);
  assert.equal(isSafeSketchPreviewDataUrl('data:image/jpeg;base64,' + 'A'.repeat(40)), true);

  // Reject unsafe MIME types, CSS breakouts, empty/short strings, and oversized blobs
  assert.equal(isSafeSketchPreviewDataUrl(''), false);
  assert.equal(isSafeSketchPreviewDataUrl(null), false);
  assert.equal(isSafeSketchPreviewDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), false);
  assert.equal(isSafeSketchPreviewDataUrl('javascript:alert(1)'), false);
  assert.equal(isSafeSketchPreviewDataUrl(`${VALID_WEBP_URL}");body{display:none}`), false);
  assert.equal(
    isSafeSketchPreviewDataUrl('data:image/webp;base64,' + 'A'.repeat(SKETCH_PREVIEW_MAX_DATA_URL_LEN)),
    false
  );

  // Backdrop token is deterministic, collision-resistant, and strictly safe for CSS selectors
  const tokA = buildSketchBackdropToken('proj-1', 'rev-1');
  const tokB = buildSketchBackdropToken('proj-1', 'rev-2');
  const tokMalicious = buildSketchBackdropToken('proj-"]{}<script>', 'rev-"quote');
  assert.equal(tokA, buildSketchBackdropToken('proj-1', 'rev-1'));
  assert.notEqual(tokA, tokB);
  assert.match(tokA, /^[a-z0-9_-]{4,64}$/i);
  assert.match(tokMalicious, /^[a-z0-9_-]{4,64}$/i);

  // Dimension tolerance allows <=4px subpixel jitter but rejects banner/resize/sidebar shifts
  assert.equal(dimensionsMatchSketchPreview(1012, 656, 1012, 656), true);
  assert.equal(dimensionsMatchSketchPreview(1012, 656, 1015, 653), true);
  assert.equal(dimensionsMatchSketchPreview(1012, 656, 1012, 616), false); // 40px drift banner change
  assert.equal(dimensionsMatchSketchPreview(1012, 656, 800, 656), false);
  assert.equal(dimensionsMatchSketchPreview(0, 656, 0, 656), false);
  assert.equal(dimensionsMatchSketchPreview(1012, Number.NaN, 1012, 656), false);
});

test('sketchPreviewCache read/write enforces projectId, revision, dimensions, and graceful storage errors', () => {
  const store = makeMemoryStorage();

  const ok = writeSketchPreviewCache(
    {
      projectId: 'proj-123',
      rev: 'proj-123:221938:37a4a1a2',
      w: 1012,
      h: 656,
      bg: '#fbf6ec',
      dataUrl: VALID_WEBP_URL,
    },
    store
  );
  assert.equal(ok, true);

  // Exact hit
  const hit = readMatchingSketchPreview(
    'proj-123',
    'proj-123:221938:37a4a1a2',
    { width: 1012.4, height: 655.6 },
    store
  );
  assert.ok(hit);
  assert.equal(hit.dataUrl, VALID_WEBP_URL);

  // Stale revision, wrong project, or resized viewport must cleanly miss
  assert.equal(
    readMatchingSketchPreview('proj-123', 'proj-123:999:stale', { width: 1012, height: 656 }, store),
    null
  );
  assert.equal(
    readMatchingSketchPreview('proj-other', 'proj-123:221938:37a4a1a2', { width: 1012, height: 656 }, store),
    null
  );
  assert.equal(
    readMatchingSketchPreview('proj-123', 'proj-123:221938:37a4a1a2', { width: 1012, height: 708 }, store),
    null
  );

  // Malicious or corrupted entries are rejected
  assert.equal(parseSketchPreviewCacheEntry('{not-json'), null);
  assert.equal(
    writeSketchPreviewCache(
      {
        projectId: 'proj-123',
        rev: 'rev-1',
        w: 1012,
        h: 656,
        bg: '#ffffff',
        dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      },
      store
    ),
    false
  );

  // Throwing sessionStorage (Safari private mode / quota exceeded) never throws
  const brokenStorage = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('QuotaExceededError');
    },
  };
  assert.equal(
    writeSketchPreviewCache(
      {
        projectId: 'proj-123',
        rev: 'rev-1',
        w: 1012,
        h: 656,
        bg: '#ffffff',
        dataUrl: VALID_WEBP_URL,
      },
      brokenStorage
    ),
    false
  );
  assert.equal(
    readMatchingSketchPreview('proj-123', 'rev-1', { width: 1012, height: 656 }, brokenStorage),
    null
  );
});

test('SKETCH_PREVIEW_PREPAINT_SCRIPT parses cleanly and injects preview CSS only on exact match', () => {
  // Verify syntactically valid JS
  const runner = new Function('window', 'document', SKETCH_PREVIEW_PREPAINT_SCRIPT);

  const runWithMockDom = (opts: {
    pid: string;
    rev: string;
    tok: string;
    rectW: number;
    rectH: number;
    cachedEntry: unknown;
  }) => {
    const store = makeMemoryStorage();
    if (opts.cachedEntry !== undefined) {
      store.setItem(SKETCH_PREVIEW_STORAGE_KEY, JSON.stringify(opts.cachedEntry));
    }
    const styles: Array<{ attrs: Record<string, string>; textContent: string }> = [];
    const mockDoc = {
      querySelector(sel: string) {
        if (sel !== '[data-hidesign-sketch-backdrop="true"]') return null;
        return {
          getAttribute(name: string) {
            if (name === 'data-sketch-project-id') return opts.pid;
            if (name === 'data-sketch-rev') return opts.rev;
            if (name === 'data-sketch-token') return opts.tok;
            return null;
          },
          getBoundingClientRect() {
            return { width: opts.rectW, height: opts.rectH };
          },
        };
      },
      createElement() {
        return {
          attrs: {} as Record<string, string>,
          textContent: '',
          setAttribute(k: string, v: string) {
            this.attrs[k] = v;
          },
        };
      },
      head: {
        querySelector() {
          return styles.find((s) => s.attrs[SKETCH_PREVIEW_STYLE_ATTR] === '1') || null;
        },
        appendChild(node: { attrs: Record<string, string>; textContent: string }) {
          styles.push(node);
        },
      },
    };
    runner({ sessionStorage: store }, mockDoc);
    return styles;
  };

  const tok = buildSketchBackdropToken('proj-1', 'rev-a');
  const injected = runWithMockDom({
    pid: 'proj-1',
    rev: 'rev-a',
    tok,
    rectW: 1012,
    rectH: 656,
    cachedEntry: {
      projectId: 'proj-1',
      rev: 'rev-a',
      w: 1012,
      h: 656,
      bg: '#fbf6ec',
      dataUrl: VALID_WEBP_URL,
    },
  });
  assert.equal(injected.length, 1);
  assert.ok(injected[0].textContent.includes(tok));
  assert.ok(injected[0].textContent.includes(VALID_WEBP_URL));

  // Mismatched dimensions (e.g. window resized or banner toggled) -> no style injected
  const mismatchHeight = runWithMockDom({
    pid: 'proj-1',
    rev: 'rev-a',
    tok,
    rectW: 1012,
    rectH: 708,
    cachedEntry: {
      projectId: 'proj-1',
      rev: 'rev-a',
      w: 1012,
      h: 656,
      bg: '#fbf6ec',
      dataUrl: VALID_WEBP_URL,
    },
  });
  assert.equal(mismatchHeight.length, 0);

  // Unsafe token or malicious data URL -> no style injected
  const badUrl = runWithMockDom({
    pid: 'proj-1',
    rev: 'rev-a',
    tok,
    rectW: 1012,
    rectH: 656,
    cachedEntry: {
      projectId: 'proj-1',
      rev: 'rev-a',
      w: 1012,
      h: 656,
      bg: '#fbf6ec',
      dataUrl: `${VALID_WEBP_URL}");*{color:red}`,
    },
  });
  assert.equal(badUrl.length, 0);
});

test('resolveUserFromSessionToken respects HIDESIGN_REQUIRE_AUTH for Server Component bootstrap', async () => {
  const prev = process.env.HIDESIGN_REQUIRE_AUTH;
  try {
    delete process.env.HIDESIGN_REQUIRE_AUTH;
    const guest = await resolveUserFromSessionToken(undefined);
    assert.ok(guest && guest.isGuest === true && guest.workspaceId === 'ws-demo');

    process.env.HIDESIGN_REQUIRE_AUTH = 'true';
    const anon = await resolveUserFromSessionToken(undefined);
    assert.equal(anon, null);
  } finally {
    if (prev === undefined) delete process.env.HIDESIGN_REQUIRE_AUTH;
    else process.env.HIDESIGN_REQUIRE_AUTH = prev;
  }
});

test('Project deep-link SSR bootstrap, SketchCanvasHost shell, and post-layout pre-paint scripts eliminate multi-flash refresh contracts', async () => {
  const root = process.cwd();
  const [pageSrc, appSrc, workspaceSrc, hostSrc, chatSrc, canvasSrc] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/app/p/[id]/page.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/SketchCanvasHost.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectChatPane.tsx'), 'utf8'),
    fs.readFile(
      path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'),
      'utf8'
    ),
  ]);

  // 1. /p/[id]/page.tsx SSR-bootstraps project + auth + vault + catalog dynamically
  assert.match(pageSrc, /export const dynamic = 'force-dynamic';/);
  assert.match(pageSrc, /loadProjectPageBootstrap\(/);
  assert.match(pageSrc, /initialBootstrap=\{initialBootstrap\}/);

  // 2. ProjectRightWorkspace loads Excalidraw CSS upfront and uses prop-aware SketchCanvasHost (no "正在加载草图画布..." flash)
  assert.match(workspaceSrc, /import '@excalidraw\/excalidraw\/index\.css';/);
  assert.match(workspaceSrc, /<SketchCanvasHost\b/);
  assert.doesNotMatch(workspaceSrc, /正在加载草图画布/);

  // 3. SketchCanvasHost keeps clientHydrated hydration guard + semantic stamp bar + preview cache bridge
  assert.match(hostSrc, /clientHydrated/);
  assert.match(hostSrc, /countSemanticSketchElementsFromArray/);
  assert.match(hostSrc, /data-hidesign-top-region="sketch-stamp-bar"/);
  assert.match(hostSrc, /data-hidesign-sketch-backdrop="true"/);
  assert.match(hostSrc, /clearSketchPreviewStyle/);

  // 4. OpenDesignApp places combined pre-paint script AFTER ProjectRightWorkspace so full flex geometry is settled before measurement
  const rightWsIdx = appSrc.indexOf('<ProjectRightWorkspace');
  const prepaintIdx = appSrc.indexOf('SKETCH_PREVIEW_PREPAINT_SCRIPT');
  const scriptTagIdx = appSrc.lastIndexOf('SKETCH_PREVIEW_PREPAINT_SCRIPT');
  assert.ok(
    rightWsIdx !== -1 && prepaintIdx !== -1 && scriptTagIdx > rightWsIdx,
    'combined pre-paint script must appear after ProjectRightWorkspace so composer & bottom dock heights are final'
  );
  assert.match(appSrc, /locallyMutatedProjectIdsRef/);
  assert.match(appSrc, /backgroundProjectSyncOnly/);
  assert.match(appSrc, /preloadSketchCanvasModule\(\)/);

  // 5. ProjectChatPane snaps scroll bottom before paint via layout effect without smooth-scrolling on initial mount
  assert.match(chatSrc, /data-hidesign-chat-scroll="true"/);
  assert.match(chatSrc, /useIsomorphicLayoutEffect/);
  assert.match(chatSrc, /lastScrolledProjectIdRef/);

  // 6. HiDesignSketchCanvas exposes backdrop slot and fitted-canvas capture guarded against user pan/zoom/edits
  assert.match(canvasSrc, /data-hidesign-sketch-backdrop="true"/);
  assert.match(canvasSrc, /backdropRevision/);
  assert.match(canvasSrc, /onFittedCanvasReady/);
  assert.match(canvasSrc, /onViewportReadyChange/);
  assert.match(canvasSrc, /userEditedSinceFitRef/);

  // 7. Hydration-invariant preview key + background sync semantic sketch parity prevent raw-skeleton cache misses & double hydration
  assert.match(workspaceSrc, /sketchPreviewRevision/);
  assert.match(workspaceSrc, /previewRevision=\{sketchPreviewRevision\}/);
  assert.match(hostSrc, /effectivePreviewRev/);
  assert.match(
    appSrc,
    /computeSketchContentRev\(existing\.sketchSceneJson\)\s*===\s*\n\s*computeSketchContentRev\(normalizedServer\.sketchSceneJson\)/
  );
});
