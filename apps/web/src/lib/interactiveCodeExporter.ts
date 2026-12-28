import {
  buildExplicitTweaksCss,
  buildPrototypeDesignSystemCompatCss,
  buildPrototypeDesignSystemCompatCssForBundle,
  getHtmlThemeAttributes,
  isPrototypeDesignSystemOverridden,
  normalizeProjectScreens,
  resolveEntryScreenFilePath,
  type DesignTweaks,
  type ProjectRecord,
  type PrototypeViewState,
} from '@hidesign/shared';
import {
  BASE_TOKEN_ALIASES_CSS,
  DECLARATIVE_STATE_DEFAULT_CSS,
} from './exporters';
import {
  hoistCssImportsInStyleText,
  resolveAutoGoogleFontsHref,
} from '@hidesign/open-design-kit/preview-runtime';

function collectBundleFontStylesheetHrefs(
  files: Record<string, string>,
  extraCssList: readonly string[]
): string[] {
  const hrefs: string[] = [];
  const seen = new Set<string>();
  const combinedHtml = Object.values(files).filter(Boolean).join('\n');
  const linkRe = /<link\b[^>]*?\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet\b)[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(combinedHtml)) !== null) {
    const hm = m[0].match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    const href = (hm?.[1] || hm?.[2] || '').trim().replace(/&amp;/gi, '&');
    if (
      href &&
      !seen.has(href) &&
      /^https:\/\/(?:fonts\.googleapis\.com|fonts\.bunny\.net|use\.typekit\.net|fonts\.font\.im)\b/i.test(
        href
      )
    ) {
      seen.add(href);
      hrefs.push(href);
    }
  }
  const autoHref = resolveAutoGoogleFontsHref(combinedHtml, extraCssList);
  if (autoHref && !seen.has(autoHref)) {
    seen.add(autoHref);
    hrefs.push(autoHref);
  }
  return hrefs;
}

// ============================================================================
// Shared HTML AST & State-Machine Extraction for Interactive React / Vue Export
// ============================================================================

interface HtmlAstText {
  kind: 'text';
  value: string;
}

interface HtmlAstElement {
  kind: 'element';
  uid: number;
  tagName: string;
  attrs: Record<string, string>;
  booleanAttrs: Set<string>;
  children: HtmlAstNode[];
}

type HtmlAstNode = HtmlAstElement | HtmlAstText;

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const HTML_TO_JSX_ATTR = new Map<string, string>([
  ['class', 'className'],
  ['for', 'htmlFor'],
  ['tabindex', 'tabIndex'],
  ['readonly', 'readOnly'],
  ['maxlength', 'maxLength'],
  ['minlength', 'minLength'],
  ['colspan', 'colSpan'],
  ['rowspan', 'rowSpan'],
  ['autocomplete', 'autoComplete'],
  ['autofocus', 'autoFocus'],
  ['novalidate', 'noValidate'],
  ['formnovalidate', 'formNoValidate'],
  ['contenteditable', 'contentEditable'],
  ['spellcheck', 'spellCheck'],
  ['srcset', 'srcSet'],
  ['crossorigin', 'crossOrigin'],
  ['referrerpolicy', 'referrerPolicy'],
  ['viewbox', 'viewBox'],
  ['preserveaspectratio', 'preserveAspectRatio'],
  ['stroke-width', 'strokeWidth'],
  ['stroke-linecap', 'strokeLinecap'],
  ['stroke-linejoin', 'strokeLinejoin'],
  ['stroke-dasharray', 'strokeDasharray'],
  ['stroke-dashoffset', 'strokeDashoffset'],
  ['stroke-miterlimit', 'strokeMiterlimit'],
  ['stroke-opacity', 'strokeOpacity'],
  ['fill-rule', 'fillRule'],
  ['fill-opacity', 'fillOpacity'],
  ['clip-rule', 'clipRule'],
  ['clip-path', 'clipPath'],
  ['text-anchor', 'textAnchor'],
  ['dominant-baseline', 'dominantBaseline'],
  ['stop-color', 'stopColor'],
  ['stop-opacity', 'stopOpacity'],
  ['gradientunits', 'gradientUnits'],
  ['gradienttransform', 'gradientTransform'],
  ['xlink:href', 'xlinkHref'],
]);

const NUMERIC_JSX_ATTRS = new Set([
  'tabIndex',
  'colSpan',
  'rowSpan',
  'maxLength',
  'minLength',
  'rows',
  'cols',
  'size',
]);

