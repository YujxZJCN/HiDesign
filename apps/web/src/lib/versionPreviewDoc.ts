import {
  buildExplicitTweaksCss,
  buildExplicitTweaksVars,
  getHtmlThemeAttributes,
  MANAGED_PREVIEW_TOKEN_KEYS,
  normalizePrototypeViewState,
  type DesignTweaks,
  type PrototypeViewState,
  type ThemePolarity,
  type UiLocale,
} from '@hidesign/shared';
import {
  buildHiDesignAssetsRuntimeJs,
  buildOpaqueOriginBrowserApiShimsJs,
  buildPrototypeSandboxCspMetaTag,
  buildRuntimeDynamicWebFontLoaderJs,
  compilePrototypeResourceMarkup,
  hasInitialWebFontsToAwait,
  HIDESIGN_FONT_GATE_CSS,
  hoistCssImportsInHtmlStyles,
  hoistCssImportsInStyleText,
  resolveAutoGoogleFontLinkTag,
  resolveAutoGoogleFontResolution,
  resolveSynchronousWebFontHeadBlock,
  rewriteHtmlScriptsForSandboxLocation,
  stripPreInlinedCssImportsInHtmlStyles,
  stripPreInlinedCssImportsInStyleText,
  type PreInlinedResourceEntry,
} from '@hidesign/open-design-kit/preview-runtime';

export interface VersionPreviewOptions {
  viewState?: PrototypeViewState;
  themePolarity?: ThemePolarity;
  filePath?: string;
  query?: string;
  hash?: string;
  initialStore?: Record<string, unknown>;
  locale?: UiLocale;
  allowExternalAssets?: boolean;
  parentOrigin?: string;
  resourceLock?: Record<string, string>;
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function escapeVersionCssStyleClose(css: string): string {
  return css.replace(/<\/(style)/gi, '<\\/$1');
}

const VDIFF_RAW_OR_COMMENT_RE =
  /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<textarea\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/textarea\s*>|$)|<title\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/title\s*>|$)/gi;

const VDIFF_ATTR_TOKEN_RE = /(\s*)([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

interface VdiffHtmlSegment {
  text: string;
  isRaw: boolean;
  start: number;
  end: number;
}

function splitVdiffRawBlocks(html: string): VdiffHtmlSegment[] {
  const segments: VdiffHtmlSegment[] = [];
  VDIFF_RAW_OR_COMMENT_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = VDIFF_RAW_OR_COMMENT_RE.exec(html)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        text: html.slice(lastIndex, match.index),
        isRaw: false,
        start: lastIndex,
        end: match.index,
      });
    }
    const end = match.index + match[0].length;
    segments.push({ text: match[0], isRaw: true, start: match.index, end });
    lastIndex = end;
    if (match[0].length === 0) VDIFF_RAW_OR_COMMENT_RE.lastIndex += 1;
  }
  if (lastIndex < html.length) {
    segments.push({
      text: html.slice(lastIndex),
      isRaw: false,
      start: lastIndex,
      end: html.length,
    });
  }
  return segments;
}

function findFirstVdiffTagOutsideRaw(
  html: string,
  pattern: RegExp
): { start: number; end: number; match: RegExpExecArray } | null {
  const re = new RegExp(pattern.source, pattern.flags.replace(/g/g, ''));
  for (const seg of splitVdiffRawBlocks(html)) {
    if (seg.isRaw) continue;
    const m = re.exec(seg.text);
    if (m) {
      return { start: seg.start + m.index, end: seg.start + m.index + m[0].length, match: m };
    }
  }
  return null;
}

function findLastVdiffTagOutsideRaw(
  html: string,
  pattern: RegExp
): { start: number; end: number; text: string } | null {
  const re = new RegExp(pattern.source, `${pattern.flags.replace(/g/g, '')}g`);
  let found: { start: number; end: number; text: string } | null = null;
  for (const seg of splitVdiffRawBlocks(html)) {
    if (seg.isRaw) continue;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(seg.text)) !== null) {
      found = { start: seg.start + m.index, end: seg.start + m.index + m[0].length, text: m[0] };
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  return found;
}

function isVdiffMetaRefreshAttrs(attrs: string): boolean {
  VDIFF_ATTR_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = VDIFF_ATTR_TOKEN_RE.exec(attrs)) !== null) {
    if (m[2].toLowerCase() === 'http-equiv') {
      const val = (m[3] ?? m[4] ?? m[5] ?? '').trim().toLowerCase();
      if (val === 'refresh') return true;
    }
  }
  return false;
}

export function makeExternalFontLinksNonBlocking(html: string): string {
  return html.replace(/<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi, (full, attrs: string) => {
    if (!/\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet\b)/i.test(attrs)) return full;
    if (
      !/\bhref\s*=\s*["']?https?:\/\/(?:fonts\.googleapis\.com|fonts\.bunny\.net|use\.typekit\.net|fonts\.font\.im)\b/i.test(
        attrs
      )
    ) {
      return full;
    }
    if (/\b(?:media|onload)\s*=/i.test(attrs)) return full;
    const trimmed = attrs.replace(/\s*\/\s*$/, '');
    const selfClosing = /\/\s*$/.test(attrs) ? ' /' : '';
    return `<link${trimmed} media="print" onload="this.media='all'"${selfClosing}>`;
  });
}