function toPascalCase(raw: string, fallback = 'ScreenView'): string {
  const words = (raw || '')
    .replace(/\.html?$/i, '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return fallback;
  const joined = words
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
  return /^[0-9]/.test(joined) ? `Screen${joined}` : joined;
}

function toCamelCase(raw: string, fallback = 'field'): string {
  const pascal = toPascalCase(raw, fallback);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

function claimUniqueIdentifier(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let seq = 2;
  while (used.has(`${base}${seq}`)) {
    seq += 1;
  }
  const candidate = `${base}${seq}`;
  used.add(candidate);
  return candidate;
}

const RESERVED_COMPONENT_IDENTIFIERS = new Set([
  'React',
  'Link',
  'Metadata',
  'RootLayout',
  'useState',
  'useEffect',
  'useCallback',
  'useSyncExternalStore',
  'useRouter',
  'useHiDesignStore',
  'RouterLink',
  'RouterView',
  'App',
  'ref',
  'reactive',
  'watch',
  'onMounted',
  'onUnmounted',
  'defineProps',
  'defineEmits',
]);

function isExternalHrefTarget(rawHref: string | undefined): boolean {
  if (!rawHref) return false;
  const trimmed = rawHref.trim();
  if (!trimmed || /^https?:\/\/hidesign\.local\//i.test(trimmed)) return false;
  return trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(trimmed);
}

function normalizeSvgTagName(rawTag: string, insideSvg: boolean): string {
  if (!insideSvg) return rawTag.toLowerCase();
  const lower = rawTag.toLowerCase();
  if (rawTag !== lower && rawTag !== rawTag.toUpperCase()) return rawTag;
  const compound = lower.replace(
    /^(linear|radial|clip|text|foreign|animate)(gradient|path|object|motion|transform)$/,
    (_m, a: string, b: string) => `${a}${b.charAt(0).toUpperCase()}${b.slice(1)}`
  );
  if (compound !== lower) return compound;
  if (lower.startsWith('fe') && lower.length > 2) {
    const rest = lower.slice(2);
    if (/^func[rgba]$/.test(rest)) {
      return `feFunc${rest.charAt(4).toUpperCase()}`;
    }
    return (
      'fe' +
      rest.charAt(0).toUpperCase() +
      rest
        .slice(1)
        .replace(/(matrix|shadow|blur|node|lighting|light|map|transfer)$/, (w) =>
          `${w.charAt(0).toUpperCase()}${w.slice(1)}`
        )
    );
  }
  return lower;
}

function normalizeSvgCamelAttr(rawAttr: string, insideSvg: boolean): string {
  if (!insideSvg) return rawAttr;
  const lower = rawAttr.toLowerCase();
  if (rawAttr !== lower && rawAttr !== rawAttr.toUpperCase()) return rawAttr;
  if (lower === 'preserveaspectratio') return 'preserveAspectRatio';
  return lower.replace(
    /^(view|gradient|pattern|clippath|mask|filter|primitive|std|base|num|spread|marker|start|table|kernel|surface|ref)(box|units|transform|width|height|deviation|frequency|octaves|method|offset|values|matrix|scale|x|y)$/,
    (_m, prefix: string, suffix: string) =>
      `${prefix === 'clippath' ? 'clipPath' : prefix}${suffix.charAt(0).toUpperCase()}${suffix.slice(1)}`
  );
}

function toReactJsxAttrName(rawAttr: string, insideSvg: boolean): string {
  const lower = rawAttr.toLowerCase();
  const mapped = HTML_TO_JSX_ATTR.get(lower);
  if (mapped) return mapped;
  if (lower === 'http-equiv') return 'httpEquiv';
  if (lower === 'accept-charset') return 'acceptCharset';
  if (lower === 'charset') return 'charSet';
  if (lower.includes(':')) {
    return lower.replace(/:([a-z])/g, (_m, c: string) => c.toUpperCase());
  }
  if (insideSvg) {
    const camel = normalizeSvgCamelAttr(rawAttr, true);
    return camel.includes('-')
      ? camel.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())
      : camel;
  }
  const htmlCamel = lower.replace(
    /^(date|allowfull|frame|src|input|enterkey|fetch|plays|auto|cell|enc|access|use)(time|screen|border|doc|mode|hint|priority|inline|play|capitalize|correct|padding|spacing|type|key|map)$/,
    (_m, a: string, b: string) =>
      `${a === 'allowfull' ? 'allowFull' : a === 'enterkey' ? 'enterKey' : a}${b.charAt(0).toUpperCase()}${b.slice(1)}`
  );
  if (htmlCamel !== lower) return htmlCamel;
  return rawAttr;
}

interface DisambiguatedScreenExportSpec {
  filePath: string;
  route: string;
  screenPrefix: string;
  nextPageComponentName: string;
  vueViewName: string;
}

function resolveProjectScreenExportPlan(normalized: ProjectRecord): {
  orderedFiles: string[];
  byFile: Map<string, DisambiguatedScreenExportSpec>;
  routeByScreenFile: Map<string, string>;
} {
  const entryFp = resolveEntryScreenFilePath(normalized);
  const seenFiles = new Set<string>();
  const orderedFiles: string[] = [];
  for (const s of normalized.productGraph.screens) {
    if (s.filePath in normalized.files && !seenFiles.has(s.filePath)) {
      seenFiles.add(s.filePath);
      orderedFiles.push(s.filePath);
    }
  }
  for (const fp of Object.keys(normalized.files)) {
    if (!seenFiles.has(fp)) {
      seenFiles.add(fp);
      orderedFiles.push(fp);
    }
  }

  const usedRoutes = new Set<string>();
  const usedPrefixes = new Set<string>();
  const usedNextNames = new Set<string>();
  const usedVueNames = new Set<string>();
  const byFile = new Map<string, DisambiguatedScreenExportSpec>();
  const routeByScreenFile = new Map<string, string>();

  for (const fp of orderedFiles) {
    const baseRoute = screenFilePathToRoute(fp, entryFp);
    let route = baseRoute;
    if (usedRoutes.has(route)) {
      let seq = 2;
      const stem = baseRoute === '/' ? '/screen' : baseRoute;
      while (usedRoutes.has(`${stem}-${seq}`)) seq += 1;
      route = `${stem}-${seq}`;
    }
    usedRoutes.add(route);

    const baseName = fp.replace(/\.html?$/i, '') || 'index';
    const screenPrefix = claimUniqueIdentifier(toPascalCase(baseName, 'Screen'), usedPrefixes);
    const nextPageComponentName = claimUniqueIdentifier(
      toPascalCase(`${normalized.slug}-${baseName}-Page`, 'PrototypePage'),
      usedNextNames
    );
    const vueViewName = claimUniqueIdentifier(
      toPascalCase(`${baseName}-View`, 'HomeView'),
      usedVueNames
    );

    byFile.set(fp, {
      filePath: fp,
      route,
      screenPrefix,
      nextPageComponentName,
      vueViewName,
    });
    routeByScreenFile.set(fp, route);
  }

  return { orderedFiles, byFile, routeByScreenFile };
}

export function screenFilePathToRoute(filePath: string, entryFilePath = 'index.html'): string {
  const clean = (filePath || '').trim();
  const effectiveEntry = (entryFilePath || '').trim() || 'index.html';
  if (!clean || clean === effectiveEntry) {
    return '/';
  }
  const slug = clean
    .replace(/\.html?$/i, '')
    .split('/')
    .map((seg) =>
      seg
        .replace(/[^a-zA-Z0-9_-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/(^-|-$)/g, '')
    )
    .filter(Boolean)
    .join('/');
  return slug ? `/${slug}` : '/index';
}

function resolveInternalRouteTarget(
  rawTarget: string | undefined,
  routeByScreenFile: Map<string, string>
): string | null {
  if (!rawTarget) return null;
  let cleaned = rawTarget.trim();
  if (!cleaned || cleaned.startsWith('#') || cleaned.startsWith('//')) {
    return null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned)) {
    if (!/^https?:\/\/hidesign\.local\//i.test(cleaned)) return null;
    cleaned = cleaned.replace(/^https?:\/\/hidesign\.local\//i, '');
  }
  const qIdx = cleaned.indexOf('?');
  const hIdx = cleaned.indexOf('#');
  let suffix = '';
  let pathPart = cleaned;
  const cutIdx =
    qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : qIdx >= 0 ? qIdx : hIdx;
  if (cutIdx >= 0) {
    suffix = cleaned.slice(cutIdx);
    pathPart = cleaned.slice(0, cutIdx);
  }
  pathPart = pathPart.replace(/^\.?\/+/, '');
  if (!pathPart) return null;
  const candidates = [
    pathPart,
    pathPart.endsWith('.html') ? pathPart : `${pathPart}.html`,
  ];
  for (const cand of candidates) {
    const mapped = routeByScreenFile.get(cand);
    if (mapped) return `${mapped}${suffix}`;
  }
  if (/\.html?$/i.test(pathPart)) {
    return `${screenFilePathToRoute(pathPart)}${suffix}`;
  }
  return null;
}

function parseHtmlFragmentToAst(rawBodyHtml: string): HtmlAstNode[] {
  const cleaned = (rawBodyHtml || '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<\/?script\b[^>]*\/?>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!doctype[^>]*>/gi, '')
    .replace(/<head\b[\s\S]*?<\/head>/gi, '')
    .replace(/<\/?html\b[^>]*>/gi, '')
    .replace(/<\/?body\b[^>]*>/gi, '');

  let uidSeq = 0;
  const root: HtmlAstElement = {
    kind: 'element',
    uid: 0,
    tagName: 'root',
    attrs: {},
    booleanAttrs: new Set(),
    children: [],
  };
  const stack: HtmlAstElement[] = [root];

  const tokenRe =
    /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    const parent = stack[stack.length - 1]!;
    if (m[5] !== undefined) {
      if (m[5]) {
        parent.children.push({ kind: 'text', value: m[5] });
      }
      continue;
    }
    const isClosing = m[1] === '/';
    const rawTag = m[2]!;
    const lowerTag = rawTag.toLowerCase();
    const rawAttrStr = m[3] || '';
    const isSelfClosing = m[4] === '/' || VOID_TAGS.has(lowerTag);

    if (isClosing) {
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i]!.tagName.toLowerCase() === lowerTag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const insideSvg =
      lowerTag === 'svg' ||
      (() => {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          const st = stack[i]!.tagName.toLowerCase();
          if (st === 'foreignobject') return false;
          if (st === 'svg') return true;
        }
        return false;
      })();
    const tagName = normalizeSvgTagName(rawTag, insideSvg);

    const attrs: Record<string, string> = {};
    const booleanAttrs = new Set<string>();
    const attrRe =
      /([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(rawAttrStr)) !== null) {
      const name = am[1]!;
      const lower = name.toLowerCase();
      if (lower === 'data-od-id') continue;
      const hasVal = am[2] !== undefined || am[3] !== undefined || am[4] !== undefined;
      if (hasVal) {
        attrs[name] = am[2] ?? am[3] ?? am[4] ?? '';
      } else {
        attrs[name] = '';
        booleanAttrs.add(name);
      }
    }

    const el: HtmlAstElement = {
      kind: 'element',
      uid: ++uidSeq,
      tagName,
      attrs,
      booleanAttrs,
      children: [],
    };
    parent.children.push(el);
    if (!isSelfClosing) {
      stack.push(el);
    }
  }

  return root.children;
}

export interface DiscoveredStoreBinding {
  key: string;
  varName: string;
  defaultLiteral: string;
}

export interface DiscoveredTabGroup {
  defaultTab: string;
  tabIds: string[];
}

export interface DiscoveredModalSpec {
  id: string;
  componentName: string;
  title: string;
  node: HtmlAstElement;
}

export interface DiscoveredSubComponentSpec {
  id: string;
  componentName: string;
  roleKind: 'header' | 'sidebar' | 'footer' | 'section';
  node: HtmlAstElement;
}

export interface DiscoveredFormField {
  key: string;
  initialValue: string;
  isCheckbox: boolean;
}

export interface DiscoveredToggleSpec {
  key: string;
  initialPressed: boolean;
}

export interface ExtractedInteractiveMachine {
  viewStates: PrototypeViewState[];
  tabs: DiscoveredTabGroup | null;
  modals: DiscoveredModalSpec[];
  subComponents: DiscoveredSubComponentSpec[];
  formFields: Map<number, DiscoveredFormField>;
  toggles: Map<number, DiscoveredToggleSpec>;
  modalTriggers: Map<number, string>;
  modalClosers: Set<number>;
  tabTriggers: Map<number, string>;
  tabPanels: Map<number, string>;
  storeBindings: DiscoveredStoreBinding[];
  usesInternalLink: boolean;
  usesImperativeRouter: boolean;
}

function getElementTextPreview(node: HtmlAstNode): string {
  if (node.kind === 'text') return node.value;
  return node.children.map(getElementTextPreview).join(' ').replace(/\s+/g, ' ').trim();
}

function discoverStoreBindingsFromScripts(rawHtml: string): DiscoveredStoreBinding[] {
  const scripts = Array.from(rawHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)).map(
    (m) => m[1] || ''
  );
  const fullJs = scripts.join('\n');
  const seen = new Map<string, DiscoveredStoreBinding>();

  const getRe = /HiDesignStore\.(?:get|set)\(\s*['"]([a-zA-Z0-9_.-]+)['"](?:\s*,\s*([^),\n]+))?\)/g;
  let m: RegExpExecArray | null;
  while ((m = getRe.exec(fullJs)) !== null && seen.size < 12) {
    const key = m[1]!.trim();
    if (!key || seen.has(key)) continue;
    const rawFallback = (m[2] || '').trim();
    let defaultLiteral = "''";
    if (/^(?:true|false|\d+(?:\.\d+)?)$/.test(rawFallback)) {
      defaultLiteral = rawFallback;
    } else if (/^['"][^'"]*['"]$/.test(rawFallback)) {
      defaultLiteral = JSON.stringify(rawFallback.slice(1, -1));
    } else if (rawFallback === '[]') {
      defaultLiteral = '[] as unknown[]';
    } else if (rawFallback === '{}') {
      defaultLiteral = '{} as Record<string, unknown>';
    }
    seen.set(key, {
      key,
      varName: toCamelCase(`store_${key}`, 'storeVal'),
      defaultLiteral,
    });
  }
  return Array.from(seen.values());
}

function extractInteractiveMachine(
  astNodes: HtmlAstNode[],
  rawHtml: string,
  screenPrefix: string,
  routeByScreenFile: Map<string, string>,
  usedGlobalCompNames: Set<string> = new Set()
): { rootNodes: HtmlAstNode[]; machine: ExtractedInteractiveMachine } {
  const viewStateSet = new Set<PrototypeViewState>();
  const tabIds: string[] = [];
  let defaultTab = '';
  const tabTriggers = new Map<number, string>();
  const tabPanels = new Map<number, string>();
  const modals: DiscoveredModalSpec[] = [];
  const modalIds = new Set<string>();
  const modalTriggers = new Map<number, string>();
  const modalClosers = new Set<number>();
  const subComponents: DiscoveredSubComponentSpec[] = [];
  const formFields = new Map<number, DiscoveredFormField>();
  const usedFieldKeys = new Set<string>();
  const toggles = new Map<number, DiscoveredToggleSpec>();
  const usedToggleKeys = new Set<string>();
  let usesInternalLink = false;
  let usesImperativeRouter = false;

  const visitCollect = (nodes: HtmlAstNode[]) => {
    for (const n of nodes) {
      if (n.kind !== 'element') continue;
      const a = n.attrs;

      // View states
      const sv = (a['data-state-view'] || '').trim().toLowerCase();
      if (sv === 'populated' || sv === 'empty' || sv === 'loading' || sv === 'error') {
        viewStateSet.add(sv);
      }

      // Tabs
      const role = (a.role || '').trim().toLowerCase();
      const dataTab = (a['data-tab'] || a['data-tab-target'] || '').trim();
      if (role === 'tab' || dataTab) {
        const tabKey =
          dataTab ||
          a['aria-controls']?.trim() ||
          a.id?.trim() ||
          toCamelCase(getElementTextPreview(n).slice(0, 20), `tab${tabIds.length + 1}`);
        if (tabKey) {
          if (!tabIds.includes(tabKey)) tabIds.push(tabKey);
          if (!defaultTab || a['aria-selected'] === 'true' || /\bactive\b/i.test(a.class || '')) {
            if (!defaultTab || a['aria-selected'] === 'true') defaultTab = tabKey;
          }
          tabTriggers.set(n.uid, tabKey);
        }
      }
      const panelKey = (a['data-tab-panel'] || (role === 'tabpanel' ? a.id || a['aria-labelledby'] : '') || '').trim();
      if (panelKey) {
        tabPanels.set(n.uid, panelKey);
        if (!tabIds.includes(panelKey)) tabIds.push(panelKey);
      }

      // Form fields
      if (n.tagName === 'input' || n.tagName === 'textarea' || n.tagName === 'select') {
        const inputType = (a.type || 'text').toLowerCase();
        if (inputType !== 'submit' && inputType !== 'button' && inputType !== 'hidden' && inputType !== 'file') {
          const baseKey = toCamelCase(
            a.name || a.id || a.placeholder?.slice(0, 18) || `${n.tagName}_${formFields.size + 1}`,
            `field${formFields.size + 1}`
          );
          let key = baseKey;
          let seq = 2;
          while (usedFieldKeys.has(key)) {
            key = `${baseKey}${seq}`;
            seq += 1;
          }
          usedFieldKeys.add(key);
          const isCheckbox = inputType === 'checkbox';
          let initialValue = a.value || '';
          if (n.tagName === 'textarea' && !initialValue) {
            initialValue = getElementTextPreview(n);
          }
          if (n.tagName === 'select' && !initialValue) {
            for (const ch of n.children) {
              if (ch.kind === 'element' && ch.tagName === 'option') {
                if ('selected' in ch.attrs || !initialValue) {
                  initialValue = ch.attrs.value ?? getElementTextPreview(ch);
                }
              }
            }
          }
          formFields.set(n.uid, {
            key,
            initialValue: isCheckbox ? String('checked' in a) : initialValue,
            isCheckbox,
          });
        }
      }

      // Interactive aria-pressed toggles
      if (n.tagName === 'button' && ('aria-pressed' in a || 'data-toggle' in a)) {
        const baseKey = toCamelCase(
          a['data-toggle'] || a.id || getElementTextPreview(n).slice(0, 18) || `toggle${toggles.size + 1}`,
          `toggle${toggles.size + 1}`
        );
        let key = baseKey;
        let seq = 2;
        while (usedToggleKeys.has(key)) {
          key = `${baseKey}${seq}`;
          seq += 1;
        }
        usedToggleKeys.add(key);
        toggles.set(n.uid, {
          key,
          initialPressed: a['aria-pressed'] === 'true',
        });
      }

      // Navigation detection
      const navTarget = a['data-nav-target'];
      const hrefTarget = n.tagName === 'a' ? a.href : undefined;
      const hasExternalAnchorHref = n.tagName === 'a' && isExternalHrefTarget(hrefTarget);
      if (!hasExternalAnchorHref && navTarget && resolveInternalRouteTarget(navTarget, routeByScreenFile)) {
        if (n.tagName === 'a') usesInternalLink = true;
        else usesImperativeRouter = true;
      } else if (!hasExternalAnchorHref && hrefTarget && resolveInternalRouteTarget(hrefTarget, routeByScreenFile)) {
        usesInternalLink = true;
      }

      visitCollect(n.children);
    }
  };

  visitCollect(astNodes);

  // Pass 2: Extract Modals/Drawers (`<dialog>`, `[role="dialog"]`, `[data-modal]`, `[data-drawer]`)
  const stripAndCollectModals = (nodes: HtmlAstNode[]): HtmlAstNode[] => {
    const kept: HtmlAstNode[] = [];
    for (const n of nodes) {
      if (n.kind !== 'element') {
        kept.push(n);
        continue;
      }
      const a = n.attrs;
      const role = (a.role || '').trim().toLowerCase();
      const isModal =
        n.tagName === 'dialog' ||
        role === 'dialog' ||
        role === 'alertdialog' ||
        'data-modal' in a ||
        'data-drawer' in a;
      if (isModal && modals.length < 6) {
        const modalId =
          (a['data-modal'] || a['data-drawer'] || a.id || `modal-${modals.length + 1}`).trim() ||
          `modal-${modals.length + 1}`;
        if (!modalIds.has(modalId)) {
          modalIds.add(modalId);
          const compName = claimUniqueIdentifier(
            toPascalCase(`${screenPrefix}-${modalId}-Modal`, 'ModalDialog'),
            usedGlobalCompNames
          );
          modals.push({
            id: modalId,
            componentName: compName,
            title: modalId,
            node: {
              ...n,
              children: stripAndCollectModals(n.children),
            },
          });
          continue;
        }
      }
      kept.push({
        ...n,
        children: stripAndCollectModals(n.children),
      });
    }
    return kept;
  };

  let remainingNodes = stripAndCollectModals(astNodes);

  // Link modal open/close triggers across remaining nodes & modal trees
  const bindModalTriggers = (nodes: HtmlAstNode[], insideModalId?: string) => {
    for (const n of nodes) {
      if (n.kind !== 'element') continue;
      const a = n.attrs;
      const explicitOpen =
        a['data-modal-open'] ||
        a['data-open-modal'] ||
        a['data-drawer-open'] ||
        a['data-target-modal'] ||
        (a['aria-haspopup'] === 'dialog' ? a['aria-controls'] || modals[0]?.id : '') ||
        (a.onclick && modals.find((m) => a.onclick!.includes(m.id))?.id) ||
        (a.onclick && /(?:showModal|openModal|openDrawer)/i.test(a.onclick) ? modals[0]?.id : '');
      if (explicitOpen && modalIds.has(explicitOpen)) {
        modalTriggers.set(n.uid, explicitOpen);
      }
      const isClose =
        'data-modal-close' in a ||
        'data-close-modal' in a ||
        'data-dismiss' in a ||
        (insideModalId &&
          n.tagName === 'button' &&
          (/^(?:close|cancel|取消|关闭|×|✕)$/i.test(getElementTextPreview(n)) ||
            /\bclose\b/i.test(a['aria-label'] || '') ||
            (a.onclick && /(?:close|hide|dismiss)/i.test(a.onclick))));
      if (isClose) {
        modalClosers.add(n.uid);
      }
      bindModalTriggers(n.children, insideModalId);
    }
  };
  bindModalTriggers(remainingNodes);
  for (const m of modals) {
    bindModalTriggers(m.node.children, m.id);
  }

  // Pass 3: Extract top-level semantic layout subcomponents (`<header>`, `<aside>`, `<footer>`, `[data-component]`)
  // when they don't carry page-local form/tab state bindings so child components stay clean & pure!
  const nodeUsesLocalPageState = (node: HtmlAstNode): boolean => {
    if (node.kind !== 'element') return false;
    if (
      formFields.has(node.uid) ||
      toggles.has(node.uid) ||
      tabTriggers.has(node.uid) ||
      tabPanels.has(node.uid) ||
      'data-state-view' in node.attrs
    ) {
      return true;
    }
    return node.children.some(nodeUsesLocalPageState);
  };

  const decomposeTopLevelSections = (nodes: HtmlAstNode[]): HtmlAstNode[] => {
    // Unwrap single wrapper `<div class="app|shell|layout|page">` if present
    const elementChildren = nodes.filter((n): n is HtmlAstElement => n.kind === 'element');
    if (
      elementChildren.length === 1 &&
      (elementChildren[0]!.tagName === 'div' || elementChildren[0]!.tagName === 'main') &&
      elementChildren[0]!.children.filter((c) => c.kind === 'element').length >= 2
    ) {
      return nodes.map((n) =>
        n.kind === 'element'
          ? { ...n, children: decomposeTopLevelSections(n.children) }
          : n
      );
    }

    const usedCompNames = new Set<string>();
    const mapLevel = (levelNodes: HtmlAstNode[], allowLayoutLandmark: boolean): HtmlAstNode[] =>
      levelNodes.map((n) => {
        if (n.kind !== 'element' || subComponents.length >= 6) return n;
        const customCompAttr = (n.attrs['data-component'] || '').trim();
        const roleKind: DiscoveredSubComponentSpec['roleKind'] | null = customCompAttr
          ? 'section'
          : allowLayoutLandmark && n.tagName === 'header'
            ? 'header'
            : allowLayoutLandmark && n.tagName === 'aside'
              ? 'sidebar'
              : allowLayoutLandmark && n.tagName === 'footer'
                ? 'footer'
                : null;
        if (!roleKind || nodeUsesLocalPageState(n) || n.children.filter((c) => c.kind === 'element').length === 0) {
          if (n.tagName === 'main' || n.tagName === 'div') {
            return { ...n, children: mapLevel(n.children, false) };
          }
          return n;
        }

        const rawLabel =
          customCompAttr ||
          (roleKind === 'header'
            ? `${screenPrefix}Header`
            : roleKind === 'sidebar'
              ? `${screenPrefix}Sidebar`
              : `${screenPrefix}Footer`);
        const baseCompName = toPascalCase(rawLabel, `${screenPrefix}Section`);
        let compName = baseCompName;
        if (usedCompNames.has(compName) || usedGlobalCompNames.has(compName)) {
          const prefixed = customCompAttr
            ? toPascalCase(`${screenPrefix}-${customCompAttr}`, `${screenPrefix}Section`)
            : baseCompName;
          compName = claimUniqueIdentifier(prefixed, usedGlobalCompNames);
        } else {
          usedGlobalCompNames.add(compName);
        }
        usedCompNames.add(compName);
        const placeholderId = `subcomp-${subComponents.length + 1}`;
        subComponents.push({
          id: placeholderId,
          componentName: compName,
          roleKind,
          node: n,
        });
        return {
          kind: 'element',
          uid: n.uid,
          tagName: `__hd_subcomp__:${placeholderId}`,
          attrs: {},
          booleanAttrs: new Set(),
          children: [],
        };
      });

    return mapLevel(nodes, true);
  };

  remainingNodes = decomposeTopLevelSections(remainingNodes);

  if (!defaultTab && tabIds.length > 0) {
    defaultTab = tabIds[0]!;
  }

  return {
    rootNodes: remainingNodes,
    machine: {
      viewStates: Array.from(viewStateSet),
      tabs: tabIds.length > 0 ? { defaultTab, tabIds } : null,
      modals,
      subComponents,
      formFields,
      toggles,
      modalTriggers,
      modalClosers,
      tabTriggers,
      tabPanels,
      storeBindings: discoverStoreBindingsFromScripts(rawHtml),
      usesInternalLink,
      usesImperativeRouter,
    },
  };
}

// ============================================================================
// 1. React / Next.js 15 App Router Interactive Componentized Compiler
// ============================================================================

function cssPropToJsxCamel(prop: string): string {
  const p = prop.trim();
  if (p.startsWith('--')) return p;
  const lower = p.toLowerCase();
  if (lower.startsWith('-ms-')) {
    return 'ms' + lower.slice(4).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase()).replace(/^([a-z])/, (_m, c: string) => c.toUpperCase());
  }
  return lower.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
}

function decodeHtmlAttrEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function splitCssDeclarations(rawStyle: string): string[] {
  const decoded = decodeHtmlAttrEntities(rawStyle);
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let parenDepth = 0;
  for (let i = 0; i < decoded.length; i += 1) {
    const ch = decoded[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && decoded[i + 1] === '*') {
      const endComment = decoded.indexOf('*/', i + 2);
      if (endComment < 0) break;
      i = endComment + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      cur += ch;
      continue;
    }
    if (ch === ';' && parenDepth === 0) {
      if (cur.trim()) out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function inlineStyleToJsx(rawStyle: string): string | null {
  const entries: string[] = [];
  let hasCustomProp = false;
  for (const decl of splitCssDeclarations(rawStyle)) {
    const idx = decl.indexOf(':');
    if (idx <= 0) continue;
    const rawKey = decl.slice(0, idx).trim();
    const rawVal = decl
      .slice(idx + 1)
      .replace(/\s*!important\s*$/i, '')
      .trim();
    if (!rawKey || !rawVal) continue;
    const jsxKey = cssPropToJsxCamel(rawKey);
    if (jsxKey.startsWith('--')) hasCustomProp = true;
    entries.push(`${JSON.stringify(jsxKey)}: ${JSON.stringify(rawVal)}`);
  }
  if (entries.length === 0) return null;
  return hasCustomProp
    ? `{{ ${entries.join(', ')} } as React.CSSProperties}`
    : `{{ ${entries.join(', ')} }}`;
}

function escapeJsxText(raw: string): string {
  if (!/[{}<>]/.test(raw)) return raw;
  return raw.replace(/[{}<>]/g, (ch) => {
    if (ch === '{') return "{'{'}";
    if (ch === '}') return "{'}'}";
    if (ch === '<') return "{'<'}";
    return "{'>'}";
  });
}

function formatJsxAttrVal(val: string): string {
  if (!val.includes('"') && !val.includes('\n') && !val.includes('\r')) {
    return `"${val}"`;
  }
  return `{${JSON.stringify(val)}}`;
}

interface RenderJsxContext {
  machine: ExtractedInteractiveMachine;
  routeByScreenFile: Map<string, string>;
  inChildComponent?: boolean;
  inSvg?: boolean;
  onOpenModalPropName?: string;
  onCloseModalPropName?: string;
}

function renderAstNodesToReactJsx(
  nodes: HtmlAstNode[],
  ctx: RenderJsxContext,
  indent = '      '
): string {
  const out: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'text') {
      const escaped = escapeJsxText(node.value);
      if (escaped.trim()) {
        out.push(`${indent}${escaped.trim()}`);
      }
      continue;
    }

    if (node.tagName.startsWith('__hd_subcomp__:')) {
      const subId = node.tagName.slice('__hd_subcomp__:'.length);
      const spec = ctx.machine.subComponents.find((s) => s.id === subId);
      if (spec) {
        const modalProp =
          ctx.machine.modals.length > 0 ? ' onOpenModal={(id) => setOpenModal(id)}' : '';
        out.push(`${indent}<${spec.componentName}${modalProp} />`);
      }
      continue;
    }

    const a = node.attrs;
    const stateView = (a['data-state-view'] || '').trim().toLowerCase();
    const tabPanelId = ctx.machine.tabPanels.get(node.uid);
    const tabTriggerId = ctx.machine.tabTriggers.get(node.uid);
    const modalOpenId = ctx.machine.modalTriggers.get(node.uid);
    const isModalCloser = ctx.machine.modalClosers.has(node.uid);
    const formField = ctx.machine.formFields.get(node.uid);
    const toggleSpec = ctx.machine.toggles.get(node.uid);

    let effectiveTag = node.tagName === 'dialog' ? 'div' : node.tagName;
    const nodeInSvg = Boolean(ctx.inSvg || node.tagName.toLowerCase() === 'svg');
    const navTarget = a['data-nav-target'];
    const hasExternalAnchorHref = node.tagName === 'a' && isExternalHrefTarget(a.href);
    const resolvedNavRoute = hasExternalAnchorHref
      ? null
      : resolveInternalRouteTarget(navTarget, ctx.routeByScreenFile) ||
        (node.tagName === 'a'
          ? resolveInternalRouteTarget(a.href, ctx.routeByScreenFile)
          : null);

    if (node.tagName === 'a' && resolvedNavRoute) {
      effectiveTag = 'Link';
    }

    const jsxAttrs: string[] = [];
    for (const [rawAttr, rawVal] of Object.entries(a)) {
      const lower = rawAttr.toLowerCase();
      if (/^on[a-z]+$/.test(lower)) continue;
      if (node.tagName === 'option' && lower === 'selected') continue;
      if (node.tagName === 'table' && lower === 'border') continue;
      if (formField && (lower === 'value' || lower === 'checked')) continue;
      if (toggleSpec && lower === 'aria-pressed') continue;
      if (tabTriggerId && lower === 'aria-selected') continue;
      if (effectiveTag === 'Link' && lower === 'href') continue;

      if (lower === 'style') {
        const styleObj = inlineStyleToJsx(rawVal);
        if (styleObj) jsxAttrs.push(`style=${styleObj}`);
        continue;
      }
      if (lower.startsWith('data-') || lower.startsWith('aria-')) {
        jsxAttrs.push(
          node.booleanAttrs.has(rawAttr) && !rawVal
            ? rawAttr
            : `${rawAttr}=${formatJsxAttrVal(rawVal)}`
        );
        continue;
      }

      const mapped = toReactJsxAttrName(rawAttr, nodeInSvg);
      if (NUMERIC_JSX_ATTRS.has(mapped)) {
        const n = Number(rawVal.trim());
        if (Number.isFinite(n)) jsxAttrs.push(`${mapped}={${n}}`);
        continue;
      }
      if (node.booleanAttrs.has(rawAttr)) {
        jsxAttrs.push(mapped);
      } else {
        jsxAttrs.push(`${mapped}=${formatJsxAttrVal(rawVal)}`);
      }
    }

    if (effectiveTag === 'Link' && resolvedNavRoute) {
      jsxAttrs.unshift(`href=${formatJsxAttrVal(resolvedNavRoute)}`);
    }

    // Wire interactive handlers & bindings
    if (tabTriggerId && !ctx.inChildComponent) {
      jsxAttrs.push(`aria-selected={activeTab === ${JSON.stringify(tabTriggerId)}}`);
      jsxAttrs.push(`onClick={() => setActiveTab(${JSON.stringify(tabTriggerId)})}`);
    } else if (modalOpenId) {
      const openFn = ctx.onOpenModalPropName
        ? `${ctx.onOpenModalPropName}?.(${JSON.stringify(modalOpenId)})`
        : `setOpenModal(${JSON.stringify(modalOpenId)})`;
      jsxAttrs.push(`onClick={() => ${openFn}}`);
    } else if (isModalCloser && ctx.onCloseModalPropName) {
      jsxAttrs.push(`onClick={${ctx.onCloseModalPropName}}`);
    } else if (toggleSpec && !ctx.inChildComponent) {
      jsxAttrs.push(`aria-pressed={Boolean(toggles.${toggleSpec.key})}`);
      jsxAttrs.push(
        `onClick={() => setToggles((prev) => ({ ...prev, ${toggleSpec.key}: !prev.${toggleSpec.key} }))}`
      );
    } else if (effectiveTag !== 'Link' && resolvedNavRoute) {
      jsxAttrs.push(`onClick={() => router.push(${JSON.stringify(resolvedNavRoute)})}`);
    }

    if (formField && !ctx.inChildComponent) {
      if (formField.isCheckbox) {
        jsxAttrs.push(`checked={Boolean(formState.${formField.key})}`);
        jsxAttrs.push(
          `onChange={(e) => setFormState((prev) => ({ ...prev, ${formField.key}: e.target.checked }))}`
        );
      } else {
        jsxAttrs.push(`value={String(formState.${formField.key} ?? '')}`);
        jsxAttrs.push(
          `onChange={(e) => setFormState((prev) => ({ ...prev, ${formField.key}: e.target.value }))}`
        );
      }
    }

    const attrStr = jsxAttrs.length > 0 ? ` ${jsxAttrs.join(' ')}` : '';
    const isVoid = VOID_TAGS.has(node.tagName.toLowerCase()) && effectiveTag !== 'Link';
    const childCtx: RenderJsxContext = {
      ...ctx,
      inSvg: node.tagName.toLowerCase() === 'foreignobject' ? false : nodeInSvg,
    };

    let renderedEl: string;
    if (isVoid) {
      renderedEl = `${indent}<${effectiveTag}${attrStr} />`;
    } else if (node.tagName === 'textarea' && formField && !ctx.inChildComponent) {
      renderedEl = `${indent}<textarea${attrStr} />`;
    } else {
      const inner = renderAstNodesToReactJsx(node.children, childCtx, `${indent}  `);
      renderedEl = inner
        ? `${indent}<${effectiveTag}${attrStr}>\n${inner}\n${indent}</${effectiveTag}>`
        : `${indent}<${effectiveTag}${attrStr} />`;
    }

    // Conditional state-machine wrappers (`viewState` / `activeTab`)
    if (
      !ctx.inChildComponent &&
      (stateView === 'populated' ||
        stateView === 'empty' ||
        stateView === 'loading' ||
        stateView === 'error')
    ) {
      out.push(
        `${indent}{viewState === ${JSON.stringify(stateView)} && (\n  ${renderedEl.trimStart()}\n${indent})}`
      );
    } else if (!ctx.inChildComponent && tabPanelId) {
      out.push(
        `${indent}{activeTab === ${JSON.stringify(tabPanelId)} && (\n  ${renderedEl.trimStart()}\n${indent})}`
      );
    } else {
      out.push(renderedEl);
    }
  }
  return out.join('\n');
}

export interface CompiledNextJsScreenResult {
  pagePath: string;
  route: string;
  componentName: string;
  pageTsx: string;
  childComponents: Array<{ path: string; componentName: string; code: string }>;
  extractedStyleCss: string;
}

export function buildInteractiveNextJsScreen(opts: {
  project: ProjectRecord;
  filePath: string;
  tokensCss: string;
  designSystemLabel?: string;
  usedChildComponentNames?: Set<string>;
}): CompiledNextJsScreenResult {
  const normalized = normalizeProjectScreens(opts.project);
  const plan = resolveProjectScreenExportPlan(normalized);
  const routeByScreenFile = plan.routeByScreenFile;
  const entryFp = resolveEntryScreenFilePath(normalized);
  if (!routeByScreenFile.has(opts.filePath)) {
    routeByScreenFile.set(opts.filePath, screenFilePathToRoute(opts.filePath, entryFp));
  }

  const rawHtml = normalized.files[opts.filePath] || '';
  const styleBlocks = Array.from(rawHtml.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi))
    .map((m) => m[1]?.trim() || '')
    .filter(Boolean);
  const bodyMatch = rawHtml.match(/<body([^>]*)>([\s\S]*?)<\/body>/i);
  const bodyAttrs = bodyMatch ? bodyMatch[1] || '' : '';
  const bodyClassMatch = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(bodyAttrs);
  const bodyClass = (bodyClassMatch?.[1] ?? bodyClassMatch?.[2] ?? '').trim();
  const bodyHtml = bodyMatch ? bodyMatch[2] || '' : rawHtml;

  const baseName = opts.filePath.replace(/\.html?$/i, '') || 'index';
  const spec = plan.byFile.get(opts.filePath);
  const compName =
    spec?.nextPageComponentName ||
    toPascalCase(`${normalized.slug}-${baseName}-Page`, 'PrototypePage');
  const screenPrefix = spec?.screenPrefix || toPascalCase(baseName, 'Screen');

  const usedCompNames = opts.usedChildComponentNames ?? new Set<string>();
  for (const reserved of RESERVED_COMPONENT_IDENTIFIERS) usedCompNames.add(reserved);
  for (const s of plan.byFile.values()) usedCompNames.add(s.nextPageComponentName);
  usedCompNames.add(compName);

  const ast = parseHtmlFragmentToAst(bodyHtml);
  const { rootNodes, machine } = extractInteractiveMachine(
    ast,
    rawHtml,
    screenPrefix,
    routeByScreenFile,
    usedCompNames
  );

  const childComponents: Array<{ path: string; componentName: string; code: string }> = [];

  // Build decomposed layout child components (`components/<Name>.tsx`)
  for (const sub of machine.subComponents) {
    const subJsx = renderAstNodesToReactJsx(
      [sub.node],
      {
        machine,
        routeByScreenFile,
        inChildComponent: true,
        onOpenModalPropName: machine.modals.length > 0 ? 'onOpenModal' : undefined,
      },
      '    '
    );
    const needsRouter = subJsx.includes('router.push(');
    const needsLink = /<Link\b/.test(subJsx);
    const propsInterface =
      machine.modals.length > 0
        ? `\nexport interface ${sub.componentName}Props {\n  onOpenModal?: (modalId: string) => void;\n}\n`
        : '';
    const fnSig =
      machine.modals.length > 0
        ? `export function ${sub.componentName}({ onOpenModal }: ${sub.componentName}Props)`
        : `export function ${sub.componentName}()`;

    const subCode = `'use client';

import React from 'react';${needsLink ? "\nimport Link from 'next/link';" : ''}${
      needsRouter ? "\nimport { useRouter } from 'next/navigation';" : ''
    }${propsInterface}
${fnSig} {${needsRouter ? '\n  const router = useRouter();' : ''}
  return (
${subJsx || '    <div />'}
  );
}

export default ${sub.componentName};
`;
    childComponents.push({
      path: `nextjs/components/${sub.componentName}.tsx`,
      componentName: sub.componentName,
      code: subCode,
    });
  }

  // Build extracted Modal / Drawer child components (`components/<ModalName>.tsx`)
  for (const mod of machine.modals) {
    const modJsx = renderAstNodesToReactJsx(
      [mod.node],
      {
        machine,
        routeByScreenFile,
        inChildComponent: true,
        onCloseModalPropName: 'onClose',
      },
      '      '
    );
    const needsLink = /<Link\b/.test(modJsx);
    const needsRouter = modJsx.includes('router.push(');
    const modCode = `'use client';

import React, { useEffect } from 'react';${needsLink ? "\nimport Link from 'next/link';" : ''}${
      needsRouter ? "\nimport { useRouter } from 'next/navigation';" : ''
    }

export interface ${mod.componentName}Props {
  open: boolean;
  onClose: () => void;
}

export function ${mod.componentName}({ open, onClose }: ${mod.componentName}Props) {${
      needsRouter ? '\n  const router = useRouter();' : ''
    }
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      data-modal-id=${JSON.stringify(mod.id)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
${modJsx}
    </div>
  );
}

export default ${mod.componentName};
`;
    childComponents.push({
      path: `nextjs/components/${mod.componentName}.tsx`,
      componentName: mod.componentName,
      code: modCode,
    });
  }

  const pageBodyJsx = renderAstNodesToReactJsx(
    rootNodes,
    { machine, routeByScreenFile },
    '      '
  );

  const needsUseState =
    machine.viewStates.length > 0 ||
    Boolean(machine.tabs) ||
    machine.modals.length > 0 ||
    machine.formFields.size > 0 ||
    machine.toggles.size > 0;
  const needsLink = /<Link\b/.test(pageBodyJsx);
  const needsRouter = pageBodyJsx.includes('router.push(');
  const route = routeByScreenFile.get(opts.filePath) || '/';
  const depthSegments = route === '/' ? 0 : route.split('/').filter(Boolean).length;
  const relCompPrefix = depthSegments === 0 ? '../components' : `${'../'.repeat(depthSegments + 1)}components`;
  const relLibPrefix = depthSegments === 0 ? '../lib' : `${'../'.repeat(depthSegments + 1)}lib`;

  const imports: string[] = [
    needsUseState ? "import React, { useState } from 'react';" : "import React from 'react';",
  ];
  if (needsLink) imports.push("import Link from 'next/link';");
  if (needsRouter) imports.push("import { useRouter } from 'next/navigation';");
  if (machine.storeBindings.length > 0) {
    imports.push(`import { useHiDesignStore } from '${relLibPrefix}/useHiDesignStore';`);
  }
  for (const child of childComponents) {
    imports.push(`import { ${child.componentName} } from '${relCompPrefix}/${child.componentName}';`);
  }

  const stateHooks: string[] = [];
  if (needsRouter) {
    stateHooks.push('  const router = useRouter();');
  }
  if (machine.viewStates.length > 0) {
    const initialViewState: PrototypeViewState = machine.viewStates.includes('populated')
      ? 'populated'
      : machine.viewStates[0]!;
    stateHooks.push(
      `  const [viewState, setViewState] = useState<'populated' | 'empty' | 'loading' | 'error'>(${JSON.stringify(
        initialViewState
      )});`
    );
  }
  if (machine.tabs) {
    stateHooks.push(
      `  const [activeTab, setActiveTab] = useState<string>(${JSON.stringify(
        machine.tabs.defaultTab
      )});`
    );
  }
  if (machine.modals.length > 0) {
    stateHooks.push('  const [openModal, setOpenModal] = useState<string | null>(null);');
  }
  if (machine.formFields.size > 0) {
    const fieldEntries = Array.from(machine.formFields.values()).map((f) =>
      f.isCheckbox
        ? `${f.key}: ${f.initialValue === 'true'}`
        : `${f.key}: ${JSON.stringify(f.initialValue)}`
    );
    stateHooks.push(`  const [formState, setFormState] = useState({ ${fieldEntries.join(', ')} });`);
  }
  if (machine.toggles.size > 0) {
    const toggleEntries = Array.from(machine.toggles.values()).map(
      (t) => `${t.key}: ${t.initialPressed}`
    );
    stateHooks.push(`  const [toggles, setToggles] = useState({ ${toggleEntries.join(', ')} });`);
  }
  for (const sb of machine.storeBindings) {
    stateHooks.push(
      `  const [${sb.varName}, set${toPascalCase(sb.varName)}] = useHiDesignStore(${JSON.stringify(
        sb.key
      )}, ${sb.defaultLiteral});`
    );
  }

  const nextScreenDsOverride = isPrototypeDesignSystemOverridden(normalized);
  const themeAttrs = getHtmlThemeAttributes(
    normalized.productGraph.tweaks,
    opts.tokensCss,
    undefined,
    { designSystemOverride: nextScreenDsOverride }
  );
  const wrapperClass = [
    'min-h-screen w-full bg-[var(--bg)] text-[var(--fg,var(--ink))]',
    bodyClass,
    themeAttrs.hasDarkClass ? 'dark' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const wrapperThemeProps = [
    themeAttrs.isOverridingPolarity
      ? ` data-theme="${themeAttrs.effectivePolarity}" data-mode="${themeAttrs.effectivePolarity}"`
      : '',
    themeAttrs.designSystemOverride ? ' data-hidesign-ds-override="true"' : '',
  ].join('');

  const stateSwitcherJsx =
    machine.viewStates.length > 1
      ? `      <div className="sticky top-2 right-2 z-40 ml-auto flex w-fit items-center gap-1 rounded-lg border border-black/10 bg-white/90 p-1 text-xs shadow-sm backdrop-blur">
        {(['populated', 'empty', 'loading', 'error'] as const).map((st) => (
          <button
            key={st}
            type="button"
            onClick={() => setViewState(st)}
            className={viewState === st ? 'rounded bg-neutral-900 px-2 py-0.5 font-medium text-white' : 'rounded px-2 py-0.5 text-neutral-600'}
          >
            {st}
          </button>
        ))}
      </div>\n`
      : '';

  const modalInstancesJsx = machine.modals
    .map(
      (m) =>
        `      <${m.componentName} open={openModal === ${JSON.stringify(
          m.id
        )}} onClose={() => setOpenModal(null)} />`
    )
    .join('\n');

  const storeExposeComment =
    machine.storeBindings.length > 0
      ? `\n  void [${machine.storeBindings
          .map((s) => `${s.varName}, set${toPascalCase(s.varName)}`)
          .join(', ')}];`
      : '';

  const pageTsx = `'use client';

${imports.join('\n')}

export default function ${compName}() {
${stateHooks.join('\n')}${storeExposeComment}

  return (
    <div className=${formatJsxAttrVal(wrapperClass)}${wrapperThemeProps}>
${stateSwitcherJsx}${pageBodyJsx || '      <main />'}
${modalInstancesJsx ? `${modalInstancesJsx}\n` : ''}    </div>
  );
}
`;

  const pagePath =
    route === '/' ? 'nextjs/app/page.tsx' : `nextjs/app${route}/page.tsx`;

  return {
    pagePath,
    route,
    componentName: compName,
    pageTsx,
    childComponents,
    extractedStyleCss: styleBlocks.join('\n\n'),
  };
}

export function buildInteractiveNextJsBundle(opts: {
  project: ProjectRecord;
  tokensCss: string;
  designSystemLabel?: string;
}): Array<{ name: string; content: string }> {
  const normalized = normalizeProjectScreens(opts.project);
  const safePkg =
    normalized.slug
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/(^-|-$)/g, '') || 'hidesign-nextjs';

  const plan = resolveProjectScreenExportPlan(normalized);
  const orderedFiles = plan.orderedFiles;

  const entries: Array<{ name: string; content: string }> = [];
  const allScreenStyles: string[] = [];
  const seenComponentPaths = new Set<string>();
  const usedChildComponentNames = new Set<string>();

  for (const fp of orderedFiles) {
    const compiled = buildInteractiveNextJsScreen({
      project: normalized,
      filePath: fp,
      tokensCss: opts.tokensCss,
      designSystemLabel: opts.designSystemLabel,
      usedChildComponentNames,
    });
    entries.push({ name: compiled.pagePath, content: compiled.pageTsx });
    if (compiled.extractedStyleCss) {
      allScreenStyles.push(`/* Screen: ${fp} */\n${compiled.extractedStyleCss}`);
    }
    for (const child of compiled.childComponents) {
      if (!seenComponentPaths.has(child.path)) {
        seenComponentPaths.add(child.path);
        entries.push({ name: child.path, content: child.code });
      }
    }
  }

  const dsOverride = isPrototypeDesignSystemOverridden(normalized);
  const nextHtmlThemeAttrs = getHtmlThemeAttributes(
    normalized.productGraph.tweaks,
    opts.tokensCss,
    undefined,
    { designSystemOverride: dsOverride }
  );
  const nextHtmlProps = [
    nextHtmlThemeAttrs.hasDarkClass ? ' className="dark"' : '',
    nextHtmlThemeAttrs.isOverridingPolarity
      ? ` data-theme="${nextHtmlThemeAttrs.effectivePolarity}" data-mode="${nextHtmlThemeAttrs.effectivePolarity}"`
      : '',
  ].join('');
  const nextDsCompatCss = dsOverride
    ? buildPrototypeDesignSystemCompatCssForBundle(allScreenStyles)
    : '';
  const nextTweaksCss = buildExplicitTweaksCss(
    normalized.productGraph.tweaks,
    opts.tokensCss,
    undefined,
    { designSystemOverride: dsOverride }
  );
  const nextFontHrefs = collectBundleFontStylesheetHrefs(normalized.files, [
    nextTweaksCss,
    opts.tokensCss,
  ]);
  const nextHeadBlock =
    nextFontHrefs.length > 0
      ? `\n      <head>\n${nextFontHrefs
          .map((h) => `        <link rel="stylesheet" href=${JSON.stringify(h)} />`)
          .join('\n')}\n      </head>`
      : '';

  const globalsCss = hoistCssImportsInStyleText(
    [
      '@import "tailwindcss";',
      `/* Design System: ${opts.designSystemLabel || normalized.productGraph.designSystemSlug} */`,
      opts.tokensCss.trim(),
      BASE_TOKEN_ALIASES_CSS,
      DECLARATIVE_STATE_DEFAULT_CSS,
      ...allScreenStyles,
      nextDsCompatCss,
      nextTweaksCss,
    ]
      .filter(Boolean)
      .join('\n\n')
  );

  entries.push(
    {
      name: 'nextjs/package.json',
      content: JSON.stringify(
        {
          name: `${safePkg}-nextjs`,
          version: '0.1.0',
          private: true,
          scripts: {
            dev: 'next dev',
            build: 'next build',
            start: 'next start',
            typecheck: 'tsc --noEmit',
          },
          dependencies: {
            next: '^15.3.3',
            react: '^18.3.1',
            'react-dom': '^18.3.1',
          },
          devDependencies: {
            '@tailwindcss/postcss': '^4.1.7',
            '@types/node': '^22.15.0',
            '@types/react': '^18.3.20',
            '@types/react-dom': '^18.3.5',
            postcss: '^8.5.3',
            tailwindcss: '^4.1.7',
            typescript: '^5.8.3',
          },
        },
        null,
        2
      ),
    },
    {
      name: 'nextjs/tsconfig.json',
      content: JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2020',
            lib: ['dom', 'dom.iterable', 'esnext'],
            allowJs: true,
            skipLibCheck: true,
            strict: true,
            noEmit: true,
            esModuleInterop: true,
            module: 'esnext',
            moduleResolution: 'bundler',
            resolveJsonModule: true,
            isolatedModules: true,
            jsx: 'preserve',
            incremental: true,
          },
          include: ['next-env.d.ts', '**/*.ts', '**/*.tsx'],
          exclude: ['node_modules'],
        },
        null,
        2
      ),
    },
    {
      name: 'nextjs/postcss.config.mjs',
      content: `export default {\n  plugins: {\n    '@tailwindcss/postcss': {},\n  },\n};\n`,
    },
    {
      name: 'nextjs/next.config.ts',
      content: `import type { NextConfig } from 'next';\n\nconst nextConfig: NextConfig = {\n  reactStrictMode: true,\n};\n\nexport default nextConfig;\n`,
    },
    {
      name: 'nextjs/lib/useHiDesignStore.ts',
      content: `'use client';

import { useCallback, useSyncExternalStore } from 'react';

const STORAGE_KEY = '__hidesign_shared_store__';
const listeners = new Set<() => void>();
let memoryState: Record<string, unknown> = {};

function readSnapshot(): Record<string, unknown> {
  if (typeof window === 'undefined') return memoryState;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (raw) memoryState = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    // ignore storage errors
  }
  return memoryState;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useHiDesignStore<T>(
  key: string,
  initialValue: T
): [T, (next: T) => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => {
      const snap = readSnapshot();
      return (key in snap ? (snap[key] as T) : initialValue);
    },
    () => initialValue
  );

  const setValue = useCallback(
    (next: T) => {
      memoryState = { ...readSnapshot(), [key]: next };
      try {
        window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(memoryState));
      } catch {
        // ignore storage errors
      }
      for (const fn of listeners) fn();
    },
    [key]
  );

  return [value, setValue];
}
`,
    },
    {
      name: 'nextjs/app/globals.css',
      content: `${globalsCss}\n`,
    },
    {
      name: 'nextjs/app/layout.tsx',
      content: `import React from 'react';
import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: ${JSON.stringify(normalized.name)},
  description: ${JSON.stringify((normalized.productGraph.brief || '').slice(0, 160))},
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN"${nextHtmlProps}>${nextHeadBlock}
      <body>{children}</body>
    </html>
  );
}
`,
    },
    {
      name: 'nextjs/README.md',
      content: `# ${normalized.name} — Next.js 15 Interactive Handoff

Generated by **HiDesign** (Next.js 15 App Router + TypeScript + Tailwind CSS v4 + Design Tokens).

## Quickstart

\`\`\`bash
cd nextjs
npm install
npm run dev
\`\`\`
`,
    }
  );

  return entries;
}

// ============================================================================
// 2. Vue 3 (<script setup lang="ts"> + Vue Router 4 + Tailwind v4) Compiler
// ============================================================================

function escapeVueMustacheText(raw: string): string {
  if (!raw.includes('{{') && !raw.includes('}}')) return raw;
  return raw.replace(/\{\{/g, '&#123;&#123;').replace(/\}\}/g, '&#125;&#125;');
}

interface RenderVueContext {
  machine: ExtractedInteractiveMachine;
  routeByScreenFile: Map<string, string>;
  inChildComponent?: boolean;
  inSvg?: boolean;
  emitOpenModal?: boolean;
  emitCloseModal?: boolean;
}

function renderAstNodesToVueTemplate(
  nodes: HtmlAstNode[],
  ctx: RenderVueContext,
  indent = '    '
): string {
  const out: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'text') {
      const escaped = escapeVueMustacheText(node.value);
      if (escaped.trim()) {
        out.push(`${indent}${escaped.trim()}`);
      }
      continue;
    }

    if (node.tagName.startsWith('__hd_subcomp__:')) {
      const subId = node.tagName.slice('__hd_subcomp__:'.length);
      const spec = ctx.machine.subComponents.find((s) => s.id === subId);
      if (spec) {
        const modalBinding =
          ctx.machine.modals.length > 0 ? ' @open-modal="(id) => (openModal = id)"' : '';
        out.push(`${indent}<${spec.componentName}${modalBinding} />`);
      }
      continue;
    }

    const a = node.attrs;
    const stateView = (a['data-state-view'] || '').trim().toLowerCase();
    const tabPanelId = ctx.machine.tabPanels.get(node.uid);
    const tabTriggerId = ctx.machine.tabTriggers.get(node.uid);
    const modalOpenId = ctx.machine.modalTriggers.get(node.uid);
    const isModalCloser = ctx.machine.modalClosers.has(node.uid);
    const formField = ctx.machine.formFields.get(node.uid);
    const toggleSpec = ctx.machine.toggles.get(node.uid);

    let effectiveTag = node.tagName === 'dialog' ? 'div' : node.tagName;
    const nodeInSvg = Boolean(ctx.inSvg || node.tagName.toLowerCase() === 'svg');
    const navTarget = a['data-nav-target'];
    const hasExternalAnchorHref = node.tagName === 'a' && isExternalHrefTarget(a.href);
    const resolvedNavRoute = hasExternalAnchorHref
      ? null
      : resolveInternalRouteTarget(navTarget, ctx.routeByScreenFile) ||
        (node.tagName === 'a'
          ? resolveInternalRouteTarget(a.href, ctx.routeByScreenFile)
          : null);

    if (node.tagName === 'a' && resolvedNavRoute) {
      effectiveTag = 'RouterLink';
    }

    const vueAttrs: string[] = [];

    if (
      !ctx.inChildComponent &&
      (stateView === 'populated' ||
        stateView === 'empty' ||
        stateView === 'loading' ||
        stateView === 'error')
    ) {
      vueAttrs.push(`v-if="viewState === '${stateView}'"`);
    } else if (!ctx.inChildComponent && tabPanelId) {
      vueAttrs.push(`v-if="activeTab === ${JSON.stringify(tabPanelId).replace(/"/g, "'")}"`);
    }

    if (effectiveTag === 'RouterLink' && resolvedNavRoute) {
      vueAttrs.push(`to="${resolvedNavRoute.replace(/"/g, '&quot;')}"`);
    }

    for (const [rawAttr, rawVal] of Object.entries(a)) {
      const lower = rawAttr.toLowerCase();
      if (/^on[a-z]+$/.test(lower)) continue;
      if (formField && (lower === 'value' || lower === 'checked')) continue;
      if (toggleSpec && lower === 'aria-pressed') continue;
      if (tabTriggerId && lower === 'aria-selected') continue;
      if (effectiveTag === 'RouterLink' && lower === 'href') continue;

      const outAttr =
        lower.startsWith('data-') || lower.startsWith('aria-')
          ? rawAttr
          : normalizeSvgCamelAttr(rawAttr, nodeInSvg);
      if (node.booleanAttrs.has(rawAttr) && !rawVal) {
        vueAttrs.push(outAttr);
      } else {
        vueAttrs.push(`${outAttr}="${rawVal.replace(/"/g, '&quot;')}"`);
      }
    }

    if (tabTriggerId && !ctx.inChildComponent) {
      const sq = `'${tabTriggerId.replace(/'/g, "\\'")}'`;
      vueAttrs.push(`:aria-selected="activeTab === ${sq}"`);
      vueAttrs.push(`@click="activeTab = ${sq}"`);
    } else if (modalOpenId) {
      const sq = `'${modalOpenId.replace(/'/g, "\\'")}'`;
      vueAttrs.push(
        ctx.emitOpenModal ? `@click="emit('openModal', ${sq})"` : `@click="openModal = ${sq}"`
      );
    } else if (isModalCloser && ctx.emitCloseModal) {
      vueAttrs.push(`@click="emit('close')"`);
    } else if (toggleSpec && !ctx.inChildComponent) {
      vueAttrs.push(`:aria-pressed="toggles.${toggleSpec.key}"`);
      vueAttrs.push(`@click="toggles.${toggleSpec.key} = !toggles.${toggleSpec.key}"`);
    } else if (effectiveTag !== 'RouterLink' && resolvedNavRoute) {
      const sq = `'${resolvedNavRoute.replace(/'/g, "\\'")}'`;
      vueAttrs.push(`@click="router.push(${sq})"`);
    }

    if (formField && !ctx.inChildComponent) {
      vueAttrs.push(`v-model="formState.${formField.key}"`);
    }

    const attrStr = vueAttrs.length > 0 ? ` ${vueAttrs.join(' ')}` : '';
    const isVoid = VOID_TAGS.has(node.tagName.toLowerCase()) && effectiveTag !== 'RouterLink';
    const childCtx: RenderVueContext = {
      ...ctx,
      inSvg: node.tagName.toLowerCase() === 'foreignobject' ? false : nodeInSvg,
    };

    if (isVoid || (node.tagName === 'textarea' && formField && !ctx.inChildComponent)) {
      out.push(`${indent}<${effectiveTag}${attrStr} />`);
    } else {
      const inner = renderAstNodesToVueTemplate(node.children, childCtx, `${indent}  `);
      out.push(
        inner
          ? `${indent}<${effectiveTag}${attrStr}>\n${inner}\n${indent}</${effectiveTag}>`
          : `${indent}<${effectiveTag}${attrStr}></${effectiveTag}>`
      );
    }
  }
  return out.join('\n');
}