export function upgradeExternalFontLinksOutsideRawHtml(
  html: string,
  opts: {
    inlinedHrefs?: ReadonlySet<string>;
    requireCorsForAliases?: boolean;
  }
): string {
  const hasInlined = Boolean(opts.inlinedHrefs && opts.inlinedHrefs.size > 0);
  const needCors = Boolean(opts.requireCorsForAliases);
  if (!hasInlined && !needCors) return html;
  return splitVdiffRawBlocks(html)
    .map((seg) => {
      if (seg.isRaw) return seg.text;
      return seg.text.replace(/<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi, (full, attrs: string) => {
        if (!/\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet\b)/i.test(attrs)) return full;
        if (
          !/\bhref\s*=\s*["']?https?:\/\/(?:fonts\.googleapis\.com|fonts\.bunny\.net|use\.typekit\.net|fonts\.font\.im)\b/i.test(
            attrs
          )
        ) {
          return full;
        }
        const trimmed = attrs.replace(/\s*\/\s*$/, '');
        const selfClosing = /\/\s*$/.test(attrs) ? ' /' : '';
        const corsAttr = /\bcrossorigin\b/i.test(trimmed) ? '' : ' crossorigin="anonymous"';
        if (hasInlined && opts.inlinedHrefs) {
          const hm = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(trimmed);
          const decodedHref = (hm?.[1] || hm?.[2] || '').replace(/&amp;/gi, '&').trim();
          if (decodedHref && opts.inlinedHrefs.has(decodedHref)) {
            const cleaned = trimmed
              .replace(/\s+onload\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
              .replace(/\s+onerror\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
              .replace(/\s+media\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
            return `<link${cleaned}${corsAttr} data-hd-font-inlined="1" media="print"${selfClosing}>`;
          }
        }
        if (needCors && corsAttr) {
          const mediaMatch = /\bmedia\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(trimmed);
          const mediaVal = (mediaMatch?.[1] ?? mediaMatch?.[2] ?? mediaMatch?.[3] ?? '')
            .trim()
            .toLowerCase();
          if (!mediaVal || mediaVal === 'all' || (mediaVal === 'print' && /\bonload\s*=/i.test(trimmed))) {
            return `<link${trimmed}${corsAttr}${selfClosing}>`;
          }
        }
        return full;
      });
    })
    .join('');
}

function sanitizeVersionMarkupOutsideRaw(html: string): string {
  return splitVdiffRawBlocks(html)
    .map((seg) => {
      if (seg.isRaw) return seg.text;
      return makeExternalFontLinksNonBlocking(
        seg.text
          .replace(/<base\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi, '')
          .replace(/<meta\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi, (full, attrs: string) =>
            isVdiffMetaRefreshAttrs(attrs) ? '' : full
          )
      );
    })
    .join('');
}

function hasNativeVersionStateInMarkup(html: string, stateMode: PrototypeViewState): boolean {
  if (stateMode === 'populated') return true;
  if (/__HIDESIGN_SET_STATE__/.test(html)) return true;
  const re = new RegExp(
    `\\bdata-hidesign-state-view\\s*=\\s*(?:"${stateMode}"|'${stateMode}'|${stateMode}\\b)`,
    'i'
  );
  for (const seg of splitVdiffRawBlocks(html)) {
    if (!seg.isRaw && re.test(seg.text)) return true;
  }
  return false;
}

/**
 * Wraps a historical or live prototype HTML document with base Design System fallback tokens,
 * explicit user tweaks, orthogonal view-state & theme-polarity preview controls, sandbox-safe
 * multi-page `HiDesignNav` / `HiDesignStore` shims, navigation/form guards, and a read-only
 * scroll-sync bridge supporting both document scrolling and inner scrollable panes.
 */
export function buildVersionPreviewSrcDoc(
  html: string,
  tokensCss: string,
  tweaks: DesignTweaks,
  slotId: string,
  options?: VersionPreviewOptions
): string {
  const source = html || '';
  if (!source.trim()) return '';

  const initialViewState = normalizePrototypeViewState(options?.viewState);
  const overridePolarity = options?.themePolarity;
  const activeFilePath = options?.filePath || 'index.html';

  // Strip navigation-hijacking tags, rewrite legacy window.location / location.search references safely,
  // hoist misplaced CSS @import rules, compile res:// placeholders, and prevent slow external font CDNs from blocking render or shim init
  const prelimTheme = getHtmlThemeAttributes(tweaks, tokensCss, overridePolarity);
  let doc = compilePrototypeResourceMarkup(
    hoistCssImportsInHtmlStyles(
      rewriteHtmlScriptsForSandboxLocation(sanitizeVersionMarkupOutsideRaw(source))
    ),
    {
      renderProfile: 'live',
      effectiveTheme: prelimTheme.effectivePolarity,
      resourceInlineMap: options?.resourceInlineMap,
      resourceLock: options?.resourceLock,
    }
  );
  const initialStateIsNative = hasNativeVersionStateInMarkup(doc, initialViewState);

  // Capture the snapshot's own initial <html data-theme / data-mode / class="...dark...">
  // before any Version Studio override so switching back to `auto` restores it faithfully.
  const htmlOpenMatch = findFirstVdiffTagOutsideRaw(doc, /<html\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/i);
  const rawHtmlAttrs = htmlOpenMatch ? htmlOpenMatch.match[1] || '' : '';
  const origThemeMatch = rawHtmlAttrs.match(/\bdata-theme\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const origThemeAttr = (origThemeMatch?.[1] ?? origThemeMatch?.[2] ?? '').trim();
  const origModeMatch = rawHtmlAttrs.match(/\bdata-mode\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const origModeAttr = (origModeMatch?.[1] ?? origModeMatch?.[2] ?? '').trim();
  const origClassMatch = rawHtmlAttrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const origHasDarkClass = /\bdark\b/.test(origClassMatch?.[1] ?? origClassMatch?.[2] ?? '');

  // Sync <html> view-state & theme polarity attributes so native dark/light rules, Tailwind dark:*,
  // and declarative state views match the requested Version Studio preview state from first paint.
  const themeAttrs = getHtmlThemeAttributes(tweaks, tokensCss, overridePolarity);
  if (htmlOpenMatch) {
    let nextAttrs = rawHtmlAttrs
      .replace(/\sdata-hidesign-state\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replace(/\sdata-hidesign-state-native\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
    nextAttrs += ` data-hidesign-state="${initialViewState}" data-hidesign-state-native="${initialStateIsNative ? 'true' : 'false'}"`;
    const ensureDark = (raw: string): string => {
      if (/\bclass\s*=\s*"([^"]*)"/i.test(raw)) {
        return raw.replace(/\bclass\s*=\s*"([^"]*)"/i, (_cm, cls: string) =>
          /\bdark\b/.test(cls) ? `class="${cls}"` : `class="${cls} dark"`
        );
      }
      if (/\bclass\s*=\s*'([^']*)'/i.test(raw)) {
        return raw.replace(/\bclass\s*=\s*'([^']*)'/i, (_cm, cls: string) =>
          /\bdark\b/.test(cls) ? `class='${cls}'` : `class='${cls} dark'`
        );
      }
      return `${raw} class="dark"`;
    };
    if (themeAttrs.isOverridingPolarity) {
      const p = themeAttrs.effectivePolarity;
      nextAttrs = nextAttrs
        .replace(/\sdata-theme\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
        .replace(/\sdata-mode\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
      nextAttrs += ` data-theme="${p}" data-mode="${p}"`;
      if (p === 'dark') {
        nextAttrs = ensureDark(nextAttrs);
      } else {
        nextAttrs = nextAttrs.replace(/\bclass\s*=\s*(["'])([^"']*)\1/i, (_cm, q: string, cls: string) => {
          const cleaned = cls
            .split(/\s+/)
            .filter((c) => c && c !== 'dark')
            .join(' ');
          return `class=${q}${cleaned}${q}`;
        });
      }
    } else if (themeAttrs.hasDarkClass) {
      nextAttrs = ensureDark(nextAttrs);
    }
    doc = `${doc.slice(0, htmlOpenMatch.start)}<html${nextAttrs}>${doc.slice(htmlOpenMatch.end)}`;
  }

  // Prepend strict sandbox CSP + base Design System tokens + aliases BEFORE the snapshot's own <style> so
  // historical :root palette/theme/radius edits remain visually faithful.
  const cspMetaTag = buildPrototypeSandboxCspMetaTag({
    allowExternalAssets: options?.allowExternalAssets,
  });

  // Append explicit user tweaks & 4-state declarative/fallback CSS AFTER the snapshot's own <style>
  // (matching live Preview runtime `inject.ts`) so state visibility & polarity rules reliably win.
  const stateOverlayStyleBlock = `<style id="hidesign-version-state-css">
[data-hidesign-state-view][hidden] {
  display: none !important;
}
html:not([data-hidesign-state]) :has(> [data-hidesign-state-view="populated"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
html:not([data-hidesign-state]) :not([data-hidesign-state-view]):not(:has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="populated"][hidden])) > :not(:has(> [data-hidesign-state-view="populated"])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
html:not([data-hidesign-state]):not(:has(> [data-hidesign-state-view="populated"][hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
html[data-hidesign-state="populated"] :has(> [data-hidesign-state-view="populated"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
html[data-hidesign-state="populated"] :not([data-hidesign-state-view]):not(:has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="populated"][hidden])) > :not(:has(> [data-hidesign-state-view="populated"])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
html[data-hidesign-state="populated"]:not(:has(> [data-hidesign-state-view="populated"][hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="populated"]),
html[data-hidesign-state="empty"][data-hidesign-state-native="true"] :has(> [data-hidesign-state-view="empty"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="empty"]),
html[data-hidesign-state="empty"][data-hidesign-state-native="true"] :not([data-hidesign-state-view]):has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="empty"]:not([hidden])) > :not([data-hidesign-state-view]) > [data-hidesign-state-view]:not([data-hidesign-state-view="empty"]),
html[data-hidesign-state="loading"][data-hidesign-state-native="true"] :has(> [data-hidesign-state-view="loading"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="loading"]),
html[data-hidesign-state="loading"][data-hidesign-state-native="true"] :not([data-hidesign-state-view]):has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="loading"]:not([hidden])) > :not([data-hidesign-state-view]) > [data-hidesign-state-view]:not([data-hidesign-state-view="loading"]),
html[data-hidesign-state="error"][data-hidesign-state-native="true"] :has(> [data-hidesign-state-view="error"]:not([hidden])) > [data-hidesign-state-view]:not([data-hidesign-state-view="error"]),
html[data-hidesign-state="error"][data-hidesign-state-native="true"] :not([data-hidesign-state-view]):has(> :not([data-hidesign-state-view]) > [data-hidesign-state-view="error"]:not([hidden])) > :not([data-hidesign-state-view]) > [data-hidesign-state-view]:not([data-hidesign-state-view="error"]),
html[data-hidesign-state="empty"][data-hidesign-state-native="false"] [data-hidesign-state-view],
html[data-hidesign-state="loading"][data-hidesign-state-native="false"] [data-hidesign-state-view],
html[data-hidesign-state="error"][data-hidesign-state-native="false"] [data-hidesign-state-view],
html[data-hidesign-state="empty"][data-hidesign-state-native="false"] [data-hidesign-main],
html[data-hidesign-state="loading"][data-hidesign-state-native="false"] [data-hidesign-main],
html[data-hidesign-state="error"][data-hidesign-state-native="false"] [data-hidesign-main] {
  display: none !important;
}
html[data-theme="dark"] { color-scheme: dark; }
html[data-theme="light"] { color-scheme: light; }
#hidesign-version-state-overlay {
  display: none;
  box-sizing: border-box;
  width: min(100%, 540px);
  align-self: flex-start;
  flex: 0 1 540px;
  margin: 44px auto;
  padding: 32px 26px;
  border-radius: var(--radius-lg, var(--radius, 12px));
  background: var(--surface, #ffffff);
  color: var(--fg, var(--ink, #18181b));
  border: 1px solid var(--border, rgba(24, 24, 27, 0.12));
  box-shadow: var(--elev-raised, 0 1px 2px rgba(0, 0, 0, 0.05));
  font-family: var(--font-body, "PingFang SC", "Noto Sans SC", system-ui, -apple-system, sans-serif);
}
html[data-hidesign-state="empty"][data-hidesign-state-native="false"] #hidesign-version-state-overlay,
html[data-hidesign-state="loading"][data-hidesign-state-native="false"] #hidesign-version-state-overlay,
html[data-hidesign-state="error"][data-hidesign-state-native="false"] #hidesign-version-state-overlay {
  display: block !important;
}
@keyframes hidesign-vdiff-shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
.hidesign-vdiff-skel {
  border-radius: var(--radius-sm, 6px);
  background: linear-gradient(90deg, var(--surface-subtle, rgba(128,128,128,0.1)) 25%, var(--border-soft, rgba(128,128,128,0.22)) 50%, var(--surface-subtle, rgba(128,128,128,0.1)) 75%);
  background-size: 200% 100%;
  animation: hidesign-vdiff-shimmer 1.6s ease-in-out infinite;
}
@media (prefers-reduced-motion: reduce) {
  .hidesign-vdiff-skel { animation: none; }
}
</style>`;
  const initialCssVars = buildExplicitTweaksVars(tweaks, tokensCss, overridePolarity);
  const explicitTweaksCss = escapeVersionCssStyleClose(
    buildExplicitTweaksCss(tweaks, tokensCss, overridePolarity)
  );
  const tweaksBlock = explicitTweaksCss
    ? `<style id="hidesign-version-tweaks">\n${explicitTweaksCss}\n</style>`
    : '';
  const autoFontResolution = resolveAutoGoogleFontResolution(doc, [
    explicitTweaksCss,
    tokensCss || '',
  ]);
  const vdiffStoreSample =
    options?.initialStore && Object.keys(options.initialStore).length > 0
      ? JSON.stringify(options.initialStore)
      : '';
  const syncWebFonts = resolveSynchronousWebFontHeadBlock({
    html: doc,
    extraCssList: [explicitTweaksCss, tokensCss || ''],
    extraSampleText: vdiffStoreSample,
    autoResolution: autoFontResolution,
  });
  if (syncWebFonts?.inlinedHrefs.size || autoFontResolution.aliases.length > 0) {
    doc = upgradeExternalFontLinksOutsideRawHtml(doc, {
      inlinedHrefs: syncWebFonts?.inlinedHrefs,
      requireCorsForAliases: autoFontResolution.aliases.length > 0,
    });
  }
  if (syncWebFonts?.inlinedHrefs.size) {
    doc = stripPreInlinedCssImportsInHtmlStyles(doc, syncWebFonts.inlinedHrefs);
  }
  const autoWebFontLink = resolveAutoGoogleFontLinkTag(
    doc,
    [explicitTweaksCss, tokensCss || ''],
    {
      preInlined: Boolean(
        autoFontResolution.href && syncWebFonts?.inlinedHrefs.has(autoFontResolution.href)
      ),
      preResolved: autoFontResolution,
    }
  );
  const shouldAwaitInitialFonts = hasInitialWebFontsToAwait(
    doc,
    [explicitTweaksCss, tokensCss || ''],
    autoWebFontLink
  );
  const safeVersionTokensCss = stripPreInlinedCssImportsInStyleText(
    hoistCssImportsInStyleText(escapeVersionCssStyleClose(tokensCss || '')),
    syncWebFonts?.inlinedHrefs
  );
  const versionAssetsBridgeTag = `<script data-hidesign-vdiff-assets-bridge id="hidesign-assets-bridge">\n${buildHiDesignAssetsRuntimeJs({
    renderProfile: 'live',
    parentOrigin: options?.parentOrigin,
    resourceLock: options?.resourceLock,
    resourceInlineMap: options?.resourceInlineMap,
  })}\n</script>`;
  const baseTokensBlock = [
    cspMetaTag,
    autoWebFontLink,
    syncWebFonts?.styleTagsHtml || '',
    `<style id="hidesign-version-tokens">\n${safeVersionTokensCss}\n:root { --ink: var(--fg, #141413); --radius: var(--radius-md, 6px); --font: var(--font-body); --font-sans: var(--font-body); --font-heading: var(--font-display); --mono: var(--font-mono); }\n${HIDESIGN_FONT_GATE_CSS}\n</style>`,
    versionAssetsBridgeTag,
  ]
    .filter(Boolean)
    .join('\n');

  const safeSlot = safeInlineJson(slotId);
  const safeFilePath = safeInlineJson(activeFilePath);
  const safeInitialQuery = safeInlineJson(options?.query || '');
  const safeInitialHash = safeInlineJson(options?.hash || '');
  const safeInitialStore = safeInlineJson(options?.initialStore || {});
  const safeInitialState = safeInlineJson(initialViewState);
  const safeInitialLocale = safeInlineJson(options?.locale === 'en' ? 'en' : 'zh');
  const safeOrigTheme = safeInlineJson(origThemeAttr);
  const safeOrigMode = safeInlineJson(origModeAttr);
  const safeOrigDark = origHasDarkClass ? 'true' : 'false';
  const safeManagedKeys = safeInlineJson(MANAGED_PREVIEW_TOKEN_KEYS);
  const safeInitialCssVars = safeInlineJson(initialCssVars);
  const resolvedParentOrigin =
    typeof options?.parentOrigin === 'string' &&
    options.parentOrigin.trim() &&
    options.parentOrigin.trim() !== 'null'
      ? options.parentOrigin.trim()
      : '*';
  const safeParentOrigin = safeInlineJson(resolvedParentOrigin);

  // Pre-body runtime stub ensures snapshots calling window.HiDesignNav / window.HiDesignStore /
  // localStorage / sessionStorage / document.cookie / history.replaceState on initial parse/execution
  // never throw ReferenceError or SecurityError inside Version Studio's null-origin sandbox.
  const preBodyRuntimeStub = `<script data-hidesign-vdiff-runtime-stub>
(function(){
  var SLOT = ${safeSlot};
  var PARENT_ORIGIN = ${safeParentOrigin};
  var navState = { screen: ${safeFilePath}, query: ${safeInitialQuery}, hash: ${safeInitialHash} };
  var memStore = Object.assign({}, ${safeInitialStore} || {});
  var listeners = [];
  var LS_PREFIX = '__hd_ls__:';
  var SS_PREFIX = '__hd_ss__:';

  function postVdiffToParent(payload){
    if (!window.parent || window.parent === window || typeof window.parent.postMessage !== 'function') return;
    if (PARENT_ORIGIN && PARENT_ORIGIN !== '*' && PARENT_ORIGIN !== 'null') {
      try { window.parent.postMessage(payload, PARENT_ORIGIN); return; } catch(e){}
    }
    try { window.parent.postMessage(payload, '*'); } catch(e){}
  }

  function isInternalStorageKey(k){
    return typeof k === 'string' && (k.indexOf(LS_PREFIX) === 0 || k.indexOf(SS_PREFIX) === 0);
  }
  function postStoreChange(payload){
    if (SLOT !== 'preview') return;
    postVdiffToParent(payload);
  }

  try {
    window.alert = function(){};
    window.confirm = function(){ return false; };
    window.prompt = function(){ return null; };
    if (window.history && !window.history.__hdGuarded) {
      var hp = history.pushState, hr = history.replaceState;
      if (hp) history.pushState = function(){ try { return hp.apply(history, arguments); } catch(e){} };
      if (hr) history.replaceState = function(){ try { return hr.apply(history, arguments); } catch(e){} };
      history.back = function(){ if (window.HiDesignNav && typeof window.HiDesignNav.back === 'function') window.HiDesignNav.back(); };
      history.forward = function(){ if (window.HiDesignNav && typeof window.HiDesignNav.forward === 'function') window.HiDesignNav.forward(); };
      history.go = function(delta){
        var d = arguments.length === 0 || delta === undefined ? 0 : Number(delta);
        if (!isFinite(d) || d === 0) {
          if (window.__hdLocationProxy && typeof window.__hdLocationProxy.reload === 'function') window.__hdLocationProxy.reload();
          return;
        }
        if (d < 0) {
          if (window.HiDesignNav && typeof window.HiDesignNav.back === 'function') window.HiDesignNav.back();
        } else if (window.HiDesignNav && typeof window.HiDesignNav.forward === 'function') {
          window.HiDesignNav.forward();
        }
      };
      try { window.history.__hdGuarded = true; } catch(_){}
    }
    function makeMemStorage(prefix){
      var map = Object.create(null);
      var initKeys = Object.keys(memStore);
      for (var i = 0; i < initKeys.length; i++) {
        var ik = initKeys[i];
        if (ik.indexOf(prefix) === 0 && memStore[ik] !== undefined && memStore[ik] !== null) {
          map[ik.slice(prefix.length)] = String(memStore[ik]);
        }
      }
      return {
        getItem: function(k){ k = String(k); return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
        setItem: function(k, v){
          var sk = String(k), sv = String(v);
          map[sk] = sv;
          memStore[prefix + sk] = sv;
          postStoreChange({ type: 'HIDESIGN_VDIFF_STORE_SET', slot: SLOT, key: prefix + sk, value: sv });
        },
        removeItem: function(k){
          var sk = String(k);
          delete map[sk];
          delete memStore[prefix + sk];
          postStoreChange({ type: 'HIDESIGN_VDIFF_STORE_SET', slot: SLOT, key: prefix + sk, value: undefined });
        },
        clear: function(){
          var old = Object.keys(map);
          map = Object.create(null);
          for (var j = 0; j < old.length; j++) {
            var fk = prefix + old[j];
            delete memStore[fk];
            postStoreChange({ type: 'HIDESIGN_VDIFF_STORE_SET', slot: SLOT, key: fk, value: undefined });
          }
        },
        key: function(i){ var ks = Object.keys(map); return (i >= 0 && i < ks.length) ? ks[i] : null; },
        get length(){ return Object.keys(map).length; }
      };
    }
    [['localStorage', LS_PREFIX], ['sessionStorage', SS_PREFIX]].forEach(function(pair){
      var prop = pair[0], pfx = pair[1], ok = false;
      try { var s = window[prop]; if (s) { s.getItem('__hd_vdiff_probe__'); ok = true; } } catch(e){ ok = false; }
      if (!ok) {
        try { Object.defineProperty(window, prop, { configurable: true, enumerable: true, value: makeMemStorage(pfx) }); } catch(_){}
      }
    });
    try { void document.cookie; } catch(e) {
      try {
        var memCookies = Object.create(null);
        Object.defineProperty(document, 'cookie', {
          configurable: true,
          get: function(){ return Object.keys(memCookies).map(function(k){ return memCookies[k]; }).join('; '); },
          set: function(v){
            var rawCookie = String(v || '');
            var pair = (rawCookie.split(';')[0] || '').trim();
            if (!pair) return;
            var eq = pair.indexOf('=');
            var key = eq >= 0 ? pair.slice(0, eq).trim() : pair;
            if (!key) return;
            if (/max-age\\s*=\\s*0\\b/i.test(rawCookie)) delete memCookies[key];
            else memCookies[key] = pair;
          }
        });
      } catch(_){}
    }
    ${buildOpaqueOriginBrowserApiShimsJs()}
  } catch(e){}
  function parseQueryToParams(q){
    var out = {};
    if (!q || typeof q !== 'string') return out;
    var raw = q.charAt(0) === '?' ? q.slice(1) : q;
    if (!raw) return out;
    var parts = raw.split('&');
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part) continue;
      var eq = part.indexOf('=');
      var k = eq >= 0 ? part.slice(0, eq) : part;
      var v = eq >= 0 ? part.slice(eq + 1) : '';
      try { k = decodeURIComponent(k.replace(/\\+/g, ' ')); v = decodeURIComponent(v.replace(/\\+/g, ' ')); } catch(e){}
      if (k) out[k] = v;
    }
    return out;
  }
  function serializeParams(params){
    if (!params || typeof params !== 'object') return '';
    var keys = Object.keys(params);
    var pairs = [];
    for (var i = 0; i < keys.length; i++) {
      var val = params[keys[i]];
      if (val === undefined || val === null || val === '') continue;
      pairs.push(encodeURIComponent(keys[i]) + '=' + encodeURIComponent(String(val)));
    }
    return pairs.length ? ('?' + pairs.join('&')) : '';
  }
  function parseTarget(raw){
    var s = String(raw || '').trim();
    s = s.replace(/^https?:\\/\\/hidesign\\.local\\//i, '');
    if (!s || s.charAt(0) === '#' || /^(?:[a-z][a-z0-9+.-]*:|\\/\\/)/i.test(s)) return null;
    var hash = '';
    var hIdx = s.indexOf('#'); if (hIdx >= 0) { hash = s.slice(hIdx); s = s.slice(0, hIdx); }
    var query = '';
    var qIdx = s.indexOf('?'); if (qIdx >= 0) { query = s.slice(qIdx); s = s.slice(0, qIdx); }
    s = s.trim();
    while (s.indexOf('./') === 0 || s.indexOf('/') === 0) s = s.indexOf('./') === 0 ? s.slice(2) : s.slice(1);
    if (!s || s.indexOf('..') >= 0) return null;
    if (/\\.htm$/i.test(s)) s = s.slice(0, -4) + '.html';
    else if (!/\\.html$/i.test(s)) {
      if (/\\.[a-z0-9]{1,8}$/i.test(s)) return null;
      s = s + '.html';
    }
    return { targetScreen: s, query: query, hash: hash };
  }
  function getPublicStore(){
    var out = {};
    var keys = Object.keys(memStore);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (!isInternalStorageKey(k) && memStore[k] !== undefined) out[k] = memStore[k];
    }
    return out;
  }
  function notifyStore(k){
    var pub = getPublicStore();
    for (var i = 0; i < listeners.length; i++) { try { listeners[i](pub, String(k)); } catch(e){} }
    try {
      if (typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
        window.dispatchEvent(new window.CustomEvent('hidesign:storechange', { detail: { store: pub, key: String(k) } }));
      }
    } catch(e){}
  }
  try {
    if (!window.HiDesignNav) {
      window.HiDesignNav = {
        go: function(target, params){
          var parsed = parseTarget(target);
          if (!parsed) return false;
          var finalQuery = (params ? serializeParams(params) : '') || parsed.query;
          postVdiffToParent({
            type: 'HIDESIGN_VDIFF_NAVIGATE',
            slot: SLOT,
            targetScreen: parsed.targetScreen,
            query: finalQuery,
            hash: parsed.hash,
            rawTarget: String(target || '')
          });
          if (SLOT !== 'preview' && typeof window.__HIDESIGN_VDIFF_TOAST__ === 'function') {
            try {
              var pfx = window.__HIDESIGN_LOCALE__ === 'en' ? 'Cross-screen target: ' : '跨页跳转目标：';
              window.__HIDESIGN_VDIFF_TOAST__(
                pfx + parsed.targetScreen + (finalQuery || '') + (parsed.hash || '')
              );
            } catch(e){}
          }
          return true;
        },
        back: function(){
          postVdiffToParent({ type: 'HIDESIGN_VDIFF_HISTORY_NAV', slot: SLOT, direction: 'back' });
        },
        forward: function(){
          postVdiffToParent({ type: 'HIDESIGN_VDIFF_HISTORY_NAV', slot: SLOT, direction: 'forward' });
        },
        getCurrentScreen: function(){ return navState.screen; },
        getQuery: function(){ return navState.query; },
        getParams: function(){ return parseQueryToParams(navState.query); },
        getHash: function(){ return navState.hash; }
      };
    }
    if (!window.HiDesignStore) {
      window.HiDesignStore = {
        get: function(k, fb){
          return Object.prototype.hasOwnProperty.call(memStore, k) && memStore[k] !== undefined ? memStore[k] : fb;
        },
        set: function(k, v){
          if (!k) return;
          var sk = String(k);
          if (v === undefined) delete memStore[sk];
          else memStore[sk] = v;
          postStoreChange({ type: 'HIDESIGN_VDIFF_STORE_SET', slot: SLOT, key: sk, value: v });
          notifyStore(sk);
        },
        remove: function(k){
          if (!k) return;
          var sk = String(k);
          delete memStore[sk];
          postStoreChange({ type: 'HIDESIGN_VDIFF_STORE_SET', slot: SLOT, key: sk, value: undefined });
          notifyStore(sk);
        },
        getAll: function(){
          return getPublicStore();
        },
        clear: function(){
          var keep = {};
          var keys = Object.keys(memStore);
          for (var i = 0; i < keys.length; i++) {
            if (isInternalStorageKey(keys[i])) keep[keys[i]] = memStore[keys[i]];
          }
          memStore = keep;
          postStoreChange({ type: 'HIDESIGN_VDIFF_STORE_CLEAR', slot: SLOT });
          notifyStore('*');
        },
        subscribe: function(fn){
          if (typeof fn !== 'function') return function(){};
          listeners.push(fn);
          return function(){ var i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
        }
      };
    }
    if (!window.__hdLocationProxy) {
      var vdLocProxy = {
        get href(){
          var scr = String(navState.screen || 'index.html').replace(/^\\/+/, '');
          return 'https://hidesign.local/' + scr + (navState.query || '') + (navState.hash || '');
        },
        set href(val){
          var raw = String(val == null ? '' : val).trim();
          if (!raw) return;
          if (raw.charAt(0) === '#') {
            navState.hash = raw;
            if (raw.length > 1 && typeof document.getElementById === 'function') {
              var hid = raw.slice(1);
              try { hid = decodeURIComponent(hid); } catch(_){}
              var hel = document.getElementById(hid);
              if (hel && typeof hel.getBoundingClientRect === 'function' && typeof window.scrollTo === 'function') {
                var hRect = hel.getBoundingClientRect();
                window.scrollTo({ top: Math.max(0, hRect.top + (window.scrollY || window.pageYOffset || 0)), behavior: 'smooth' });
              }
            }
            return;
          }
          if (raw.charAt(0) === '?') { window.HiDesignNav.go(navState.screen + raw); return; }
          window.HiDesignNav.go(raw);
        },
        get search(){ return navState.query || (window.location && window.location.search) || ''; },
        set search(val){
          var q = String(val == null ? '' : val).trim();
          if (q && q.charAt(0) !== '?') q = '?' + q;
          window.HiDesignNav.go(navState.screen + q + (navState.hash || ''));
        },
        get hash(){ return navState.hash || (window.location && window.location.hash) || ''; },
        set hash(val){
          var h = String(val == null ? '' : val).trim();
          if (h && h.charAt(0) !== '#') h = '#' + h;
          this.href = h || '#';
        },
        get pathname(){ return '/' + String(navState.screen || 'index.html').replace(/^\\/+/, ''); },
        set pathname(val){ this.href = val; },
        protocol: 'https:',
        host: 'hidesign.local',
        hostname: 'hidesign.local',
        port: '',
        origin: 'https://hidesign.local',
        assign: function(u){ vdLocProxy.href = u; },
        replace: function(u){ vdLocProxy.href = u; },
        reload: function(){
          postVdiffToParent({
            type: 'HIDESIGN_VDIFF_NAVIGATE',
            slot: SLOT,
            targetScreen: navState.screen,
            query: navState.query || '',
            hash: navState.hash || '',
            rawTarget: navState.screen + (navState.query || '') + (navState.hash || ''),
            reload: true
          });
        },
        toString: function(){ return vdLocProxy.href; }
      };
      Object.defineProperty(window, '__hdLocationProxy', {
        configurable: true,
        get: function(){ return vdLocProxy; },
        set: function(v){ vdLocProxy.href = v; }
      });
    }
  } catch(e){}
  ${buildRuntimeDynamicWebFontLoaderJs({
    awaitInitialFonts: shouldAwaitInitialFonts,
    initialAliases: autoFontResolution.aliases,
    notifyParentFilePathExpr: safeFilePath,
  })}
})();
</script>`;

  const syncScript = `<script data-hidesign-vdiff-shim>
(function(){
  var SLOT = ${safeSlot};
  var PARENT_ORIGIN = ${safeParentOrigin};
  function postVdiffToParent(payload){
    if (!window.parent || window.parent === window || typeof window.parent.postMessage !== 'function') return;
    if (PARENT_ORIGIN && PARENT_ORIGIN !== '*' && PARENT_ORIGIN !== 'null') {
      try { window.parent.postMessage(payload, PARENT_ORIGIN); return; } catch(e){}
    }
    try { window.parent.postMessage(payload, '*'); } catch(e){}
  }
  var INITIAL_VIEW_STATE = ${safeInitialState};
  var activeLocale = ${safeInitialLocale};
  try { window.__HIDESIGN_LOCALE__ = activeLocale; } catch(e){}
  var INITIAL_HASH = ${safeInitialHash};
  var ORIG_THEME = ${safeOrigTheme};
  var ORIG_MODE = ${safeOrigMode};
  var ORIG_DARK = ${safeOrigDark};
  var MANAGED_TOKEN_KEYS = ${safeManagedKeys};
  var INITIAL_CSS_VARS = ${safeInitialCssVars};
  ${buildRuntimeDynamicWebFontLoaderJs()}
  try {
    window.alert = function(){};
    window.confirm = function(){ return false; };
    window.prompt = function(){ return null; };
    if (window.history && !window.history.__hdGuarded) {
      var p = history.pushState, r = history.replaceState;
      if (p) history.pushState = function(){ try { return p.apply(history, arguments); } catch(e){} };
      if (r) history.replaceState = function(){ try { return r.apply(history, arguments); } catch(e){} };
      history.back = function(){ if (window.HiDesignNav && typeof window.HiDesignNav.back === 'function') window.HiDesignNav.back(); };
      history.forward = function(){ if (window.HiDesignNav && typeof window.HiDesignNav.forward === 'function') window.HiDesignNav.forward(); };
      history.go = function(delta){
        var d = arguments.length === 0 || delta === undefined ? 0 : Number(delta);
        if (!isFinite(d) || d === 0) {
          if (window.__hdLocationProxy && typeof window.__hdLocationProxy.reload === 'function') window.__hdLocationProxy.reload();
          return;
        }
        if (d < 0) {
          if (window.HiDesignNav && typeof window.HiDesignNav.back === 'function') window.HiDesignNav.back();
        } else if (window.HiDesignNav && typeof window.HiDesignNav.forward === 'function') {
          window.HiDesignNav.forward();
        }
      };
      try { window.history.__hdGuarded = true; } catch(_){}
    }
  } catch(e){}

  var vdiffToastTimer = 0;
  function showVdiffToast(msg){
    if (!document.body || !msg) return;
    var el = document.getElementById('hidesign-vdiff-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'hidesign-vdiff-toast';
      el.setAttribute('data-hidesign-vdiff-ui', 'true');
      el.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483640;max-width:calc(100% - 24px);overflow:hidden;text-overflow:ellipsis;background:rgba(24,23,21,0.92);color:#fff;padding:6px 13px;border-radius:999px;font-size:11.5px;font-family:system-ui,-apple-system,sans-serif;pointer-events:none;box-shadow:0 8px 22px rgba(0,0,0,0.22);transition:opacity 180ms ease;opacity:0;white-space:nowrap;';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.opacity = '1';
    if (vdiffToastTimer) clearTimeout(vdiffToastTimer);
    vdiffToastTimer = setTimeout(function(){ if (el) el.style.opacity = '0'; }, 2000);
  }
  try { window.__HIDESIGN_VDIFF_TOAST__ = showVdiffToast; } catch(e){}

  function parseLocalHtmlTarget(raw){
    var str = String(raw || '').trim();
    str = str.replace(/^https?:\\/\\/hidesign\\.local\\//i, '');
    if (!str || str.charAt(0) === '#' || /^(?:[a-z][a-z0-9+.-]*:|\\/\\/)/i.test(str)) return null;
    var hash = '';
    var hIdx = str.indexOf('#'); if (hIdx >= 0) { hash = str.slice(hIdx); str = str.slice(0, hIdx); }
    var query = '';
    var qIdx = str.indexOf('?'); if (qIdx >= 0) { query = str.slice(qIdx); str = str.slice(0, qIdx); }
    var clean = str.trim();
    while (clean.indexOf('./') === 0 || clean.indexOf('/') === 0) {
      clean = clean.indexOf('./') === 0 ? clean.slice(2) : clean.slice(1);
    }
    if (!clean || clean.indexOf('..') >= 0) return null;
    if (/\\.htm$/i.test(clean)) clean = clean.slice(0, -4) + '.html';
    else if (!/\\.html$/i.test(clean)) {
      if (/\\.[a-z0-9]{1,8}$/i.test(clean)) return null;
      clean = clean + '.html';
    }
    return { targetScreen: clean, query: query, hash: hash };
  }

  function findMainTarget(){
    var explicit = document.querySelector('[data-hidesign-main]');
    if (explicit) return explicit;
    var mainTag = document.querySelector('main');
    if (mainTag) {
      mainTag.setAttribute('data-hidesign-main', 'true');
      return mainTag;
    }
    if (!document.body) return null;
    var kids = document.body.children || [];
    for (var i = 0; i < kids.length; i++) {
      var child = kids[i];
      if (!child || child.id === 'hidesign-version-state-overlay' || child.id === 'hidesign-vdiff-toast') continue;
      if (child.getAttribute && child.getAttribute('data-hidesign-vdiff-ui')) continue;
      var tag = (child.tagName || '').toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'header' || tag === 'nav' || tag === 'aside' || tag === 'footer') continue;
      child.setAttribute('data-hidesign-main', 'true');
      return child;
    }
    var first = document.body.firstElementChild;
    if (first && first.id !== 'hidesign-version-state-overlay') {
      first.setAttribute('data-hidesign-main', 'true');
      return first;
    }
    return null;
  }

  function ensureStateOverlay(){
    var mainEl = findMainTarget();
    var box = document.getElementById('hidesign-version-state-overlay');
    if (!box && document.body) {
      box = document.createElement('div');
      box.id = 'hidesign-version-state-overlay';
      box.setAttribute('data-hidesign-vdiff-ui', 'true');
      if (mainEl && mainEl.parentNode && typeof mainEl.parentNode.insertBefore === 'function') {
        mainEl.parentNode.insertBefore(box, mainEl.nextSibling || null);
      } else {
        document.body.appendChild(box);
      }
    }
    return box;
  }

  function buildFallbackStateHtml(mode){
    var isEn = activeLocale === 'en';
    if (mode === 'empty') {
      return '<div style="display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px">' +
        '<div style="font-size:11px;color:var(--muted,#6b7280);background:var(--surface-subtle,rgba(128,128,128,0.1));padding:2px 9px;border-radius:999px">' + (isEn ? 'No native empty state in snapshot · Fallback preview' : '此快照未编写原生空态 · 系统兜底预览') + '</div>' +
        '<h3 style="margin:2px 0 0;font-size:15px;font-weight:600;color:var(--fg,var(--ink,#18181b))">' + (isEn ? 'No content on this screen yet' : '当前页面暂无内容') + '</h3>' +
        '<p style="margin:0;max-width:340px;font-size:12.5px;line-height:1.6;color:var(--muted,#6b7280)">' + (isEn ? 'This historical snapshot does not include a native data-hidesign-state-view="empty" slot yet.' : '该历史版本尚未包含 data-hidesign-state-view="empty" 原生空态槽位。') + '</p>' +
        '<button type="button" data-hidesign-recover="populated" style="margin-top:4px;padding:7px 14px;border-radius:var(--radius-sm,var(--radius,8px));border:none;background:var(--accent,#18181b);color:var(--accent-on,#ffffff);font-size:12px;font-weight:500;cursor:pointer">' + (isEn ? 'Back to Populated' : '返回正常态') + '</button>' +
      '</div>';
    }
    if (mode === 'loading') {
      return '<div style="display:flex;flex-direction:column;gap:14px;text-align:left">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px">' +
          '<div class="hidesign-vdiff-skel" style="height:18px;width:44%"></div>' +
          '<div class="hidesign-vdiff-skel" style="height:24px;width:76px;border-radius:999px"></div>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px">' +
          '<div class="hidesign-vdiff-skel" style="height:60px"></div>' +
          '<div class="hidesign-vdiff-skel" style="height:60px"></div>' +
          '<div class="hidesign-vdiff-skel" style="height:60px"></div>' +
        '</div>' +
        '<div class="hidesign-vdiff-skel" style="height:48px;width:100%"></div>' +
        '<div class="hidesign-vdiff-skel" style="height:14px;width:62%"></div>' +
        '<div style="display:flex;align-items:center;justify-content:space-between;padding-top:2px;font-size:11.5px;color:var(--muted,#6b7280)">' +
          '<span>' + (isEn ? 'No native loading state in snapshot · Fallback skeleton' : '此快照未编写原生加载态 · 系统兜底骨架') + '</span>' +
          '<button type="button" data-hidesign-recover="populated" style="background:transparent;border:1px solid var(--border,rgba(128,128,128,0.24));color:var(--fg,var(--ink,#18181b));padding:3px 9px;border-radius:var(--radius-sm,6px);font-size:11.5px;cursor:pointer">' + (isEn ? 'Back to Populated' : '返回正常态') + '</button>' +
        '</div>' +
      '</div>';
    }
    if (mode === 'error') {
      return '<div style="display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px">' +
        '<div style="font-size:11px;color:var(--danger,#dc2626);background:rgba(220,38,38,0.09);padding:2px 9px;border-radius:999px">' + (isEn ? 'No native error state in snapshot · Fallback preview' : '此快照未编写原生异常态 · 系统兜底预览') + '</div>' +
        '<h3 style="margin:2px 0 0;font-size:15px;font-weight:600;color:var(--fg,var(--ink,#18181b))">' + (isEn ? 'Unable to load data right now' : '数据加载暂时异常') + '</h3>' +
        '<p style="margin:0;max-width:340px;font-size:12.5px;line-height:1.6;color:var(--muted,#6b7280)">' + (isEn ? 'This historical snapshot does not include a native data-hidesign-state-view="error" recovery slot yet.' : '该历史版本尚未包含 data-hidesign-state-view="error" 原生报错恢复槽位。') + '</p>' +
        '<button type="button" data-hidesign-recover="populated" style="margin-top:4px;padding:7px 14px;border-radius:var(--radius-sm,var(--radius,8px));border:none;background:var(--accent,#18181b);color:var(--accent-on,#ffffff);font-size:12px;font-weight:500;cursor:pointer">' + (isEn ? 'Back to Populated' : '返回正常态') + '</button>' +
      '</div>';
    }
    return '';
  }

  function syncDeclarativeHiddenSlots(mode, hasHook){
    try {
      if (typeof document.querySelectorAll !== 'function') return;
      var prevAuto = document.querySelectorAll('[data-od-auto-unhidden="true"]');
      for (var i = 0; i < prevAuto.length; i++) {
        var pel = prevAuto[i];
        if (typeof pel.removeAttribute === 'function') pel.removeAttribute('data-od-auto-unhidden');
        pel.hidden = true;
        if (typeof pel.setAttribute === 'function') pel.setAttribute('hidden', '');
      }
      if (!hasHook && mode !== 'populated') {
        var activeSlots = document.querySelectorAll('[data-hidesign-state-view="' + mode + '"]');
        for (var j = 0; j < activeSlots.length; j++) {
          var ael = activeSlots[j];
          var isHid = Boolean(ael.hidden || (typeof ael.hasAttribute === 'function' && ael.hasAttribute('hidden')));
          if (isHid) {
            if (typeof ael.setAttribute === 'function') ael.setAttribute('data-od-auto-unhidden', 'true');
            ael.hidden = false;
            if (typeof ael.removeAttribute === 'function') ael.removeAttribute('hidden');
          }
        }
      }
    } catch(e){}
  }

  function applyViewState(rawMode, isInitialBoot, forceInvokeHook){
    var mode = (rawMode === 'empty' || rawMode === 'loading' || rawMode === 'error') ? rawMode : 'populated';
    var prevMode = document.documentElement.getAttribute('data-hidesign-state') || 'populated';
    var modeChanged = mode !== prevMode || Boolean(forceInvokeHook) || (Boolean(isInitialBoot) && mode !== 'populated');
    var hasHook = typeof window.__HIDESIGN_SET_STATE__ === 'function';
    var hasSlot = mode === 'populated' || Boolean(document.querySelector('[data-hidesign-state-view="' + mode + '"]'));
    var isNative = mode === 'populated' || hasSlot || hasHook;
    var box = ensureStateOverlay();
    document.documentElement.setAttribute('data-hidesign-state', mode);
    document.documentElement.setAttribute('data-hidesign-state-native', isNative ? 'true' : 'false');
    if (modeChanged) {
      syncDeclarativeHiddenSlots(mode, hasHook);
    }
    if (box) {
      box.innerHTML = (!isNative && mode !== 'populated') ? buildFallbackStateHtml(mode) : '';
    }
    if (hasHook && modeChanged && !(isInitialBoot && mode === 'populated')) {
      try { window.__HIDESIGN_SET_STATE__(mode); } catch(e){}
    }
    if (modeChanged) {
      try {
        if (typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
          window.dispatchEvent(new window.CustomEvent('hidesign:statechange', { detail: { mode: mode, prevMode: prevMode, isNative: isNative } }));
        }
      } catch(e){}
    }
  }

  var vdiffFontTokenSeq = 0;
  function syncManagedCssVars(cssVars){
    var docEl = document.documentElement;
    if (!docEl || !docEl.style || typeof docEl.style.setProperty !== 'function') return false;
    var map = cssVars && typeof cssVars === 'object' ? cssVars : null;
    var fontSamples = [];
    var deferredFontProps = [];
    var curSeq = ++vdiffFontTokenSeq;
    for (var i = 0; i < MANAGED_TOKEN_KEYS.length; i++) {
      var k = MANAGED_TOKEN_KEYS[i];
      var isFontKey = k === '--font' || k === '--mono' || k.indexOf('--font-') === 0;
      if (!map || !Object.prototype.hasOwnProperty.call(map, k) || map[k] === '' || map[k] == null) {
        if (isFontKey) {
          deferredFontProps.push([k, null]);
        } else if (typeof docEl.style.removeProperty === 'function') {
          docEl.style.removeProperty(k);
        }
      } else {
        var strVal = String(map[k]);
        if (isFontKey) {
          fontSamples.push(strVal);
          deferredFontProps.push([k, strVal]);
        } else {
          docEl.style.setProperty(k, strVal);
        }
      }
    }
    var commitFonts = function () {
      if (curSeq !== vdiffFontTokenSeq) return;
      for (var fi = 0; fi < deferredFontProps.length; fi++) {
        var fp = deferredFontProps[fi];
        if (fp[1] === null) {
          if (typeof docEl.style.removeProperty === 'function') docEl.style.removeProperty(fp[0]);
        } else {
          docEl.style.setProperty(fp[0], fp[1]);
        }
      }
    };
    if (fontSamples.length > 0) {
      ensureDynamicGoogleFonts(fontSamples.join('; '), commitFonts);
    } else {
      commitFonts();
    }
    return true;
  }

  function applyThemePolarity(polarity, effectivePolarity, tweaksCss, cssVars){
    var docEl = document.documentElement;
    if (!docEl) return;
    if (polarity === 'light' || polarity === 'dark') {
      docEl.setAttribute('data-theme', polarity);
      docEl.setAttribute('data-mode', polarity);
      if (docEl.style) docEl.style.colorScheme = polarity;
      if (docEl.classList) {
        if (polarity === 'dark') docEl.classList.add('dark');
        else docEl.classList.remove('dark');
      }
    } else {
      if (ORIG_THEME) {
        docEl.setAttribute('data-theme', ORIG_THEME);
      } else if (typeof docEl.removeAttribute === 'function') {
        docEl.removeAttribute('data-theme');
      }
      if (ORIG_MODE) {
        docEl.setAttribute('data-mode', ORIG_MODE);
      } else if (typeof docEl.removeAttribute === 'function') {
        docEl.removeAttribute('data-mode');
      }
      if (docEl.style) docEl.style.colorScheme = '';
      if (docEl.classList) {
        if (ORIG_DARK || effectivePolarity === 'dark') docEl.classList.add('dark');
        else docEl.classList.remove('dark');
      }
    }
    var styleEl = document.getElementById('hidesign-version-tweaks');
    if (cssVars && typeof cssVars === 'object') {
      // Inline documentElement.style custom properties match live Preview (inject.ts) and beat <body> <style> & [data-theme] selectors
      var syncedInline = syncManagedCssVars(cssVars);
      if (syncedInline) {
        if (styleEl) styleEl.textContent = '';
      } else {
        var fbCss = typeof tweaksCss === 'string' ? tweaksCss : '';
        if (fbCss) {
          var fbSeq = ++vdiffFontTokenSeq;
          ensureDynamicGoogleFonts(fbCss, function () {
            if (fbSeq !== vdiffFontTokenSeq) return;
            var curStyleEl = document.getElementById('hidesign-version-tweaks');
            if (!curStyleEl) {
              curStyleEl = document.createElement('style');
              curStyleEl.id = 'hidesign-version-tweaks';
              (document.head || document.documentElement).appendChild(curStyleEl);
            }
            curStyleEl.textContent = fbCss;
          });
        } else if (styleEl) {
          styleEl.textContent = '';
        }
      }
    } else {
      syncManagedCssVars(null);
      var nextCss = typeof tweaksCss === 'string' ? tweaksCss : '';
      if (nextCss) {
        var nextSeq = ++vdiffFontTokenSeq;
        ensureDynamicGoogleFonts(nextCss, function () {
          if (nextSeq !== vdiffFontTokenSeq) return;
          var curStyleEl = document.getElementById('hidesign-version-tweaks');
          if (!curStyleEl) {
            curStyleEl = document.createElement('style');
            curStyleEl.id = 'hidesign-version-tweaks';
            (document.head || document.documentElement).appendChild(curStyleEl);
          }
          curStyleEl.textContent = nextCss;
        });
      } else if (styleEl) {
        styleEl.textContent = '';
      }
    }
    try {
      if (typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
        window.dispatchEvent(new window.CustomEvent('hidesign:themechange', {
          detail: { polarity: polarity || 'auto', effectivePolarity: effectivePolarity || 'light' }
        }));
      }
    } catch(e){}
  }

  // Handle state recovery buttons, multi-page [data-nav-target] links, anchor clicks, and unguarded form submits
  document.addEventListener('click', function(ev){
    var targetEl = ev.target;
    if (!targetEl || !targetEl.closest) return;

    var recoverBtn = targetEl.closest('[data-hidesign-recover]');
    var navEl = targetEl.closest('[data-nav-target]');
    if (recoverBtn) {
      ev.preventDefault();
      var nextState = recoverBtn.getAttribute('data-hidesign-recover') || 'populated';
      applyViewState(nextState, false, true);
      postVdiffToParent({ type: 'HIDESIGN_VDIFF_STATE_RECOVERED', slot: SLOT, targetState: nextState });
      if (!navEl) return;
    }

    if (navEl) {
      var rawNav = (navEl.getAttribute('data-nav-target') || '').trim();
      var parsedNav = parseLocalHtmlTarget(rawNav);
      if (parsedNav) {
        var navQuery = parsedNav.query || '';
        var navHash = parsedNav.hash || '';
        if (!navQuery || !navHash) {
          var hostAnchor = (typeof navEl.getAttribute === 'function' && navEl.getAttribute('href'))
            ? navEl
            : (ev.target && ev.target.closest ? ev.target.closest('a[href]') : null) ||
              (navEl.closest ? navEl.closest('a[href]') : null) ||
              (navEl.querySelector ? navEl.querySelector('a[href]') : null);
          if (hostAnchor && typeof hostAnchor.getAttribute === 'function') {
            var rawHostHref = (hostAnchor.getAttribute('href') || '').trim();
            var parsedHostHref = rawHostHref ? parseLocalHtmlTarget(rawHostHref) : null;
            if (parsedHostHref && parsedHostHref.targetScreen === parsedNav.targetScreen) {
              if (!navQuery && parsedHostHref.query) navQuery = parsedHostHref.query;
              if (!navHash && parsedHostHref.hash) navHash = parsedHostHref.hash;
            }
          }
        }
        ev.preventDefault();
        if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
        postVdiffToParent({
          type: 'HIDESIGN_VDIFF_NAVIGATE',
          slot: SLOT,
          targetScreen: parsedNav.targetScreen,
          query: navQuery,
          hash: navHash,
          rawTarget: (navQuery !== parsedNav.query || navHash !== parsedNav.hash)
            ? (parsedNav.targetScreen + navQuery + navHash)
            : rawNav
        });
        if (SLOT !== 'preview') {
          showVdiffToast(
            (activeLocale === 'en' ? 'Cross-screen target: ' : '跨页跳转目标：') + parsedNav.targetScreen + (navQuery || '') + (navHash || '')
          );
        }
        return;
      }
    }

    var a = targetEl.closest('a[href]');
    if (!a) return;
    var href = (a.getAttribute('href') || '').trim();
    if (href.charAt(0) === '#') {
      ev.preventDefault();
      if (href.length > 1) {
        var target = document.getElementById(href.slice(1));
        if (target && typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }
      return;
    }
    ev.preventDefault();
    if (/\\.html?(?:[?#]|$)/i.test(href)) {
      var parsedHref = parseLocalHtmlTarget(href);
      if (parsedHref) {
        postVdiffToParent({
          type: 'HIDESIGN_VDIFF_NAVIGATE',
          slot: SLOT,
          targetScreen: parsedHref.targetScreen,
          query: parsedHref.query,
          hash: parsedHref.hash,
          rawTarget: href
        });
        if (SLOT !== 'preview') {
          showVdiffToast(
            (activeLocale === 'en' ? 'Cross-screen target: ' : '跨页跳转目标：') + parsedHref.targetScreen + (parsedHref.query || '') + (parsedHref.hash || '')
          );
        }
      }
    }
  }, true);

  document.addEventListener('submit', function(ev){
    var form = ev.target;
    var submitter = ev.submitter || null;
    var effectiveMethod = (
      (submitter && typeof submitter.getAttribute === 'function' && submitter.getAttribute('formmethod')) ||
      (form && typeof form.getAttribute === 'function' && form.getAttribute('method')) ||
      ''
    ).trim().toLowerCase();
    if (effectiveMethod === 'dialog') return;
    if (ev.defaultPrevented) return;
    ev.preventDefault();
    var rawAction = (
      (submitter && typeof submitter.getAttribute === 'function' && submitter.getAttribute('formaction')) ||
      (form && typeof form.getAttribute === 'function' && form.getAttribute('action')) ||
      ''
    ).trim();
    if (rawAction && /\\.html?(?:[?#]|$)/i.test(rawAction)) {
      var parsedAction = parseLocalHtmlTarget(rawAction);
      if (parsedAction && parsedAction.targetScreen) {
        var finalQuery = parsedAction.query || '';
        if (!effectiveMethod || effectiveMethod === 'get') {
          try {
            var pairs = [];
            if (typeof FormData === 'function' && form) {
              var fd = new FormData(form);
              fd.forEach(function(val, key){
                if (typeof val === 'string') pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(val));
              });
            }
            if (pairs.length > 0) {
              var baseQ = finalQuery ? finalQuery.replace(/^\\?/, '') : '';
              finalQuery = '?' + (baseQ ? baseQ + '&' : '') + pairs.join('&');
            }
          } catch(_){}
        }
        postVdiffToParent({
          type: 'HIDESIGN_VDIFF_NAVIGATE',
          slot: SLOT,
          targetScreen: parsedAction.targetScreen,
          query: finalQuery,
          hash: parsedAction.hash,
          rawTarget: rawAction
        });
        if (SLOT !== 'preview') {
          showVdiffToast(
            (activeLocale === 'en' ? 'Cross-screen target: ' : '跨页跳转目标：') + parsedAction.targetScreen + finalQuery + (parsedAction.hash || '')
          );
        }
      }
    }
  });

  function getScrollAxes(el){
    if (!el || el === document.documentElement || el === document.body) return null;
    if (!el.clientWidth || !el.clientHeight) return null;
    var canY = el.scrollHeight > el.clientHeight + 2;
    var canX = el.scrollWidth > el.clientWidth + 2;
    if (!canY && !canX) return null;
    var st = window.getComputedStyle(el);
    if (!st) return null;
    var oy = st.overflowY;
    var ox = st.overflowX;
    var y = canY && (oy === 'auto' || oy === 'scroll' || oy === 'overlay');
    var x = canX && (ox === 'auto' || ox === 'scroll' || ox === 'overlay');
    if (!y && !x) return null;
    return { y: y, x: x };
  }

  function isScrollableEl(el){
    return Boolean(getScrollAxes(el));
  }

  function canElScrollDir(el, dx, dy){
    var axes = getScrollAxes(el);
    if (!axes) return false;
    if (Math.abs(dy) >= Math.abs(dx) && Math.abs(dy) > 0) {
      if (!axes.y) return false;
      var maxY = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxY <= 2) return false;
      if (dy > 0 && el.scrollTop < maxY - 1) return true;
      if (dy < 0 && el.scrollTop > 1) return true;
      return false;
    }
    if (Math.abs(dx) > 0) {
      if (!axes.x) return false;
      var maxX = Math.max(0, el.scrollWidth - el.clientWidth);
      if (maxX <= 2) return false;
      if (dx > 0 && el.scrollLeft < maxX - 1) return true;
      if (dx < 0 && el.scrollLeft > 1) return true;
    }
    return false;
  }

  var cachedEntries = null;
  var cachedEntriesAt = 0;

  function listScrollableEntries(forceRefresh){
    var now = Date.now();
    if (!forceRefresh && cachedEntries && (now - cachedEntriesAt) < 350) {
      var alive = [];
      for (var c = 0; c < cachedEntries.length; c++) {
        if (cachedEntries[c] && cachedEntries[c].el && cachedEntries[c].el.isConnected) {
          alive.push(cachedEntries[c]);
        }
      }
      cachedEntries = alive;
      return alive;
    }
    var out = [];
    var all = document.querySelectorAll('main, section, aside, nav, div, article, ul, ol, form, pre');
    for (var i = 0; i < all.length && out.length < 40; i++) {
      var axes = getScrollAxes(all[i]);
      if (axes) out.push({ el: all[i], y: axes.y, x: axes.x });
    }
    cachedEntries = out;
    cachedEntriesAt = now;
    return out;
  }

  function listScrollableContainers(forceRefresh){
    var entries = listScrollableEntries(forceRefresh);
    var out = [];
    for (var i = 0; i < entries.length; i++) out.push(entries[i].el);
    return out;
  }

  function findLargestScrollable(axis){
    var entries = listScrollableEntries(false);
    var best = null;
    var bestArea = 0;
    var bestSpan = 0;
    for (var i = 0; i < entries.length; i++) {
      var item = entries[i];
      if (axis === 'y' && !item.y) continue;
      if (axis === 'x' && !item.x) continue;
      var el = item.el;
      var area = (el.clientWidth || 0) * (el.clientHeight || 0);
      var span = axis === 'x'
        ? Math.max(0, el.scrollWidth - el.clientWidth)
        : Math.max(0, el.scrollHeight - el.clientHeight);
      if (area > bestArea || (area === bestArea && span > bestSpan)) {
        bestArea = area;
        bestSpan = span;
        best = el;
      }
    }
    return best;
  }

  var cachedVpHidden = null;
  var cachedVpHiddenAt = 0;

  function getViewportOverflowHidden(){
    var now = Date.now();
    if (cachedVpHidden && (now - cachedVpHiddenAt) < 350) return cachedVpHidden;
    var root = document.documentElement;
    if (!root) return { x: true, y: true };
    var st = window.getComputedStyle(root);
    var bodySt = document.body ? window.getComputedStyle(document.body) : null;
    var rootY = st ? st.overflowY : '';
    var bodyY = bodySt ? bodySt.overflowY : '';
    var rootX = st ? st.overflowX : '';
    var bodyX = bodySt ? bodySt.overflowX : '';
    cachedVpHidden = {
      y: rootY === 'hidden' || rootY === 'clip' || (rootY === 'visible' && (bodyY === 'hidden' || bodyY === 'clip')),
      x: rootX === 'hidden' || rootX === 'clip' || (rootX === 'visible' && (bodyX === 'hidden' || bodyX === 'clip'))
    };
    cachedVpHiddenAt = now;
    return cachedVpHidden;
  }

  function isViewportOverflowHidden(axis){
    var h = getViewportOverflowHidden();
    return axis === 'x' ? h.x : h.y;
  }

  function getDocMetrics(){
    var se = document.scrollingElement || document.documentElement;
    var viewH = window.innerHeight || (se ? se.clientHeight : 0) || 0;
    var viewW = window.innerWidth || (se ? se.clientWidth : 0) || 0;
    var scrollH = se ? (se.scrollHeight || 0) : 0;
    var scrollW = se ? (se.scrollWidth || 0) : 0;
    var hidden = getViewportOverflowHidden();
    var maxScrollY = hidden.y ? 0 : Math.max(0, scrollH - viewH);
    var maxScrollX = hidden.x ? 0 : Math.max(0, scrollW - viewW);
    var scrollTop = window.scrollY || (se ? se.scrollTop : 0) || 0;
    var scrollLeft = window.scrollX || (se ? se.scrollLeft : 0) || 0;
    return {
      canDocScrollY: maxScrollY > 2,
      canDocScrollX: maxScrollX > 2,
      maxScrollY: maxScrollY,
      maxScrollX: maxScrollX,
      scrollTop: scrollTop,
      scrollLeft: scrollLeft,
      scrollHeight: scrollH,
      clientHeight: viewH
    };
  }

  function canDocumentScroll(){
    return getDocMetrics().canDocScrollY;
  }

  var winInstantVerified = false;
  var elInstantVerified = false;

  function setScrollInstant(target, top, left){
    var isWin = !target || target === window || target === document || target === document.documentElement || target === document.body;
    var se = isWin ? (document.scrollingElement || document.documentElement) : target;
    if (!se) return { top: 0, left: 0 };
    var viewH = isWin ? (window.innerHeight || se.clientHeight || 0) : (se.clientHeight || 0);
    var viewW = isWin ? (window.innerWidth || se.clientWidth || 0) : (se.clientWidth || 0);
    var maxY = Math.max(0, (se.scrollHeight || 0) - viewH);
    var maxX = Math.max(0, (se.scrollWidth || 0) - viewW);
    var curY = isWin ? (window.scrollY || se.scrollTop || 0) : se.scrollTop;
    var curX = isWin ? (window.scrollX || se.scrollLeft || 0) : se.scrollLeft;
    var ny = typeof top === 'number' && isFinite(top) ? Math.max(0, Math.min(maxY, top)) : curY;
    var nx = typeof left === 'number' && isFinite(left) ? Math.max(0, Math.min(maxX, left)) : curX;
    if (Math.abs(curY - ny) < 0.5 && Math.abs(curX - nx) < 0.5) return { top: curY, left: curX };

    var didJump = Math.abs(curY - ny) > 3 || Math.abs(curX - nx) > 3;

    // Fast path: explicit behavior:'instant' bypasses CSS scroll-behavior:smooth with zero style invalidation
    var calledScrollTo = false;
    try {
      if (isWin) {
        window.scrollTo({ left: nx, top: ny, behavior: 'instant' });
        calledScrollTo = true;
      } else if (typeof se.scrollTo === 'function') {
        se.scrollTo({ left: nx, top: ny, behavior: 'instant' });
        calledScrollTo = true;
      } else {
        se.scrollTop = ny;
        se.scrollLeft = nx;
      }
    } catch (e) {}

    var verified = isWin ? winInstantVerified : elInstantVerified;
    if (verified && calledScrollTo) {
      return { top: ny, left: nx };
    }

    // Verify once (and fallback for engines ignoring 'instant' or smooth-animating CSS scroll-behavior)
    var afterY = isWin ? (window.scrollY || se.scrollTop || 0) : se.scrollTop;
    var afterX = isWin ? (window.scrollX || se.scrollLeft || 0) : se.scrollLeft;
    if (Math.abs(afterY - ny) <= 1.5 && Math.abs(afterX - nx) <= 1.5) {
      if (didJump && calledScrollTo) {
        if (isWin) winInstantVerified = true;
        else elInstantVerified = true;
      }
      return { top: afterY, left: afterX };
    }

    var htmlEl = document.documentElement;
    var prevHtml = isWin && htmlEl ? htmlEl.style.getPropertyValue('scroll-behavior') : '';
    var prevHtmlPri = isWin && htmlEl ? htmlEl.style.getPropertyPriority('scroll-behavior') : '';
    var prevEl = se.style.getPropertyValue('scroll-behavior');
    var prevElPri = se.style.getPropertyPriority('scroll-behavior');
    if (isWin && htmlEl) htmlEl.style.setProperty('scroll-behavior', 'auto', 'important');
    se.style.setProperty('scroll-behavior', 'auto', 'important');
    se.scrollTop = ny;
    se.scrollLeft = nx;
    if (prevEl) se.style.setProperty('scroll-behavior', prevEl, prevElPri);
    else se.style.removeProperty('scroll-behavior');
    if (isWin && htmlEl) {
      if (prevHtml) htmlEl.style.setProperty('scroll-behavior', prevHtml, prevHtmlPri);
      else htmlEl.style.removeProperty('scroll-behavior');
    }
    return { top: ny, left: nx };
  }

  function findWheelTarget(relX, relY, dx, dy){
    var dm = getDocMetrics();
    var isVertical = Math.abs(dy) >= Math.abs(dx);
    var hasPointer = typeof relX === 'number' && typeof relY === 'number' && typeof document.elementsFromPoint === 'function';
    var stack = null;
    if (hasPointer) {
      var px = Math.max(0, Math.min(Math.max(0, window.innerWidth - 1), relX * window.innerWidth));
      var py = Math.max(0, Math.min(Math.max(0, window.innerHeight - 1), relY * window.innerHeight));
      stack = document.elementsFromPoint(px, py) || [];
      for (var i = 0; i < stack.length; i++) {
        if (canElScrollDir(stack[i], dx, dy)) return stack[i];
      }
    }
    if (isVertical && dm.canDocScrollY) return null;
    if (!isVertical && dm.canDocScrollX) return null;
    if (stack) {
      for (var j = 0; j < stack.length; j++) {
        var axes = getScrollAxes(stack[j]);
        if (axes && (isVertical ? axes.y : axes.x)) return stack[j];
      }
    }
    var axisMatch = findLargestScrollable(isVertical ? 'y' : 'x');
    if (axisMatch) return axisMatch;
    if (dm.canDocScrollY || dm.canDocScrollX) return null;
    return findLargestScrollable('any');
  }

  var remoteGuardUntil = 0;
  var lastRemoteScope = '';
  var lastRemoteIdx = -1;
  var lastRemoteTop = -1;
  var lastRemoteLeft = -1;
  var lastSentKey = '';
  var lastInteractSentAt = 0;

  function emitMetrics(isReady){
    var dm = getDocMetrics();
    var entries = listScrollableEntries(true);
    var hasVertInner = false;
    var hasHorizInner = false;
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].y) hasVertInner = true;
      if (entries[i].x) hasHorizInner = true;
    }
    var largestY = !dm.canDocScrollY ? findLargestScrollable('y') : null;
    var largestX = !dm.canDocScrollX ? findLargestScrollable('x') : null;
    var effScrollTop = dm.canDocScrollY ? dm.scrollTop : (largestY ? largestY.scrollTop : dm.scrollTop);
    var effMaxScrollY = dm.canDocScrollY
      ? dm.maxScrollY
      : (largestY ? Math.max(0, largestY.scrollHeight - largestY.clientHeight) : 0);
    var effScrollHeight = dm.canDocScrollY ? dm.scrollHeight : (largestY ? largestY.scrollHeight : dm.scrollHeight);
    var effClientHeight = dm.canDocScrollY ? dm.clientHeight : (largestY ? largestY.clientHeight : dm.clientHeight);
    var effScrollLeft = dm.canDocScrollX ? dm.scrollLeft : (largestX ? largestX.scrollLeft : dm.scrollLeft);
    var effMaxScrollX = dm.canDocScrollX
      ? dm.maxScrollX
      : (largestX ? Math.max(0, largestX.scrollWidth - largestX.clientWidth) : 0);
    postVdiffToParent({
      type: 'HIDESIGN_VDIFF_METRICS',
      slot: SLOT,
      ready: Boolean(isReady),
      canDocScroll: dm.canDocScrollY,
      canDocScrollX: dm.canDocScrollX,
      hasInnerScrollables: entries.length > 0,
      hasVerticalInnerScrollables: hasVertInner,
      hasHorizontalInnerScrollables: hasHorizInner,
      scrollTop: effScrollTop,
      scrollLeft: effScrollLeft,
      maxScrollY: effMaxScrollY,
      maxScrollX: effMaxScrollX,
      scrollHeight: effScrollHeight,
      clientHeight: effClientHeight
    });
  }

  function markDirectInteraction(){
    var wasGuarded = remoteGuardUntil > 0;
    remoteGuardUntil = 0;
    lastRemoteScope = '';
    var now = Date.now();
    if (wasGuarded || now - lastInteractSentAt > 80) {
      lastInteractSentAt = now;
      postVdiffToParent({ type: 'HIDESIGN_VDIFF_INTERACT', slot: SLOT });
    }
  }

  window.addEventListener('wheel', markDirectInteraction, { passive: true, capture: true });
  window.addEventListener('touchstart', markDirectInteraction, { passive: true, capture: true });
  window.addEventListener('pointerdown', markDirectInteraction, { passive: true, capture: true });
  window.addEventListener('keydown', function(ev){
    var k = ev.key;
    if (k === 'ArrowUp' || k === 'ArrowDown' || k === 'ArrowLeft' || k === 'ArrowRight' ||
        k === 'PageUp' || k === 'PageDown' || k === 'Home' || k === 'End' || k === ' ') {
      markDirectInteraction();
    }
  }, { passive: true, capture: true });

  window.addEventListener('scroll', function(ev){
    var now = Date.now();
    var t = ev.target;
    var payload = null;
    var brokeGuard = false;
    if (!t || t === document || t === window || t === document.documentElement || t === document.body) {
      var se = document.scrollingElement || document.documentElement;
      var top = window.scrollY || (se ? se.scrollTop : 0) || 0;
      var left = window.scrollX || (se ? se.scrollLeft : 0) || 0;
      if (now < remoteGuardUntil && lastRemoteScope === 'window') {
        if (Math.abs(top - lastRemoteTop) <= 3 && Math.abs(left - lastRemoteLeft) <= 3) {
          return;
        }
        // User scrolled natively (e.g. grabbed scrollbar thumb) away from remote offset
        remoteGuardUntil = 0;
        lastRemoteScope = '';
        brokeGuard = true;
      }
      var maxScroll = Math.max(0, ((se ? se.scrollHeight : 0) || 0) - (window.innerHeight || (se ? se.clientHeight : 0) || 0));
      payload = { type: 'HIDESIGN_VDIFF_SCROLL', slot: SLOT, scope: 'window', containerIndex: 0, scrollTop: top, scrollLeft: left, maxScroll: maxScroll, userDriven: brokeGuard };
    } else if (t instanceof Element) {
      var list = listScrollableContainers(false);
      var idx = list.indexOf(t);
      if (idx < 0) {
        if (!isScrollableEl(t)) return;
        list = listScrollableContainers(true);
        idx = list.indexOf(t);
      }
      var safeIdx = idx >= 0 ? idx : 0;
      if (now < remoteGuardUntil && lastRemoteScope === 'inner' && safeIdx === lastRemoteIdx) {
        if (Math.abs(t.scrollTop - lastRemoteTop) <= 3 && Math.abs(t.scrollLeft - lastRemoteLeft) <= 3) {
          return;
        }
        remoteGuardUntil = 0;
        lastRemoteScope = '';
        brokeGuard = true;
      }
      var maxInner = Math.max(0, t.scrollHeight - t.clientHeight);
      payload = { type: 'HIDESIGN_VDIFF_SCROLL', slot: SLOT, scope: 'inner', containerIndex: safeIdx, scrollTop: t.scrollTop, scrollLeft: t.scrollLeft, maxScroll: maxInner, userDriven: brokeGuard };
    } else {
      return;
    }

    var key = payload.scope + ':' + payload.containerIndex + ':' + Math.round(payload.scrollTop) + ':' + Math.round(payload.scrollLeft);
    if (key === lastSentKey) return;
    lastSentKey = key;
    postVdiffToParent(payload);
  }, { passive: true, capture: true });

  window.addEventListener('resize', function(){
    cachedEntries = null;
    cachedVpHidden = null;
    emitMetrics(false);
  }, { passive: true });

  function scrollInitialHashTarget(){
    if (SLOT !== 'preview' || !INITIAL_HASH || INITIAL_HASH.charAt(0) !== '#' || INITIAL_HASH.length <= 1) return;
    var rawId = INITIAL_HASH.slice(1);
    try { rawId = decodeURIComponent(rawId); } catch (e) {}
    if (!rawId || typeof document.getElementById !== 'function') return;
    var anchorEl = document.getElementById(rawId);
    if (anchorEl && typeof anchorEl.scrollIntoView === 'function') {
      try {
        anchorEl.scrollIntoView({ behavior: 'instant', block: 'start' });
      } catch (e) {
        anchorEl.scrollIntoView();
      }
    }
  }

  if (INITIAL_CSS_VARS && Object.keys(INITIAL_CSS_VARS).length > 0) {
    syncManagedCssVars(INITIAL_CSS_VARS);
  }
  applyViewState(INITIAL_VIEW_STATE, true);
  scrollInitialHashTarget();
  emitMetrics(true);
  if (document.readyState !== 'complete') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function(){
        var cur = document.documentElement.getAttribute('data-hidesign-state') || INITIAL_VIEW_STATE;
        applyViewState(cur, cur === INITIAL_VIEW_STATE);
        scrollInitialHashTarget();
        emitMetrics(true);
      }, { once: true });
    }
    window.addEventListener('load', function(){
      var cur = document.documentElement.getAttribute('data-hidesign-state') || INITIAL_VIEW_STATE;
      applyViewState(cur, cur === INITIAL_VIEW_STATE);
      scrollInitialHashTarget();
      emitMetrics(true);
    }, { once: true });
  }

  window.addEventListener('message', function(ev){
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'HIDESIGN_VDIFF_SCROLL_TO' && (typeof d.scrollTop === 'number' || typeof d.scrollLeft === 'number')) {
      remoteGuardUntil = Date.now() + 140;
      lastSentKey = '';
      var hasTop = typeof d.scrollTop === 'number' && isFinite(d.scrollTop);
      var hasLeft = typeof d.scrollLeft === 'number' && isFinite(d.scrollLeft);
      var preferX = d.axis === 'x' || (hasLeft && d.scrollLeft > 0 && (!hasTop || d.scrollTop === 0));
      var applied;
      if (d.scope === 'inner') {
        var entries = listScrollableEntries(false);
        var candEntry = (typeof d.containerIndex === 'number' && entries[d.containerIndex]) || null;
        var target = null;
        if (candEntry) {
          if (preferX ? candEntry.x : candEntry.y) target = candEntry.el;
        }
        if (!target) {
          target = findLargestScrollable(preferX ? 'x' : 'y') || findLargestScrollable('any');
        }
        if (target) {
          var targetList = listScrollableContainers(false);
          lastRemoteScope = 'inner';
          lastRemoteIdx = Math.max(0, targetList.indexOf(target));
          applied = setScrollInstant(target, d.scrollTop, d.scrollLeft);
          lastRemoteTop = applied.top;
          lastRemoteLeft = applied.left;
        } else if (canDocumentScroll()) {
          lastRemoteScope = 'window';
          lastRemoteIdx = 0;
          applied = setScrollInstant(window, d.scrollTop, d.scrollLeft);
          lastRemoteTop = applied.top;
          lastRemoteLeft = applied.left;
        }
      } else {
        var dmCheck = getDocMetrics();
        if (dmCheck.canDocScrollY || dmCheck.canDocScrollX) {
          lastRemoteScope = 'window';
          lastRemoteIdx = 0;
          applied = setScrollInstant(window, d.scrollTop, d.scrollLeft);
          lastRemoteTop = applied.top;
          lastRemoteLeft = applied.left;
        } else {
          var fallback = findLargestScrollable(preferX ? 'x' : 'y') || findLargestScrollable('any');
          if (fallback) {
            var fbList = listScrollableContainers(false);
            lastRemoteScope = 'inner';
            lastRemoteIdx = Math.max(0, fbList.indexOf(fallback));
            applied = setScrollInstant(fallback, d.scrollTop, d.scrollLeft);
            lastRemoteTop = applied.top;
            lastRemoteLeft = applied.left;
          } else {
            lastRemoteScope = 'window';
            lastRemoteIdx = 0;
            applied = setScrollInstant(window, d.scrollTop, d.scrollLeft);
            lastRemoteTop = applied.top;
            lastRemoteLeft = applied.left;
          }
        }
      }
    } else if (d.type === 'HIDESIGN_VDIFF_WHEEL' && (typeof d.deltaY === 'number' || typeof d.deltaX === 'number')) {
      remoteGuardUntil = Date.now() + 140;
      lastSentKey = '';
      var dy = typeof d.deltaY === 'number' && isFinite(d.deltaY) ? d.deltaY : 0;
      var dx = typeof d.deltaX === 'number' && isFinite(d.deltaX) ? d.deltaX : 0;
      var wheelTarget = findWheelTarget(d.relX, d.relY, dx, dy);
      var resScope = 'window';
      var resIdx = 0;
      var resTop = 0;
      var resLeft = 0;
      var resMaxY = 0;
      var resMaxX = 0;
      if (wheelTarget) {
        var wtApplied = setScrollInstant(wheelTarget, wheelTarget.scrollTop + dy, wheelTarget.scrollLeft + dx);
        var sList = listScrollableContainers(false);
        resScope = 'inner';
        resIdx = Math.max(0, sList.indexOf(wheelTarget));
        resTop = wtApplied.top;
        resLeft = wtApplied.left;
        resMaxY = Math.max(0, wheelTarget.scrollHeight - wheelTarget.clientHeight);
        resMaxX = Math.max(0, wheelTarget.scrollWidth - wheelTarget.clientWidth);
      } else {
        var se = document.scrollingElement || document.documentElement;
        var curY = window.scrollY || (se ? se.scrollTop : 0) || 0;
        var curX = window.scrollX || (se ? se.scrollLeft : 0) || 0;
        var winApplied = setScrollInstant(window, curY + dy, curX + dx);
        var dm2 = getDocMetrics();
        resScope = 'window';
        resIdx = 0;
        resTop = winApplied.top;
        resLeft = winApplied.left;
        resMaxY = dm2.maxScrollY;
        resMaxX = dm2.maxScrollX;
      }
      lastRemoteScope = resScope;
      lastRemoteIdx = resIdx;
      lastRemoteTop = resTop;
      lastRemoteLeft = resLeft;
      if (d.reportResult) {
        postVdiffToParent({
          type: 'HIDESIGN_VDIFF_WHEEL_RESULT',
          slot: SLOT,
          seq: typeof d.seq === 'number' ? d.seq : 0,
          scope: resScope,
          containerIndex: resIdx,
          scrollTop: resTop,
          scrollLeft: resLeft,
          maxScrollY: resMaxY,
          maxScrollX: resMaxX
        });
      }
    } else if (d.type === 'HIDESIGN_VDIFF_RESET_SCROLL') {
      remoteGuardUntil = Date.now() + 140;
      lastRemoteScope = 'window';
      lastRemoteIdx = 0;
      lastRemoteTop = 0;
      lastRemoteLeft = 0;
      lastSentKey = '';
      setScrollInstant(window, 0, 0);
      var allScroll = listScrollableContainers(true);
      for (var k = 0; k < allScroll.length; k++) {
        setScrollInstant(allScroll[k], 0, 0);
      }
      emitMetrics(false);
    } else if (d.type === 'HIDESIGN_VDIFF_QUERY_METRICS') {
      emitMetrics(false);
    } else if (d.type === 'HIDESIGN_VDIFF_SET_STATE') {
      applyViewState(d.mode);
      cachedEntries = null;
      cachedVpHidden = null;
      emitMetrics(false);
    } else if (d.type === 'HIDESIGN_VDIFF_SET_THEME') {
      applyThemePolarity(d.polarity, d.effectivePolarity, d.tweaksCss, d.cssVars);
    } else if (d.type === 'HIDESIGN_SET_LOCALE' || d.type === 'HIDESIGN_VDIFF_SET_LOCALE') {
      var nextLoc = d.locale === 'en' ? 'en' : 'zh';
      if (nextLoc !== activeLocale) {
        activeLocale = nextLoc;
        try { window.__HIDESIGN_LOCALE__ = activeLocale; } catch(e){}
        var curSt = document.documentElement.getAttribute('data-hidesign-state') || 'populated';
        var curNat = document.documentElement.getAttribute('data-hidesign-state-native') === 'true';
        if (!curNat && curSt !== 'populated') {
          var ovBox = document.getElementById('hidesign-version-state-overlay');
          if (ovBox) ovBox.innerHTML = buildFallbackStateHtml(curSt);
        }
      }
    }
  });
})();
</script>`;

  let hadRealHead = false;
  const headOpenMatch = findFirstVdiffTagOutsideRaw(doc, /<head\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
  const headInject = `${baseTokensBlock}\n${preBodyRuntimeStub}`;
  if (headOpenMatch) {
    hadRealHead = true;
    doc = `${doc.slice(0, headOpenMatch.end)}\n${headInject}${doc.slice(headOpenMatch.end)}`;
  } else {
    const htmlMatchAfter = findFirstVdiffTagOutsideRaw(doc, /<html\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
    if (htmlMatchAfter) {
      doc = `${doc.slice(0, htmlMatchAfter.end)}\n<head>\n${headInject}\n</head>${doc.slice(htmlMatchAfter.end)}`;
    } else {
      const doctypeMatch = findFirstVdiffTagOutsideRaw(doc, /<!doctype\b[^>]*>/i);
      if (
        doctypeMatch &&
        /^\s*$/.test(doc.slice(0, doctypeMatch.start).replace(/<!--[\s\S]*?-->/g, ''))
      ) {
        doc = `${doc.slice(0, doctypeMatch.end)}\n<head>\n${headInject}\n</head>${doc.slice(doctypeMatch.end)}`;
      } else {
        doc = `${headInject}\n${doc}`;
      }
    }
  }

  const tailHeadBlock = tweaksBlock ? `${tweaksBlock}\n${stateOverlayStyleBlock}` : stateOverlayStyleBlock;
  const closeHeadMatch = findFirstVdiffTagOutsideRaw(doc, /<\/head\s*>/i);
  let lastPostHeadAuthorStyleEnd = -1;
  for (const seg of splitVdiffRawBlocks(doc)) {
    if (!seg.isRaw || !/^<style\b/i.test(seg.text)) continue;
    if (
      /^<style\b[^>]*id="hidesign-version-tokens"/i.test(seg.text) ||
      /\bdata-od-sandbox-shim\b/i.test(seg.text)
    ) {
      continue;
    }
    if (hadRealHead && closeHeadMatch && seg.start < closeHeadMatch.start) continue;
    lastPostHeadAuthorStyleEnd = seg.end;
  }

  if (lastPostHeadAuthorStyleEnd >= 0) {
    doc = `${doc.slice(0, lastPostHeadAuthorStyleEnd)}\n${tailHeadBlock}${doc.slice(lastPostHeadAuthorStyleEnd)}`;
  } else if (closeHeadMatch) {
    doc = `${doc.slice(0, closeHeadMatch.start)}${tailHeadBlock}\n${doc.slice(closeHeadMatch.start)}`;
  } else {
    doc = `${doc}\n${tailHeadBlock}`;
  }

  const closeBodyMatch = findLastVdiffTagOutsideRaw(doc, /<\/body\s*>/i);
  if (closeBodyMatch) {
    doc = `${doc.slice(0, closeBodyMatch.start)}${syncScript}\n${doc.slice(closeBodyMatch.start)}`;
  } else {
    doc = `${doc}\n${syncScript}`;
  }
  return doc;
}

export type VersionPreviewViewport = 'desktop' | 'tablet' | 'mobile';

export interface ScaledViewportMetrics {
  virtualW: number;
  virtualH: number;
  scale: number;
  renderedW: number;
  renderedH: number;
}

const PREVIEW_VIEWPORT_DIMS: Record<
  VersionPreviewViewport,
  { width: number; minHeight: number; maxHeight: number }
> = {
  desktop: { width: 1280, minHeight: 640, maxHeight: 960 },
  tablet: { width: 768, minHeight: 1024, maxHeight: 1024 },
  mobile: { width: 390, minHeight: 844, maxHeight: 844 },
};

/**
 * Computes responsive scaled virtual viewport metrics for prototype preview & comparison panes.
 * On desktop, caps `virtualH` at 960px (4:3 monitor ceiling) so full-pane previews fill 100% height
 * while narrow side-by-side panes never stretch `100vh` layouts into distorted 1465px+ vertical towers.
 */
export function computeScaledViewportMetrics(
  viewport: VersionPreviewViewport,
  availW: number,
  availH: number,
  opts?: { devicePad?: number }
): ScaledViewportMetrics {
  const safeW = Math.max(40, availW);
  const safeH = Math.max(40, availH);
  const preset = PREVIEW_VIEWPORT_DIMS[viewport];
  const virtualW = preset.width;

  if (viewport === 'desktop') {
    let scale = Math.max(0.05, Math.min(1, safeW / virtualW));
    const idealVirtualH = Math.floor(safeH / Math.max(0.15, scale));
    const virtualH = Math.min(preset.maxHeight, Math.max(preset.minHeight, idealVirtualH));
    if (virtualH * scale > safeH) {
      scale = Math.max(0.05, safeH / virtualH);
    }
    return {
      virtualW,
      virtualH,
      scale,
      renderedW: Math.min(Math.floor(safeW), Math.round(virtualW * scale)),
      renderedH: Math.min(Math.floor(safeH), Math.round(virtualH * scale)),
    };
  }

  const pad = opts?.devicePad ?? 24;
  const virtualH = preset.minHeight;
  const scale = Math.max(
    0.05,
    Math.min(1, Math.max(24, safeW - pad) / virtualW, Math.max(24, safeH - pad) / virtualH)
  );
  return {
    virtualW,
    virtualH,
    scale,
    renderedW: Math.round(virtualW * scale),
    renderedH: Math.round(virtualH * scale),
  };
}

/**
 * Normalizes a DOM WheelEvent delta across pixel (0), line (1), and page (2) deltaModes,
 * compensating for CSS iframe viewport scale so scroll speed feels consistent across mice,
 * trackpads, and desktop/tablet/mobile previews.
 */
export function normalizeWheelDelta(
  delta: number,
  deltaMode: number,
  pageSize: number,
  scale: number
): number {
  if (!Number.isFinite(delta) || delta === 0) return 0;
  const safePage = Number.isFinite(pageSize) && pageSize > 0 ? pageSize : 640;
  const safeScale = Number.isFinite(scale) && scale > 0 ? Math.max(0.25, scale) : 1;
  let px = delta;
  if (deltaMode === 1) {
    // DOM_DELTA_LINE (~32px per line; standard 3-line mouse notch ≈ 96px)
    px = delta * 32;
  } else if (deltaMode === 2) {
    // DOM_DELTA_PAGE
    px = delta * Math.max(120, safePage * 0.85);
  }
  return px / safeScale;
}

const SPECIMEN_SANDBOX_SHIM_SCRIPT = `<script data-hidesign-specimen-shim="true">(function(){
  try {
    window.alert = function(){};
    window.confirm = function(){ return false; };
    window.prompt = function(){ return null; };
    if (window.history && !window.history.__hdGuarded) {
      var hp = history.pushState, hr = history.replaceState;
      if (hp) history.pushState = function(){ try { return hp.apply(history, arguments); } catch(e){} };
      if (hr) history.replaceState = function(){ try { return hr.apply(history, arguments); } catch(e){} };
      history.back = function(){ if (window.HiDesignNav && typeof window.HiDesignNav.back === 'function') window.HiDesignNav.back(); };
      history.forward = function(){ if (window.HiDesignNav && typeof window.HiDesignNav.forward === 'function') window.HiDesignNav.forward(); };
      history.go = function(delta){
        var d = arguments.length === 0 || delta === undefined ? 0 : Number(delta);
        if (!isFinite(d) || d === 0) {
          if (window.__hdLocationProxy && typeof window.__hdLocationProxy.reload === 'function') window.__hdLocationProxy.reload();
          return;
        }
        if (d < 0) {
          if (window.HiDesignNav && typeof window.HiDesignNav.back === 'function') window.HiDesignNav.back();
        } else if (window.HiDesignNav && typeof window.HiDesignNav.forward === 'function') {
          window.HiDesignNav.forward();
        }
      };
      try { window.history.__hdGuarded = true; } catch(_){}
    }
    function makeMemStorage(){
      var map = Object.create(null);
      return {
        getItem: function(k){ k = String(k); return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
        setItem: function(k, v){ map[String(k)] = String(v); },
        removeItem: function(k){ delete map[String(k)]; },
        clear: function(){ map = Object.create(null); },
        key: function(i){ var ks = Object.keys(map); return (i >= 0 && i < ks.length) ? ks[i] : null; },
        get length(){ return Object.keys(map).length; }
      };
    }
    ['localStorage', 'sessionStorage'].forEach(function(name){
      var ok = false;
      try { var s = window[name]; if (s) { s.getItem('__hd_spec_probe__'); ok = true; } } catch(e){ ok = false; }
      if (!ok) {
        try { Object.defineProperty(window, name, { configurable: true, enumerable: true, value: makeMemStorage() }); } catch(_){}
      }
    });
    try { void document.cookie; } catch(e) {
      try {
        var memCookies = Object.create(null);
        Object.defineProperty(document, 'cookie', {
          configurable: true,
          get: function(){ return Object.keys(memCookies).map(function(k){ return memCookies[k]; }).join('; '); },
          set: function(v){
            var rawCookie = String(v || '');
            var pair = (rawCookie.split(';')[0] || '').trim();
            if (!pair) return;
            var eq = pair.indexOf('=');
            var key = eq >= 0 ? pair.slice(0, eq).trim() : pair;
            if (!key) return;
            if (/max-age\\s*=\\s*0\\b/i.test(rawCookie)) delete memCookies[key];
            else memCookies[key] = pair;
          }
        });
      } catch(_){}
    }
    ${buildOpaqueOriginBrowserApiShimsJs()}
  } catch(e){}

  document.addEventListener('click', function(ev){
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return;
    var href = (a.getAttribute('href') || '').trim();
    if (href.charAt(0) === '#') {
      ev.preventDefault();
      if (href.length > 1) {
        var anchorEl = document.getElementById(href.slice(1));
        if (anchorEl && typeof anchorEl.getBoundingClientRect === 'function' && typeof window.scrollTo === 'function') {
          var aRect = anchorEl.getBoundingClientRect();
          window.scrollTo({ top: Math.max(0, aRect.top + (window.scrollY || window.pageYOffset || 0)), behavior: 'smooth' });
        }
      }
      return;
    }
    ev.preventDefault();
    ev.stopImmediatePropagation();
    var cleanHref = href.replace(/^[./]+/, '').split(/[?#]/)[0].toLowerCase();
    if (cleanHref === 'tokens.css' || cleanHref === 'design.md') {
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({
            type: 'HIDESIGN_SPECIMEN_SWITCH_TAB',
            tab: cleanHref === 'tokens.css' ? 'tokens' : 'design-md'
          }, '*');
        }
      } catch(_){}
    }
  }, true);

  document.addEventListener('submit', function(ev){
    var form = ev.target;
    var submitter = ev.submitter || null;
    var m = (
      (submitter && typeof submitter.getAttribute === 'function' && submitter.getAttribute('formmethod')) ||
      (form && typeof form.getAttribute === 'function' && form.getAttribute('method')) ||
      ''
    ).trim().toLowerCase();
    if (m === 'dialog') return;
    if (!ev.defaultPrevented) ev.preventDefault();
  });
  __HD_SPECIMEN_FONT_LOADER_PLACEHOLDER__
  window.addEventListener('message', function(ev){
    var d = ev && ev.data;
    if (d && d.type === 'HIDESIGN_SPECIMEN_LIVE_UPDATE' && typeof d.tokensCss === 'string') {
      if (!document.getElementById('hidesign-specimen-tokens')) {
        ensureDynamicGoogleFonts(d.tokensCss);
      }
    }
  });
})();</script>`;

const SPECIMEN_FONT_GATE_STYLE = `<style data-od-sandbox-shim id="hidesign-specimen-font-gate">\n${HIDESIGN_FONT_GATE_CSS}\n</style>`;

/**
 * Wraps any built-in or custom Design System `components.html` specimen in a null-origin-safe
 * sandbox shim so storage/cookie probes never throw SecurityError and demo `<a href="./tokens.css">` /
 * `<a href="./DESIGN.md">` / `<form>` controls never escape `srcDoc` into host 404 routes.
 */
export function wrapDesignSystemSpecimenSrcDoc(rawHtml: string): string {
  const source = rawHtml || '';
  if (!source.trim()) return '';
  let doc = hoistCssImportsInHtmlStyles(sanitizeVersionMarkupOutsideRaw(source));
  const specimenFontResolution = resolveAutoGoogleFontResolution(doc);
  const syncSpecimenWebFonts = resolveSynchronousWebFontHeadBlock({
    html: doc,
    autoResolution: specimenFontResolution,
  });
  if (syncSpecimenWebFonts?.inlinedHrefs.size || specimenFontResolution.aliases.length > 0) {
    doc = upgradeExternalFontLinksOutsideRawHtml(doc, {
      inlinedHrefs: syncSpecimenWebFonts?.inlinedHrefs,
      requireCorsForAliases: specimenFontResolution.aliases.length > 0,
    });
  }
  if (syncSpecimenWebFonts?.inlinedHrefs.size) {
    doc = stripPreInlinedCssImportsInHtmlStyles(doc, syncSpecimenWebFonts.inlinedHrefs);
  }
  const autoFontLink = resolveAutoGoogleFontLinkTag(doc, [], {
    preInlined: Boolean(
      specimenFontResolution.href &&
        syncSpecimenWebFonts?.inlinedHrefs.has(specimenFontResolution.href)
    ),
    preResolved: specimenFontResolution,
  });
  const awaitInitialFonts = hasInitialWebFontsToAwait(doc, [], autoFontLink);
  const specimenShim = SPECIMEN_SANDBOX_SHIM_SCRIPT.replace(
    '__HD_SPECIMEN_FONT_LOADER_PLACEHOLDER__',
    () =>
      buildRuntimeDynamicWebFontLoaderJs({
        awaitInitialFonts,
        initialAliases: specimenFontResolution.aliases,
      })
  );
  const specimenInject = [
    autoFontLink,
    syncSpecimenWebFonts?.styleTagsHtml || '',
    SPECIMEN_FONT_GATE_STYLE,
    specimenShim,
  ]
    .filter(Boolean)
    .join('\n');
  const headOpen = findFirstVdiffTagOutsideRaw(doc, /<head\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
  if (headOpen) {
    return `${doc.slice(0, headOpen.end)}\n${specimenInject}${doc.slice(headOpen.end)}`;
  }
  const htmlOpen = findFirstVdiffTagOutsideRaw(doc, /<html\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
  if (htmlOpen) {
    return `${doc.slice(0, htmlOpen.end)}\n<head>${specimenInject}</head>${doc.slice(htmlOpen.end)}`;
  }
  const doctypeMatch = findFirstVdiffTagOutsideRaw(doc, /<!doctype\b[^>]*>/i);
  if (
    doctypeMatch &&
    /^\s*$/.test(doc.slice(0, doctypeMatch.start).replace(/<!--[\s\S]*?-->/g, ''))
  ) {
    return `${doc.slice(0, doctypeMatch.end)}\n<head>${specimenInject}</head>${doc.slice(doctypeMatch.end)}`;
  }
  return `${specimenInject}\n${doc}`;
}