export interface CompiledVue3ScreenResult {
  viewPath: string;
  route: string;
  viewName: string;
  sfcCode: string;
  childComponents: Array<{ path: string; componentName: string; code: string }>;
}

export function buildInteractiveVue3Sfc(opts: {
  project: ProjectRecord;
  filePath: string;
  tokensCss: string;
  designSystemLabel?: string;
  standaloneStyles?: boolean;
  usedChildComponentNames?: Set<string>;
}): CompiledVue3ScreenResult {
  const normalized = normalizeProjectScreens(opts.project);
  const plan = resolveProjectScreenExportPlan(normalized);
  const routeByScreenFile = plan.routeByScreenFile;
  const entryFp = resolveEntryScreenFilePath(normalized);
  if (!routeByScreenFile.has(opts.filePath)) {
    routeByScreenFile.set(opts.filePath, screenFilePathToRoute(opts.filePath, entryFp));
  }

  const rawHtml = normalized.files[opts.filePath] || '';
  const styleBlocks = Array.from(rawHtml.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi))
    .map((m) => m[1]?.trim() || '')
    .filter(Boolean);
  const bodyMatch = rawHtml.match(/<body([^>]*)>([\s\S]*?)<\/body>/i);
  const bodyAttrs = bodyMatch ? bodyMatch[1] || '' : '';
  const bodyClassMatch = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(bodyAttrs);
  const bodyClass = (bodyClassMatch?.[1] ?? bodyClassMatch?.[2] ?? '').trim();
  const bodyHtml = bodyMatch ? bodyMatch[2] || '' : rawHtml;

  const baseName = opts.filePath.replace(/\.html?$/i, '') || 'index';
  const spec = plan.byFile.get(opts.filePath);
  const viewName = spec?.vueViewName || toPascalCase(`${baseName}-View`, 'HomeView');
  const screenPrefix = spec?.screenPrefix || toPascalCase(baseName, 'Screen');

  const usedCompNames = opts.usedChildComponentNames ?? new Set<string>();
  for (const reserved of RESERVED_COMPONENT_IDENTIFIERS) usedCompNames.add(reserved);
  for (const s of plan.byFile.values()) usedCompNames.add(s.vueViewName);
  usedCompNames.add(viewName);

  const ast = parseHtmlFragmentToAst(bodyHtml);
  const { rootNodes, machine } = extractInteractiveMachine(
    ast,
    rawHtml,
    screenPrefix,
    routeByScreenFile,
    usedCompNames
  );

  const childComponents: Array<{ path: string; componentName: string; code: string }> = [];

  for (const sub of machine.subComponents) {
    const subTpl = renderAstNodesToVueTemplate(
      [sub.node],
      {
        machine,
        routeByScreenFile,
        inChildComponent: true,
        emitOpenModal: machine.modals.length > 0,
      },
      '  '
    );
    const needsRouter = subTpl.includes('router.push(');
    const needsRouterLink = /<RouterLink\b/.test(subTpl);
    const scriptLines: string[] = [];
    if (needsRouterLink || needsRouter) {
      scriptLines.push(
        `import { ${[needsRouterLink ? 'RouterLink' : '', needsRouter ? 'useRouter' : '']
          .filter(Boolean)
          .join(', ')} } from 'vue-router';`
      );
    }
    if (machine.modals.length > 0) {
      scriptLines.push('const emit = defineEmits<{ openModal: [modalId: string] }>();');
    }
    if (needsRouter) {
      scriptLines.push('const router = useRouter();');
    }
    const subSfc = `<script setup lang="ts">
${scriptLines.join('\n')}
</script>

<template>
${subTpl || '  <div></div>'}
</template>
`;
    childComponents.push({
      path: `vue/src/components/${sub.componentName}.vue`,
      componentName: sub.componentName,
      code: subSfc,
    });
  }

  for (const mod of machine.modals) {
    const modTpl = renderAstNodesToVueTemplate(
      [mod.node],
      {
        machine,
        routeByScreenFile,
        inChildComponent: true,
        emitCloseModal: true,
      },
      '    '
    );
    const needsRouter = modTpl.includes('router.push(');
    const needsRouterLink = /<RouterLink\b/.test(modTpl);
    const modSfc = `<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue';${
      needsRouterLink || needsRouter
        ? `\nimport { ${[needsRouterLink ? 'RouterLink' : '', needsRouter ? 'useRouter' : '']
            .filter(Boolean)
            .join(', ')} } from 'vue-router';`
        : ''
    }

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();${needsRouter ? '\nconst router = useRouter();' : ''}

function onKeyDown(e: KeyboardEvent) {
  if (props.open && e.key === 'Escape') emit('close');
}
onMounted(() => window.addEventListener('keydown', onKeyDown));
onUnmounted(() => window.removeEventListener('keydown', onKeyDown));
</script>

<template>
  <div
    v-if="props.open"
    role="dialog"
    aria-modal="true"
    data-modal-id="${mod.id.replace(/"/g, '&quot;')}"
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
    @click.self="emit('close')"
  >
${modTpl}
  </div>
</template>
`;
    childComponents.push({
      path: `vue/src/components/${mod.componentName}.vue`,
      componentName: mod.componentName,
      code: modSfc,
    });
  }

  const viewTpl = renderAstNodesToVueTemplate(rootNodes, { machine, routeByScreenFile }, '    ');
  const needsRef =
    machine.viewStates.length > 0 || Boolean(machine.tabs) || machine.modals.length > 0;
  const needsReactive = machine.formFields.size > 0 || machine.toggles.size > 0;
  const needsRouterLink = /<RouterLink\b/.test(viewTpl);
  const needsRouter = viewTpl.includes('router.push(');

  const vueImports: string[] = [];
  const vueFns = [needsRef ? 'ref' : '', needsReactive ? 'reactive' : ''].filter(Boolean);
  if (vueFns.length > 0) {
    vueImports.push(`import { ${vueFns.join(', ')} } from 'vue';`);
  }
  if (needsRouterLink || needsRouter) {
    vueImports.push(
      `import { ${[needsRouterLink ? 'RouterLink' : '', needsRouter ? 'useRouter' : '']
        .filter(Boolean)
        .join(', ')} } from 'vue-router';`
    );
  }
  if (machine.storeBindings.length > 0) {
    vueImports.push(`import { useHiDesignStore } from '../composables/useHiDesignStore';`);
  }
  for (const child of childComponents) {
    vueImports.push(`import ${child.componentName} from '../components/${child.componentName}.vue';`);
  }

  const setupBody: string[] = [];
  if (needsRouter) setupBody.push('const router = useRouter();');
  if (machine.viewStates.length > 0) {
    const initialState: PrototypeViewState = machine.viewStates.includes('populated')
      ? 'populated'
      : machine.viewStates[0]!;
    setupBody.push(
      `const viewState = ref<'populated' | 'empty' | 'loading' | 'error'>(${JSON.stringify(
        initialState
      )});`
    );
  }
  if (machine.tabs) {
    setupBody.push(`const activeTab = ref<string>(${JSON.stringify(machine.tabs.defaultTab)});`);
  }
  if (machine.modals.length > 0) {
    setupBody.push('const openModal = ref<string | null>(null);');
  }
  if (machine.formFields.size > 0) {
    const fields = Array.from(machine.formFields.values()).map((f) =>
      f.isCheckbox
        ? `${f.key}: ${f.initialValue === 'true'}`
        : `${f.key}: ${JSON.stringify(f.initialValue)}`
    );
    setupBody.push(`const formState = reactive({ ${fields.join(', ')} });`);
  }
  if (machine.toggles.size > 0) {
    const tgs = Array.from(machine.toggles.values()).map((t) => `${t.key}: ${t.initialPressed}`);
    setupBody.push(`const toggles = reactive({ ${tgs.join(', ')} });`);
  }
  if (machine.storeBindings.length > 0) {
    setupBody.push('const sharedStore = useHiDesignStore();');
    for (const sb of machine.storeBindings) {
      setupBody.push(
        `if (!( ${JSON.stringify(sb.key)} in sharedStore )) sharedStore[${JSON.stringify(
          sb.key
        )}] = ${sb.defaultLiteral};`
      );
    }
  }

  const vueScreenDsOverride = isPrototypeDesignSystemOverridden(normalized);
  const themeAttrs = getHtmlThemeAttributes(
    normalized.productGraph.tweaks,
    opts.tokensCss,
    undefined,
    { designSystemOverride: vueScreenDsOverride }
  );
  const wrapperClass = [
    'min-h-screen w-full bg-[var(--bg)] text-[var(--fg,var(--ink))]',
    bodyClass,
    themeAttrs.hasDarkClass ? 'dark' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const wrapperThemeAttrs = [
    themeAttrs.isOverridingPolarity
      ? ` data-theme="${themeAttrs.effectivePolarity}" data-mode="${themeAttrs.effectivePolarity}"`
      : '',
    themeAttrs.designSystemOverride ? ' data-hidesign-ds-override="true"' : '',
  ].join('');

  const stateSwitcherTpl =
    machine.viewStates.length > 1
      ? `    <div class="sticky top-2 right-2 z-40 ml-auto flex w-fit items-center gap-1 rounded-lg border border-black/10 bg-white/90 p-1 text-xs shadow-sm backdrop-blur">
      <button
        v-for="st in (['populated', 'empty', 'loading', 'error'] as const)"
        :key="st"
        type="button"
        :class="viewState === st ? 'rounded bg-neutral-900 px-2 py-0.5 font-medium text-white' : 'rounded px-2 py-0.5 text-neutral-600'"
        @click="viewState = st"
      >
        {{ st }}
      </button>
    </div>\n`
      : '';

  const modalInstancesTpl = machine.modals
    .map(
      (m) =>
        `    <${m.componentName} :open="openModal === '${m.id.replace(/'/g, "\\'")}'" @close="openModal = null" />`
    )
    .join('\n');

  const vueScreenDsCompatCss = vueScreenDsOverride
    ? buildPrototypeDesignSystemCompatCss(styleBlocks.join('\n\n'))
    : '';
  const vueScreenOverrideCss = buildExplicitTweaksCss(
    normalized.productGraph.tweaks,
    opts.tokensCss,
    undefined,
    { designSystemOverride: vueScreenDsOverride }
  );
  const styleContent = opts.standaloneStyles
    ? [
        `/* Design System: ${opts.designSystemLabel || normalized.productGraph.designSystemSlug} */`,
        opts.tokensCss.trim(),
        BASE_TOKEN_ALIASES_CSS,
        DECLARATIVE_STATE_DEFAULT_CSS,
        ...styleBlocks,
        vueScreenDsCompatCss,
        vueScreenOverrideCss,
      ]
        .filter(Boolean)
        .join('\n\n')
    : [...styleBlocks, vueScreenDsCompatCss, vueScreenOverrideCss].filter(Boolean).join('\n\n');

  const styleTag = styleContent ? `\n<style>\n${styleContent}\n</style>\n` : '';

  const sfcCode = `<script setup lang="ts">
${[...vueImports, ...(vueImports.length && setupBody.length ? [''] : []), ...setupBody].join('\n')}
</script>

<template>
  <div class="${wrapperClass.replace(/"/g, '&quot;')}"${wrapperThemeAttrs}>
${stateSwitcherTpl}${viewTpl || '    <main></main>'}
${modalInstancesTpl ? `${modalInstancesTpl}\n` : ''}  </div>
</template>
${styleTag}`;

  return {
    viewPath: `vue/src/views/${viewName}.vue`,
    route: routeByScreenFile.get(opts.filePath) || '/',
    viewName,
    sfcCode,
    childComponents,
  };
}

export function buildInteractiveVue3Bundle(opts: {
  project: ProjectRecord;
  tokensCss: string;
  designSystemLabel?: string;
}): Array<{ name: string; content: string }> {
  const normalized = normalizeProjectScreens(opts.project);
  const safePkg =
    normalized.slug
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/(^-|-$)/g, '') || 'hidesign-vue3';

  const plan = resolveProjectScreenExportPlan(normalized);
  const orderedFiles = plan.orderedFiles;

  const entries: Array<{ name: string; content: string }> = [];
  const routeDefs: Array<{ route: string; viewName: string; title: string }> = [];
  const seenCompPaths = new Set<string>();
  const usedChildComponentNames = new Set<string>();

  for (const fp of orderedFiles) {
    const compiled = buildInteractiveVue3Sfc({
      project: normalized,
      filePath: fp,
      tokensCss: opts.tokensCss,
      designSystemLabel: opts.designSystemLabel,
      standaloneStyles: false,
      usedChildComponentNames,
    });
    entries.push({ name: compiled.viewPath, content: compiled.sfcCode });
    const screenSpec = normalized.productGraph.screens.find((s) => s.filePath === fp);
    routeDefs.push({
      route: compiled.route,
      viewName: compiled.viewName,
      title: screenSpec?.title || fp.replace(/\.html?$/i, ''),
    });
    for (const child of compiled.childComponents) {
      if (!seenCompPaths.has(child.path)) {
        seenCompPaths.add(child.path);
        entries.push({ name: child.path, content: child.code });
      }
    }
  }

  const vueBundleDsOverride = isPrototypeDesignSystemOverridden(normalized);
  const vueHtmlThemeAttrs = getHtmlThemeAttributes(
    normalized.productGraph.tweaks,
    opts.tokensCss,
    undefined,
    { designSystemOverride: vueBundleDsOverride }
  );
  const vueHtmlAttrs = [
    vueHtmlThemeAttrs.hasDarkClass ? ' class="dark"' : '',
    vueHtmlThemeAttrs.isOverridingPolarity
      ? ` data-theme="${vueHtmlThemeAttrs.effectivePolarity}" data-mode="${vueHtmlThemeAttrs.effectivePolarity}"`
      : '',
  ].join('');
  const vueTweaksCss = buildExplicitTweaksCss(
    normalized.productGraph.tweaks,
    opts.tokensCss,
    undefined,
    { designSystemOverride: vueBundleDsOverride }
  );
  const vueFontHrefs = collectBundleFontStylesheetHrefs(normalized.files, [
    vueTweaksCss,
    opts.tokensCss,
  ]);
  const vueFontLinksHtml =
    vueFontHrefs.length > 0
      ? `\n${vueFontHrefs
          .map((h) => `    <link rel="stylesheet" href="${h.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" />`)
          .join('\n')}`
      : '';

  const tokensFileCss = hoistCssImportsInStyleText(
    [
      '@import "tailwindcss";',
      `/* Design System: ${opts.designSystemLabel || normalized.productGraph.designSystemSlug} */`,
      opts.tokensCss.trim(),
      BASE_TOKEN_ALIASES_CSS,
      DECLARATIVE_STATE_DEFAULT_CSS,
      vueTweaksCss,
    ]
      .filter(Boolean)
      .join('\n\n')
  );

  const routerImports = routeDefs
    .map((r) => `import ${r.viewName} from '../views/${r.viewName}.vue';`)
    .join('\n');
  const routerRecords = routeDefs
    .map(
      (r) =>
        `    { path: ${JSON.stringify(r.route)}, name: ${JSON.stringify(
          r.viewName
        )}, component: ${r.viewName} },`
    )
    .join('\n');

  entries.push(
    {
      name: 'vue/package.json',
      content: JSON.stringify(
        {
          name: `${safePkg}-vue3`,
          version: '0.1.0',
          private: true,
          type: 'module',
          scripts: {
            dev: 'vite',
            build: 'vue-tsc --noEmit && vite build',
            preview: 'vite preview',
          },
          dependencies: {
            vue: '^3.5.13',
            'vue-router': '^4.5.0',
          },
          devDependencies: {
            '@tailwindcss/vite': '^4.1.0',
            '@vitejs/plugin-vue': '^5.2.1',
            tailwindcss: '^4.1.0',
            typescript: '^5.8.3',
            vite: '^6.0.0',
            'vue-tsc': '^2.2.0',
          },
        },
        null,
        2
      ),
    },
    {
      name: 'vue/tsconfig.json',
      content: JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2020',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            jsx: 'preserve',
            skipLibCheck: true,
            noEmit: true,
            lib: ['ES2020', 'DOM', 'DOM.Iterable'],
          },
          include: ['src/**/*.ts', 'src/**/*.vue'],
        },
        null,
        2
      ),
    },
    {
      name: 'vue/vite.config.ts',
      content: `import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [vue(), tailwindcss()],
});
`,
    },
    {
      name: 'vue/index.html',
      content: `<!doctype html>
<html lang="zh-CN"${vueHtmlAttrs}>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${normalized.name.replace(/</g, '&lt;')}</title>${vueFontLinksHtml}
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`,
    },
    {
      name: 'vue/src/assets/tokens.css',
      content: `${tokensFileCss}\n`,
    },
    {
      name: 'vue/src/composables/useHiDesignStore.ts',
      content: `import { reactive, watch } from 'vue';

const STORAGE_KEY = '__hidesign_vue_store__';

function loadInitial(): Record<string, unknown> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const state = reactive<Record<string, unknown>>(loadInitial());

if (typeof window !== 'undefined') {
  watch(
    state,
    (val) => {
      try {
        window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(val));
      } catch {
        // ignore storage errors
      }
    },
    { deep: true }
  );
}

export function useHiDesignStore() {
  return state;
}
`,
    },
    {
      name: 'vue/src/router/index.ts',
      content: `import { createRouter, createWebHistory } from 'vue-router';
${routerImports}

export const router = createRouter({
  history: createWebHistory(),
  routes: [
${routerRecords}
  ],
});

export default router;
`,
    },
    {
      name: 'vue/src/App.vue',
      content: `<script setup lang="ts">
import { RouterView } from 'vue-router';
</script>

<template>
  <RouterView />
</template>
`,
    },
    {
      name: 'vue/src/main.ts',
      content: `import { createApp } from 'vue';
import './assets/tokens.css';
import App from './App.vue';
import router from './router';

createApp(App).use(router).mount('#app');
`,
    },
    {
      name: 'vue/README.md',
      content: `# ${normalized.name} — Vue 3 Interactive Handoff

Generated by **HiDesign** (Vue 3 \`<script setup lang="ts">\` + Vue Router 4 + Vite + Tailwind CSS v4).

## Quickstart

\`\`\`bash
cd vue
npm install
npm run dev
\`\`\`
`,
    }
  );

  return entries;
}
