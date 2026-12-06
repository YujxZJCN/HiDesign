export type AntiSlopSeverity = 'P0' | 'P1';

export interface AntiSlopFinding {
  id: string;
  severity: AntiSlopSeverity;
  title: string;
  message: string;
  fix: string;
  snippet?: string;
}

const PURPLE_HEXES = [
  '#a855f7',
  '#9333ea',
  '#7c3aed',
  '#6d28d9',
  '#581c87',
  '#8b5cf6',
  '#a78bfa',
  '#c4b5fd',
  '#ddd6fe',
  '#ede9fe',
  '#6366f1',
  '#4f46e5',
  '#4338ca',
  '#3730a3',
  '#312e81',
  '#818cf8',
  '#a5b4fc',
  // Classic non-Tailwind AI purple-indigo gradients (#667eea -> #764ba2, Chakra/generic purples)
  '#667eea',
  '#764ba2',
  '#6c63ff',
  '#7f5af0',
  '#805ad5',
  '#6b46c1',
  '#5b21b6',
  '#7e22ce',
  '#c084fc',
  '#d946ef',
  '#e879f9',
];

const PURPLE_RGB_RE =
  /rgba?\(\s*(?:99\s*,\s*102\s*,\s*241|79\s*,\s*70\s*,\s*229|124\s*,\s*58\s*,\s*237|139\s*,\s*92\s*,\s*246|168\s*,\s*85\s*,\s*247|102\s*,\s*126\s*,\s*234|118\s*,\s*75\s*,\s*162)\b/i;

const AI_DEFAULT_INDIGO = [
  '#6366f1',
  '#4f46e5',
  '#4338ca',
  '#3730a3',
  '#8b5cf6',
  '#7c3aed',
  '#a855f7',
];

const TRUST_BLUE_HEXES = [
  '#3b82f6',
  '#2563eb',
  '#1d4ed8',
  '#1e40af',
  '#60a5fa',
  '#0ea5e9',
  '#0284c7',
  '#38bdf8',
];

const TRUST_CYAN_HEXES = ['#06b6d4', '#0891b2', '#0e7490', '#22d3ee', '#67e8f9'];

const SLOP_EMOJI = [
  '✨',
  '🚀',
  '🎯',
  '⚡',
  '🔥',
  '💡',
  '🌟',
  '🎨',
  '🛡️',
  '🎉',
  '💪',
  '🏆',
  '📈',
  '🤖',
];

const INVENTED_METRIC_PATTERNS: RegExp[] = [
  /\b10[x×]\s+(?:faster|better|easier)\b/i,
  /\b100[x×]\s+(?:faster|better)\b/i,
  /\b99\.\d+%\s+uptime\b/i,
  /\bzero[- ]downtime\b/i,
  /\b3[x×]\s+more\s+(?:productive|efficient)\b/i,
  /\btrusted\s+by\s+[1-9]\d{1,2},?000\+?\s+(?:teams|companies|users)\b/i,
  /(?:效率提升|提效)\s*(?:300%|500%|10\s*倍)/,
  /10\s*倍效率/,
  /99\.9\d?%\s*(?:可用性|稳定性|满意度)/,
  /(?:服务|信赖)\s*[1-9]\d{1,2},?000\+?\s*(?:家企业|团队|用户)/,
];

const FILLER_PATTERNS: RegExp[] = [
  /\blorem\s+ipsum\b/i,
  /\bdolor\s+sit\s+amet\b/i,
  /\bfeature\s+(?:one|two|three|1|2|3)\b/i,
  /\bplaceholder\s+text\b/i,
  /\bsample\s+content\b/i,
  /功能亮点\s*[一二三123]/,
  /核心特性\s*[一二三123]/,
  /(?:张三|李四)\s*[（(]?\s*(?:CEO|CTO|产品总监)/i,
];

const AI_BUZZWORD_PATTERNS: RegExp[] = [
  /一站式(?:智能)?解决方案/,
  /全方位赋能/,
  /赋能(?:行业|企业|业务|团队|您的)/,
  /颠覆性(?:体验|创新|变革)/,
  /开启您的[^<。！？\n]{0,12}之旅/,
  /极致(?:体验|美学|赋能)/,
  /打造全新(?:的)?体验/,
  /无缝(?:连接|衔接|集成)(?:您的|一切|所有)/,
  /\ball-in-one\s+solution\b/i,
  /\bunlock\s+your\s+(?:full\s+)?potential\b/i,
  /\belevate\s+your\s+workflow\b/i,
  /\bsupercharge\s+your\b/i,
  /\bseamless\s+experience\b/i,
  /\bnext-generation\s+ai\b/i,
  /\bgame[- ]changer\b/i,
];

const TOKEN_ROOT_SELECTOR_RE =
  /^(?::root|:host|html(?:\[[^\]]+\]|\.[a-z0-9_-]+)?|\[data-theme[^\]]*\]|body\[data-theme[^\]]*\])$/i;

interface ParsedCssRule {
  selector: string;
  body: string;
  conditional?: boolean;
  layered?: boolean;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clip(s: string): string {
  const cleaned = s.replace(/\s+/g, ' ').trim();
  return cleaned.length > 140 ? `${cleaned.slice(0, 137)}…` : cleaned;
}

function combineNestedSelector(parentSel: string, childSel: string): string {
  const parents = splitTopLevelCommas(parentSel);
  const children = splitTopLevelCommas(childSel);
  const combined: string[] = [];
  for (const p of parents) {
    for (const c of children) {
      if (c.includes('&')) {
        combined.push(c.replace(/&/g, p));
      } else {
        combined.push(`${p} ${c}`);
      }
    }
  }
  return combined.join(', ');
}

/**
 * Lightweight, zero-lookbehind CSS rule parser that walks nested `@media` / `@supports` / `@layer` /
 * `@container` at-rules and native CSS nesting cleanly, yielding leaf `selector { declarations }` pairs.
 */
function parseCssLeafRules(css: string): ParsedCssRule[] {
  const rules: ParsedCssRule[] = [];
  const len = css.length;

  const parseRange = (
    start: number,
    end: number,
    conditional: boolean,
    layered: boolean,
    parentSelector: string
  ) => {
    let idx = start;
    const ownDecls: string[] = [];

    while (idx < end) {
      while (idx < end && /[\s;]/.test(css[idx])) idx += 1;
      if (idx >= end) break;

      const stmtStart = idx;
      let inStr: string | null = null;
      while (idx < end) {
        const ch = css[idx];
        if (inStr) {
          if (ch === '\\') {
            idx += 2;
            continue;
          }
          if (ch === inStr) inStr = null;
        } else if (ch === '"' || ch === "'") {
          inStr = ch;
        } else if (ch === '{' || ch === ';') {
          break;
        }
        idx += 1;
      }

      if (idx >= end) {
        if (parentSelector) {
          const tailDecl = css.slice(stmtStart, end).trim();
          if (tailDecl && tailDecl.includes(':')) ownDecls.push(tailDecl);
        }
        break;
      }

      if (css[idx] === ';') {
        if (parentSelector) {
          const decl = css.slice(stmtStart, idx).trim();
          if (decl && decl.includes(':')) ownDecls.push(decl);
        }
        idx += 1;
        continue;
      }

      const header = css.slice(stmtStart, idx).trim();
      const bodyStart = idx + 1;
      let depth = 1;
      idx += 1;
      inStr = null;
      let hasNestedBrace = false;
      while (idx < end && depth > 0) {
        const ch = css[idx];
        if (inStr) {
          if (ch === '\\') {
            idx += 2;
            continue;
          }
          if (ch === inStr) inStr = null;
        } else if (ch === '"' || ch === "'") {
          inStr = ch;
        } else if (ch === '{') {
          hasNestedBrace = true;
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
        }
        idx += 1;
      }
      const bodyEnd = depth === 0 ? idx - 1 : end;

      const flushOwnDecls = () => {
        if (parentSelector && ownDecls.length > 0) {
          rules.push({
            selector: parentSelector,
            body: ownDecls.join('; '),
            conditional,
            layered,
          });
          ownDecls.length = 0;
        }
      };

      if (!header) continue;
      if (header.startsWith('@')) {
        if (/^@(?:media|supports|layer|container|document)\b/i.test(header)) {
          flushOwnDecls();
          const nextConditional =
            conditional || /^@(?:media|supports|container|document)\b/i.test(header);
          const nextLayered = layered || /^@layer\b/i.test(header);
          parseRange(bodyStart, bodyEnd, nextConditional, nextLayered, parentSelector);
        }
        continue;
      }

      flushOwnDecls();
      const fullSelector = parentSelector ? combineNestedSelector(parentSelector, header) : header;
      if (hasNestedBrace) {
        parseRange(bodyStart, bodyEnd, conditional, layered, fullSelector);
      } else {
        rules.push({
          selector: fullSelector,
          body: css.slice(bodyStart, bodyEnd),
          conditional,
          layered,
        });
      }
    }

    if (parentSelector && ownDecls.length > 0) {
      rules.push({
        selector: parentSelector,
        body: ownDecls.join('; '),
        conditional,
        layered,
      });
    }
  };

  parseRange(0, len, false, false, '');
  return rules;
}

function isPureTokenRootSelector(selector: string): boolean {
  const parts = selector
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((part) => TOKEN_ROOT_SELECTOR_RE.test(part));
}

function splitDeclarations(cssBody: string): Array<{ prop: string; val: string }> {
  const out: Array<{ prop: string; val: string }> = [];
  for (const raw of cssBody.split(';')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 1) continue;
    out.push({
      prop: trimmed.slice(0, colon).trim().toLowerCase(),
      val: trimmed.slice(colon + 1).trim(),
    });
  }
  return out;
}

function normalizeHexColor(hex: string): string {
  const lower = hex.toLowerCase();
  if (lower.length === 4) {
    return `#${lower[1]}${lower[1]}${lower[2]}${lower[2]}${lower[3]}${lower[3]}`;
  }
  return lower;
}

function extractStyleBlocks(html: string): string[] {
  const blocks: string[] = [];
  const re = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    blocks.push((m[1] || '').replace(/\/\*[\s\S]*?\*\//g, ''));
  }
  return blocks;
}

function extractInlineStyleValues(htmlWithoutStylesOrScripts: string): string[] {
  const out: string[] = [];
  const re = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(htmlWithoutStylesOrScripts)) !== null) {
    const val = (m[1] ?? m[2] ?? '').trim();
    if (val) out.push(val);
  }
  return out;
}

function extractClassAttributes(htmlWithoutStylesOrScripts: string): string[] {
  const out: string[] = [];
  const re = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(htmlWithoutStylesOrScripts)) !== null) {
    const val = (m[1] ?? m[2] ?? '').trim();
    if (val) out.push(val);
  }
  return out;
}

function extractVisibleText(html: string): string {
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasAdequateUppercaseTracking(cssBody: string): boolean {
  let lastTracking: string | null = null;
  for (const { prop, val } of splitDeclarations(cssBody)) {
    if (prop === 'letter-spacing') {
      lastTracking = val;
    }
  }
  if (!lastTracking) return false;
  if (/^var\(/i.test(lastTracking)) return true;
  const m = /^(-?\d*\.?\d+)\s*(em|px|rem)\b/i.exec(lastTracking);
  if (!m) return false;
  const val = parseFloat(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 'em') return val >= 0.04;
  if (unit === 'rem') return val >= 0.035;
  return val >= 0.5;
}

type CjkHeadingTag = 'h1' | 'h2' | 'h3';

interface HtmlElementContext {
  tag: string;
  id?: string;
  classes: string[];
  classSet: Set<string>;
  attrs: Map<string, string>;
}

interface CjkHeadingNode extends HtmlElementContext {
  tag: CjkHeadingTag;
  inlineStyle: string;
  ancestors: HtmlElementContext[];
}

type SelectorSpecificity = [number, number, number];

interface CssDeclValue {
  val: string;
  important: boolean;
}

interface CascadeCandidate {
  val: string;
  selector: string;
  tier: number;
  spec: SelectorSpecificity;
  order: number;
  isTailwind?: boolean;
}

const HTML_VOID_TAGS = new Set([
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

const AUTO_CLOSE_P_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'div',
  'dl',
  'fieldset',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
]);

function compareSpecificity(a: SelectorSpecificity, b: SelectorSpecificity): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function compareCascade(a: CascadeCandidate, b: CascadeCandidate): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  const sp = compareSpecificity(a.spec, b.spec);
  if (sp !== 0) return sp;
  return a.order - b.order;
}

function splitTopLevelCommas(selector: string): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let inStr: string | null = null;
  let start = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (inStr) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inStr) inStr = null;
    } else if (ch === '"' || ch === "'") {
      inStr = ch;
    } else if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const piece = selector.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = selector.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function findMatchingParen(s: string, openParenIdx: number): number {
  let depth = 1;
  let inStr: string | null = null;
  for (let i = openParenIdx + 1; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inStr) inStr = null;
    } else if (ch === '"' || ch === "'") {
      inStr = ch;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findPseudoFunction(
  sel: string,
  names: string[]
): { name: string; start: number; openParen: number; closeParen: number } | null {
  const lower = sel.toLowerCase();
  let inStr: string | null = null;
  let bracketDepth = 0;
  for (let i = 0; i < sel.length; i += 1) {
    const ch = sel[i];
    if (inStr) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inStr) inStr = null;
    } else if (ch === '"' || ch === "'") {
      inStr = ch;
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === ':' && bracketDepth === 0) {
      for (const name of names) {
        const prefix = `:${name}(`;
        if (lower.startsWith(prefix, i)) {
          const openParen = i + name.length + 1;
          const closeParen = findMatchingParen(sel, openParen);
          if (closeParen !== -1) {
            return { name, start: i, openParen, closeParen };
          }
        }
      }
    }
  }
  return null;
}

function expandIsWhereSelectors(selectorPart: string, depth = 0, limit = 64): string[] {
  const trimmed = selectorPart.trim();
  if (!trimmed) return [];
  if (depth >= 4) return [trimmed];
  const fn = findPseudoFunction(trimmed, ['is', 'where']);
  if (!fn) return [trimmed];
  const before = trimmed.slice(0, fn.start);
  const inner = trimmed.slice(fn.openParen + 1, fn.closeParen);
  const after = trimmed.slice(fn.closeParen + 1);
  const choices = splitTopLevelCommas(inner);
  const out: string[] = [];
  for (const choice of choices) {
    if (out.length >= limit) break;
    const expanded = expandIsWhereSelectors(`${before}${choice.trim()}${after}`, depth + 1, limit - out.length);
    for (const item of expanded) {
      if (out.length >= limit) break;
      out.push(item);
    }
  }
  return out;
}

type SelectorCombinator = ' ' | '>' | '+' | '~';

function tokenizeComplexSelector(
  sel: string
): { compounds: string[]; combinators: SelectorCombinator[] } | null {
  const trimmed = sel.trim();
  if (!trimmed) return null;
  const compounds: string[] = [];
  const combinators: SelectorCombinator[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let inStr: string | null = null;
  let cur = '';
  let pendingComb: SelectorCombinator | null = null;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inStr) {
      cur += ch;
      if (ch === '\\' && i + 1 < trimmed.length) {
        i += 1;
        cur += trimmed[i];
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      cur += ch;
    } else if (ch === '(') {
      parenDepth += 1;
      cur += ch;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      cur += ch;
    } else if (ch === '[') {
      bracketDepth += 1;
      cur += ch;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      cur += ch;
    } else if (parenDepth === 0 && bracketDepth === 0 && (ch === '>' || ch === '+' || ch === '~')) {
      if (cur.trim()) {
        compounds.push(cur.trim());
        cur = '';
      }
      pendingComb = ch;
    } else if (parenDepth === 0 && bracketDepth === 0 && /\s/.test(ch)) {
      if (cur.trim()) {
        compounds.push(cur.trim());
        cur = '';
        if (!pendingComb) pendingComb = ' ';
      }
    } else {
      if (pendingComb && compounds.length > 0) {
        combinators.push(pendingComb);
        pendingComb = null;
      }
      cur += ch;
    }
  }

  if (cur.trim()) {
    if (pendingComb && compounds.length > 0) {
      combinators.push(pendingComb);
    }
    compounds.push(cur.trim());
  }

  if (compounds.length === 0 || combinators.length !== compounds.length - 1) {
    return null;
  }
  return { compounds, combinators };
}

function matchAttributeSelector(attrExpr: string, elem: HtmlElementContext): boolean {
  const m =
    /^\s*([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s"'\]=<>`]+))(?:\s+([is]))?)?\s*$/i.exec(
      attrExpr
    );
  if (!m) return true;
  const key = m[1].toLowerCase();
  if (!elem.attrs.has(key)) return false;
  const op = m[2];
  if (!op) return true;
  const rawExpected = m[3] ?? m[4] ?? m[5] ?? '';
  const caseInsensitive = (m[6] || '').toLowerCase() === 'i';
  const actualRaw = elem.attrs.get(key) ?? '';
  const actual = caseInsensitive ? actualRaw.toLowerCase() : actualRaw;
  const expected = caseInsensitive ? rawExpected.toLowerCase() : rawExpected;
  switch (op) {
    case '=':
      return actual === expected;
    case '~=':
      return expected.length > 0 && actual.split(/\s+/).includes(expected);
    case '|=':
      return actual === expected || actual.startsWith(`${expected}-`);
    case '^=':
      return expected.length > 0 && actual.startsWith(expected);
    case '$=':
      return expected.length > 0 && actual.endsWith(expected);
    case '*=':
      return expected.length > 0 && actual.includes(expected);
    default:
      return true;
  }
}

function stripBalancedPseudoClasses(sel: string): string {
  let out = '';
  let i = 0;
  let inStr: string | null = null;
  let bracketDepth = 0;
  while (i < sel.length) {
    const ch = sel[i];
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < sel.length) {
        i += 1;
        out += sel[i];
      } else if (ch === inStr) {
        inStr = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      out += ch;
      i += 1;
    } else if (ch === '[') {
      bracketDepth += 1;
      out += ch;
      i += 1;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      out += ch;
      i += 1;
    } else if (ch === ':' && bracketDepth === 0) {
      // Skip `:pseudo` or `:pseudo(...)`
      let j = i + 1;
      while (j < sel.length && /[a-zA-Z0-9_-]/.test(sel[j])) j += 1;
      if (j < sel.length && sel[j] === '(') {
        const closeIdx = findMatchingParen(sel, j);
        i = closeIdx !== -1 ? closeIdx + 1 : j + 1;
      } else {
        i = j;
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function matchCompoundElement(
  compound: string,
  elem: HtmlElementContext,
  isSubject: boolean,
  depth = 0
): boolean {
  const trimmed = compound.trim();
  if (!trimmed) return false;
  // Pseudo-elements (::before, ::after, ::first-letter, etc.) do not style the heading text itself
  if (/::[a-z-]+/i.test(trimmed) || /:(?:before|after|first-line|first-letter)\b/i.test(trimmed)) {
    return false;
  }

  // Evaluate balanced :not(...) exclusions recursively
  let working = trimmed;
  if (depth < 4) {
    let notFn = findPseudoFunction(working, ['not']);
    while (notFn) {
      const inner = working.slice(notFn.openParen + 1, notFn.closeParen);
      for (const arg of splitTopLevelCommas(inner)) {
        if (matchCompoundElement(arg, elem, false, depth + 1)) {
          return false;
        }
      }
      working = `${working.slice(0, notFn.start)}${working.slice(notFn.closeParen + 1)}`;
      notFn = findPseudoFunction(working, ['not']);
    }
  }

  // Strip remaining pseudo-classes (e.g. :first-child, :hover, :nth-child(...))
  working = stripBalancedPseudoClasses(working);

  // Evaluate and strip attribute selectors [...]
  let attrCount = 0;
  let withoutAttrs = '';
  let idx = 0;
  while (idx < working.length) {
    if (working[idx] === '[') {
      let endIdx = idx + 1;
      let inStr: string | null = null;
      while (endIdx < working.length) {
        const ch = working[endIdx];
        if (inStr) {
          if (ch === '\\') {
            endIdx += 2;
            continue;
          }
          if (ch === inStr) inStr = null;
        } else if (ch === '"' || ch === "'") {
          inStr = ch;
        } else if (ch === ']') {
          break;
        }
        endIdx += 1;
      }
      if (endIdx < working.length && working[endIdx] === ']') {
        const attrExpr = working.slice(idx + 1, endIdx);
        if (!matchAttributeSelector(attrExpr, elem)) return false;
        attrCount += 1;
        idx = endIdx + 1;
        continue;
      }
    }
    withoutAttrs += working[idx];
    idx += 1;
  }

  working = withoutAttrs.trim();
  if (!working && attrCount === 0) return false;
  if (working === '*') return !isSubject;
  if (working.startsWith('*')) working = working.slice(1);

  const tagMatch = /^([a-z][a-z0-9-]*)/i.exec(working);
  const idMatches: string[] = [];
  const idRe = /#([a-zA-Z0-9_-]+)/g;
  let im: RegExpExecArray | null;
  while ((im = idRe.exec(working)) !== null) {
    idMatches.push(im[1]);
  }
  const classMatches: string[] = [];
  const clsRe = /\.([a-zA-Z0-9_-]+)/g;
  let cm: RegExpExecArray | null;
  while ((cm = clsRe.exec(working)) !== null) {
    classMatches.push(cm[1]);
  }

  if (isSubject && !tagMatch && idMatches.length === 0 && classMatches.length === 0 && attrCount === 0) {
    return false;
  }
  if (tagMatch && tagMatch[1].toLowerCase() !== elem.tag) {
    return false;
  }
  if (idMatches.length > 0 && idMatches.some((id) => id !== elem.id)) {
    return false;
  }
  if (classMatches.some((cls) => !elem.classSet.has(cls))) {
    return false;
  }
  return true;
}

function matchExpandedComplexSelector(expandedSel: string, heading: CjkHeadingNode): boolean {
  const tokenized = tokenizeComplexSelector(expandedSel);
  if (!tokenized) return false;
  const { compounds, combinators } = tokenized;
  const lastIdx = compounds.length - 1;
  if (!matchCompoundElement(compounds[lastIdx], heading, true)) {
    return false;
  }
  let ancIdx = heading.ancestors.length - 1;
  for (let i = lastIdx - 1; i >= 0; i -= 1) {
    const comb = combinators[i];
    if (comb === '+' || comb === '~') {
      // Sibling combinators share the same parent; skip sibling element check while keeping parent chain intact
      continue;
    }
    if (comb === '>') {
      if (ancIdx < 0 || !matchCompoundElement(compounds[i], heading.ancestors[ancIdx], false)) {
        return false;
      }
      ancIdx -= 1;
    } else {
      // Descendant combinator ' '
      let found = -1;
      for (let k = ancIdx; k >= 0; k -= 1) {
        if (matchCompoundElement(compounds[i], heading.ancestors[k], false)) {
          found = k;
          break;
        }
      }
      if (found === -1) return false;
      ancIdx = found - 1;
    }
  }
  return true;
}

function computeSelectorSpecificity(selectorPart: string, depth = 0): SelectorSpecificity {
  if (depth > 4) return [0, 0, 0];
  let working = selectorPart;
  let extraIds = 0;
  let extraClasses = 0;
  let extraTags = 0;

  // :where(...) always contributes [0, 0, 0]; :is(...) and :not(...) contribute the MAX specificity of their args
  let fn = findPseudoFunction(working, ['where', 'is', 'not']);
  while (fn) {
    if (fn.name === 'is' || fn.name === 'not') {
      const inner = working.slice(fn.openParen + 1, fn.closeParen);
      let maxArg: SelectorSpecificity = [0, 0, 0];
      for (const arg of splitTopLevelCommas(inner)) {
        const sp = computeSelectorSpecificity(arg, depth + 1);
        if (compareSpecificity(sp, maxArg) > 0) maxArg = sp;
      }
      extraIds += maxArg[0];
      extraClasses += maxArg[1];
      extraTags += maxArg[2];
    }
    working = `${working.slice(0, fn.start)} ${working.slice(fn.closeParen + 1)}`;
    fn = findPseudoFunction(working, ['where', 'is', 'not']);
  }

  const withoutAttrVals = working.replace(/\[[^\]]*\]/g, '[a]');
  const ids = (withoutAttrVals.match(/#[a-zA-Z0-9_-]+/g) || []).length;
  const classes = (withoutAttrVals.match(/\.[a-zA-Z0-9_-]+/g) || []).length;
  const attrs = (withoutAttrVals.match(/\[a\]/g) || []).length;
  const withoutPseudoElems = withoutAttrVals.replace(/::[a-z-]+/gi, '');
  const pseudos = (withoutPseudoElems.match(/:[a-z-]+(?:\([^()]*\))?/gi) || []).length;
  const cleanedForTags = stripBalancedPseudoClasses(withoutPseudoElems)
    .replace(/#[a-zA-Z0-9_-]+/g, ' ')
    .replace(/\.[a-zA-Z0-9_-]+/g, ' ')
    .replace(/\[a\]/g, ' ');
  const tags = (cleanedForTags.match(/\b[a-z][a-z0-9-]*\b/gi) || []).length;
  return [ids + extraIds, classes + attrs + pseudos + extraClasses, tags + extraTags];
}

function matchSelectorAgainstHeading(
  selector: string,
  heading: CjkHeadingNode
): { part: string; specificity: SelectorSpecificity } | null {
  let best: { part: string; specificity: SelectorSpecificity } | null = null;
  for (const part of splitTopLevelCommas(selector)) {
    const expandedList = expandIsWhereSelectors(part);
    const matchedAny = expandedList.some((expanded) =>
      matchExpandedComplexSelector(expanded, heading)
    );
    if (!matchedAny) continue;
    const specificity = computeSelectorSpecificity(part);
    if (!best || compareSpecificity(specificity, best.specificity) > 0) {
      best = { part, specificity };
    }
  }
  return best;
}

function stripImportant(rawVal: string): CssDeclValue {
  const trimmed = rawVal.trim();
  if (/\s*!important\s*$/i.test(trimmed)) {
    return {
      val: trimmed.replace(/\s*!important\s*$/i, '').trim(),
      important: true,
    };
  }
  return { val: trimmed, important: false };
}

function getEffectiveDeclaration(cssBody: string, targetProp: string): CssDeclValue | null {
  let best: CssDeclValue | null = null;
  for (const { prop, val } of splitDeclarations(cssBody)) {
    if (prop !== targetProp) continue;
    const parsed = stripImportant(val);
    if (!best || parsed.important || !best.important) {
      best = parsed;
    }
  }
  return best;
}

function extractRootCustomProperties(cssRules: ParsedCssRule[]): Map<string, string> {
  const vars = new Map<string, string>();
  for (const rule of cssRules) {
    if (rule.conditional) continue;
    if (!isPureTokenRootSelector(rule.selector)) continue;
    for (const { prop, val } of splitDeclarations(rule.body)) {
      if (prop.startsWith('--')) {
        vars.set(prop, stripImportant(val).val);
      }
    }
  }
  return vars;
}

function resolveCssVarValue(rawVal: string, rootVars: Map<string, string>, depth = 0): string {
  if (depth >= 3 || !rawVal.includes('var(')) return rawVal;
  return rawVal.replace(/var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^()]+))?\)/g, (full, name: string, fallback?: string) => {
    const found = rootVars.get(name);
    if (found !== undefined) {
      return resolveCssVarValue(found, rootVars, depth + 1);
    }
    if (fallback !== undefined) {
      return resolveCssVarValue(fallback.trim(), rootVars, depth + 1);
    }
    return full;
  });
}

function parseTagAttributes(attrStr: string): Map<string, string> {
  const attrs = new Map<string, string>();
  if (!attrStr) return attrs;
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs.set(key, val);
  }
  return attrs;
}

function extractCjkHeadings(htmlWithoutStylesOrScripts: string): CjkHeadingNode[] {
  const headings: CjkHeadingNode[] = [];
  const stack: HtmlElementContext[] = [];
  let openHeading: { node: CjkHeadingNode; textParts: string[] } | null = null;
  let pos = 0;
  const len = htmlWithoutStylesOrScripts.length;

  const finalizeOpenHeading = () => {
    if (!openHeading) return;
    if (/[\u4e00-\u9fff]/.test(openHeading.textParts.join(''))) {
      headings.push(openHeading.node);
    }
    openHeading = null;
  };

  while (pos < len) {
    const lt = htmlWithoutStylesOrScripts.indexOf('<', pos);
    if (lt === -1) {
      if (openHeading) openHeading.textParts.push(htmlWithoutStylesOrScripts.slice(pos));
      break;
    }
    if (lt > pos && openHeading) {
      openHeading.textParts.push(htmlWithoutStylesOrScripts.slice(pos, lt));
    }

    let gt = lt + 1;
    let inQuote: string | null = null;
    while (gt < len) {
      const ch = htmlWithoutStylesOrScripts[gt];
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === '>') {
        break;
      }
      gt += 1;
    }
    if (gt >= len) break;

    const rawTag = htmlWithoutStylesOrScripts.slice(lt + 1, gt).trim();
    pos = gt + 1;

    if (!rawTag || rawTag.startsWith('!') || rawTag.startsWith('?')) {
      continue;
    }

    if (rawTag.startsWith('/')) {
      const closeMatch = /^\/\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(rawTag);
      if (!closeMatch) continue;
      const closeTag = closeMatch[1].toLowerCase();
      if (openHeading && closeTag === openHeading.node.tag) {
        finalizeOpenHeading();
      }
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].tag === closeTag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const openMatch = /^([a-zA-Z][a-zA-Z0-9-]*)([\s\S]*)$/.exec(rawTag);
    if (!openMatch) continue;
    const tag = openMatch[1].toLowerCase();
    let attrPart = openMatch[2] || '';
    const selfClosing = /\/\s*$/.test(attrPart) || HTML_VOID_TAGS.has(tag);
    if (selfClosing) {
      attrPart = attrPart.replace(/\/\s*$/, '');
    }

    if (AUTO_CLOSE_P_TAGS.has(tag) && stack.length > 0 && stack[stack.length - 1].tag === 'p') {
      stack.pop();
    }

    const attrs = parseTagAttributes(attrPart);
    const rawClass = attrs.get('class') || '';
    const classes = rawClass
      .split(/\s+/)
      .map((c) => c.trim())
      .filter(Boolean);
    const ctx: HtmlElementContext = {
      tag,
      id: attrs.get('id')?.trim() || undefined,
      classes,
      classSet: new Set(classes),
      attrs,
    };

    if ((tag === 'h1' || tag === 'h2' || tag === 'h3') && !selfClosing) {
      finalizeOpenHeading();
      const headingNode: CjkHeadingNode = {
        ...ctx,
        tag,
        inlineStyle: (attrs.get('style') || '').trim(),
        ancestors: stack.slice(),
      };
      openHeading = { node: headingNode, textParts: [] };
    }

    if (!selfClosing) {
      stack.push(ctx);
    }
  }

  finalizeOpenHeading();
  return headings;
}

function parseNegativeLetterSpacingValue(val: string | null): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  const m = /^-\s*(\d*\.?\d+)\s*(em|rem|px|ch|ex|vw|vh)\b/i.exec(trimmed);
  if (!m) return null;
  const mag = parseFloat(m[1]);
  return mag > 0 ? trimmed : null;
}

function parseTightUnitlessLineHeight(val: string | null): string | null {
  if (!val) return null;
  const m = /^(\d*\.?\d+)$/i.exec(val.trim());
  if (!m) return null;
  return parseFloat(m[1]) <= 1.15 ? m[1] : null;
}

interface ParsedTailwindTrackingUtility {
  rawClass: string;
  isNegative: boolean;
  important: boolean;
  conditional: boolean;
  /** Deterministic relative order matching Tailwind's utility stylesheet emission order */
  tailwindRank: number;
}

function splitTailwindVariants(cls: string): { hasVariant: boolean; utility: string } {
  let bracketDepth = 0;
  let lastColon = -1;
  for (let i = 0; i < cls.length; i += 1) {
    const ch = cls[i];
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ':' && bracketDepth === 0) lastColon = i;
  }
  if (lastColon === -1) return { hasVariant: false, utility: cls };
  return { hasVariant: true, utility: cls.slice(lastColon + 1) };
}

function parseTailwindTrackingUtilities(classes: string[]): ParsedTailwindTrackingUtility[] {
  const out: ParsedTailwindTrackingUtility[] = [];
  for (let idx = 0; idx < classes.length; idx += 1) {
    const cls = classes[idx];
    const { hasVariant, utility } = splitTailwindVariants(cls);
    let base = utility;
    let important = false;
    if (base.startsWith('!')) {
      important = true;
      base = base.slice(1);
    } else if (base.endsWith('!')) {
      important = true;
      base = base.slice(0, -1);
    }

    if (base === 'tracking-tighter') {
      out.push({ rawClass: cls, isNegative: true, important, conditional: hasVariant, tailwindRank: 1 });
    } else if (base === 'tracking-tight') {
      out.push({ rawClass: cls, isNegative: true, important, conditional: hasVariant, tailwindRank: 2 });
    } else if (
      /^tracking-\[-\s*(?:0*[1-9]\d*(?:\.\d+)?|\d*\.\d*[1-9]\d*)(?:em|rem|px|ch|ex|vw|vh)\]$/.test(base)
    ) {
      out.push({ rawClass: cls, isNegative: true, important, conditional: hasVariant, tailwindRank: 100 + idx });
    } else if (base === 'tracking-normal') {
      out.push({ rawClass: cls, isNegative: false, important, conditional: hasVariant, tailwindRank: 3 });
    } else if (base === 'tracking-wide') {
      out.push({ rawClass: cls, isNegative: false, important, conditional: hasVariant, tailwindRank: 4 });
    } else if (base === 'tracking-wider') {
      out.push({ rawClass: cls, isNegative: false, important, conditional: hasVariant, tailwindRank: 5 });
    } else if (base === 'tracking-widest') {
      out.push({ rawClass: cls, isNegative: false, important, conditional: hasVariant, tailwindRank: 6 });
    } else if (
      /^tracking-\[(?:0|0(?:em|rem|px|ch|ex|vw|vh)|\+?\d*\.?\d+(?:em|rem|px|ch|ex|vw|vh))\]$/.test(base)
    ) {
      out.push({ rawClass: cls, isNegative: false, important, conditional: hasVariant, tailwindRank: 100 + idx });
    }
  }
  return out;
}

function getCssRuleTier(important: boolean, layered: boolean): number {
  if (important) return layered ? 5 : 4;
  return layered ? 1 : 2;
}

const ANTI_SLOP_CACHE_MAX = 32;
const antiSlopCache = new Map<string, readonly AntiSlopFinding[]>();

/**
 * Deterministic, zero-dependency Anti-AI-Slop & visual craft linter for HTML prototypes.
 * Runs identically on the server (during write_html / patch_html self-correction) and in
 * the browser (instant local craft audit inside the Design Review drawer).
 */
export function lintPrototypeAntiSlop(rawHtml: string | null | undefined): AntiSlopFinding[] {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) return [];

  const cached = antiSlopCache.get(rawHtml);
  if (cached !== undefined) {
    antiSlopCache.delete(rawHtml);
    antiSlopCache.set(rawHtml, cached);
    return cached.map((f) => ({ ...f }));
  }

  const html = rawHtml.replace(/<!--[\s\S]*?-->/g, '');
  const styleBlocks = extractStyleBlocks(html);
  const allCss = styleBlocks.join('\n');
  const cssRules = parseCssLeafRules(allCss);
  const htmlWithoutScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const htmlWithoutStylesOrScripts = htmlWithoutScripts.replace(
    /<style\b[^>]*>[\s\S]*?<\/style>/gi,
    ''
  );
  const inlineStyles = extractInlineStyleValues(htmlWithoutStylesOrScripts);
  const classAttrs = extractClassAttributes(htmlWithoutStylesOrScripts);
  const visibleText = extractVisibleText(html);
  const findings: AntiSlopFinding[] = [];

  // P0-1: Violet / purple / indigo gradients (supports nested rgb()/rgba()/var() calls & Tailwind classes)
  const gradientRe = /(?:linear|radial)-gradient\((?:[^()]|\([^()]*\))*\)/gi;
  const allGradients = htmlWithoutScripts.match(gradientRe) || [];

  let flaggedPurpleGrad = false;
  for (const grad of allGradients) {
    const lowerGrad = grad.toLowerCase();
    const matchedHex = PURPLE_HEXES.find((hex) => lowerGrad.includes(hex));
    if (matchedHex) {
      findings.push({
        id: 'ai-purple-gradient',
        severity: 'P0',
        title: '存在默认紫蓝渐变背景',
        message: `检测到紫/靛蓝渐变（${matchedHex}），这是最典型的 AI 模板视觉特征。`,
        fix: '改用当前设计规范中的纯色表面（var(--bg) / var(--surface)）或单色克制排版，移除紫蓝渐变。',
        snippet: clip(grad),
      });
      flaggedPurpleGrad = true;
      break;
    }
    if (PURPLE_RGB_RE.test(grad)) {
      findings.push({
        id: 'ai-purple-gradient',
        severity: 'P0',
        title: '存在默认紫蓝渐变背景',
        message: '渐变中使用了默认靛蓝/紫色 RGB 色值，视觉特征过于模板化。',
        fix: '改用当前设计规范中的纯色表面（var(--bg) / var(--surface)），移除紫蓝渐变。',
        snippet: clip(grad),
      });
      flaggedPurpleGrad = true;
      break;
    }
    const kwGrad = /\b(purple|violet|indigo)\b/i.exec(grad);
    if (kwGrad) {
      findings.push({
        id: 'ai-purple-gradient',
        severity: 'P0',
        title: '存在默认紫蓝渐变背景',
        message: `渐变中使用了 "${kwGrad[1]}" 关键词，容易显得模板化。`,
        fix: '移除紫蓝渐变，改用当前设计规范的平涂表面与清晰的字号层级。',
        snippet: clip(grad),
      });
      flaggedPurpleGrad = true;
      break;
    }
  }

  if (!flaggedPurpleGrad) {
    for (const cls of classAttrs) {
      if (
        /\bbg-gradient-to-[a-z]+\b/.test(cls) &&
        /\b(?:from|via|to)-(?:purple|violet|indigo|fuchsia)-\d{2,3}\b/.test(cls)
      ) {
        findings.push({
          id: 'ai-purple-gradient',
          severity: 'P0',
          title: '存在默认紫蓝渐变背景',
          message: '检测到 Tailwind 默认紫/靛蓝渐变工具类，视觉特征过于模板化。',
          fix: '移除紫蓝渐变工具类，改用设计规范的纯色表面与清晰的留白层级。',
          snippet: clip(cls),
        });
        flaggedPurpleGrad = true;
        break;
      }
    }
  }

  // P0-2: Two-stop blue -> cyan SaaS "trust" gradient
  if (!flaggedPurpleGrad) {
    let flaggedTrust = false;
    for (const grad of allGradients) {
      const g = grad.toLowerCase();
      if (!g.startsWith('linear-gradient')) continue;
      const hasBlue = TRUST_BLUE_HEXES.some((h) => g.includes(h)) || /\bblue\b/.test(g);
      const hasCyan = TRUST_CYAN_HEXES.some((h) => g.includes(h)) || /\bcyan\b/.test(g);
      if (hasBlue && hasCyan) {
        findings.push({
          id: 'trust-gradient',
          severity: 'P0',
          title: '存在蓝青双色模板渐变',
          message: '检测到蓝→青双色渐变，常见于千篇一律的 SaaS 落地页模板。',
          fix: '替换为设计规范内的中性底色（var(--bg) / var(--surface)）与单一强调色。',
          snippet: clip(grad),
        });
        flaggedTrust = true;
        break;
      }
    }
    if (!flaggedTrust) {
      for (const cls of classAttrs) {
        if (
          /\bbg-gradient-to-[a-z]+\b/.test(cls) &&
          /\b(?:from|via|to)-(?:blue|sky)-\d{2,3}\b/.test(cls) &&
          /\b(?:from|via|to)-(?:cyan|teal)-\d{2,3}\b/.test(cls)
        ) {
          findings.push({
            id: 'trust-gradient',
            severity: 'P0',
            title: '存在蓝青双色模板渐变',
            message: '检测到 Tailwind 蓝→青双色渐变类，常见于模板化 SaaS 落地页。',
            fix: '替换为设计规范内的中性底色与单一强调色。',
            snippet: clip(cls),
          });
          break;
        }
      }
    }
  }

  // P0-3: Gradient text on headings (inspect ALL rules, inline styles, and Tailwind classes)
  let flaggedGradText = false;
  for (const rule of cssRules) {
    if (/(?:-webkit-)?background-clip\s*:\s*text/i.test(rule.body) && /gradient\(/i.test(rule.body)) {
      findings.push({
        id: 'gradient-text',
        severity: 'P0',
        title: '标题使用了渐变文字特效',
        message: '检测到 background-clip: text 渐变字，这是高频 AI 生成落地页特征。',
        fix: '去掉渐变文字，使用纯色高对比文字（var(--fg) / var(--ink)），通过字号与字重拉开层级。',
        snippet: clip(`${rule.selector} { ${rule.body} }`),
      });
      flaggedGradText = true;
      break;
    }
  }
  if (!flaggedGradText) {
    for (const st of inlineStyles) {
      if (/(?:-webkit-)?background-clip\s*:\s*text/i.test(st) && /gradient\(/i.test(st)) {
        findings.push({
          id: 'gradient-text',
          severity: 'P0',
          title: '标题使用了渐变文字特效',
          message: '检测到行内 background-clip: text 渐变字，这是高频 AI 生成落地页特征。',
          fix: '去掉渐变文字，使用纯色高对比文字（var(--fg) / var(--ink)），通过字号与字重拉开层级。',
          snippet: clip(st),
        });
        flaggedGradText = true;
        break;
      }
    }
  }
  if (!flaggedGradText) {
    for (const cls of classAttrs) {
      if (/\bbg-clip-text\b/.test(cls) && /\bbg-gradient-to-[a-z]+\b/.test(cls)) {
        findings.push({
          id: 'gradient-text',
          severity: 'P0',
          title: '标题使用了渐变文字特效',
          message: '检测到 Tailwind bg-clip-text 渐变字组合，容易显出模板感。',
          fix: '去掉渐变文字，改用纯色高对比文字与清晰的字号/字重层级。',
          snippet: clip(cls),
        });
        break;
      }
    }
  }

  // P0-4: Hardcoded Tailwind default indigo/violet outside :root / [data-theme] token declarations
  if (!flaggedPurpleGrad) {
    let flaggedIndigo = false;
    for (const rule of cssRules) {
      const isRootTokenBlock = isPureTokenRootSelector(rule.selector);
      for (const { prop, val } of splitDeclarations(rule.body)) {
        // Allow design-system CSS custom properties inside :root / html / [data-theme]
        if (isRootTokenBlock && prop.startsWith('--')) continue;
        const lowerVal = val.toLowerCase();
        const hit = AI_DEFAULT_INDIGO.find((hex) => lowerVal.includes(hex));
        if (hit) {
          findings.push({
            id: 'ai-default-indigo',
            severity: 'P0',
            title: '硬编码了默认靛蓝/紫色强调色',
            message: `在设计变量块外直接硬编码了 ${hit}（Tailwind 默认 AI 紫/靛蓝）。`,
            fix: '替换为当前设计规范的 var(--accent) 或中性色变量，避免写死默认靛蓝色。',
            snippet: clip(`${rule.selector} { ${prop}: ${val} }`),
          });
          flaggedIndigo = true;
          break;
        }
      }
      if (flaggedIndigo) break;
    }
    if (!flaggedIndigo) {
      for (const st of inlineStyles) {
        const lowerSt = st.toLowerCase();
        const hit = AI_DEFAULT_INDIGO.find((hex) => lowerSt.includes(hex));
        if (hit) {
          findings.push({
            id: 'ai-default-indigo',
            severity: 'P0',
            title: '硬编码了默认靛蓝/紫色强调色',
            message: `在行内样式中直接硬编码了 ${hit}（Tailwind 默认 AI 紫/靛蓝）。`,
            fix: '替换为当前设计规范的 var(--accent) 或中性色变量，避免写死默认靛蓝色。',
            snippet: clip(st),
          });
          break;
        }
      }
    }
  }

  // P0-5: Decorative emojis used as UI / feature icons (also catches nested <span>✨</span> inside buttons/headings)
  for (const emoji of SLOP_EMOJI) {
    if (!htmlWithoutStylesOrScripts.includes(emoji)) continue;
    const escaped = escapeRe(emoji);
    const directRe = new RegExp(
      `<(?:h[1-6]|button|li|a|(?:span|div)\\s+[^>]*class=["'][^"']*(?:icon|badge|tag|eyebrow)[^"']*["'])[^>]*>(?:\\s*<(?:span|i|em|strong|b)\\b[^>]*>){0,2}[^<]{0,24}${escaped}`,
      'i'
    );
    const m = directRe.exec(htmlWithoutStylesOrScripts);
    if (m) {
      findings.push({
        id: 'emoji-ui-icon',
        severity: 'P0',
        title: `使用 Emoji（${emoji}）充当界面图标`,
        message: '在标题、按钮或列表项中用 Emoji 当作功能图标会明显拉低界面质感。',
        fix: '移除 Emoji 图标，改用 1.5–1.8px 线条的内联单色 SVG 图标（stroke="currentColor"）或纯文字排版。',
        snippet: clip(m[0]),
      });
      break;
    }
  }

  // P0-6: Rounded card with thick colored left-border accent (CSS rules + inline styles)
  const hasLeftSolidRe = /border-(?:left|inline-start)\s*:\s*[2-9]px\s+solid\s+[^;]+/i;
  const hasRadiusRe = /border-radius\s*:\s*(?:[1-9]\d*(?:\.\d+)?(?:px|rem|em)|var\(--radius)/i;
  let flaggedLeftBorder = false;
  for (const rule of cssRules) {
    if (hasLeftSolidRe.test(rule.body) && hasRadiusRe.test(rule.body)) {
      findings.push({
        id: 'left-accent-card',
        severity: 'P0',
        title: '圆角卡片叠加彩色左边框',
        message: '圆角容器配粗彩色左边框是典型的 AI 仪表盘卡片套路。',
        fix: '去掉彩色左边框改用统一的 1px 全周细边，或改用直角引用条（border-radius: 0）。',
        snippet: clip(`${rule.selector} { ${rule.body} }`),
      });
      flaggedLeftBorder = true;
      break;
    }
  }
  if (!flaggedLeftBorder) {
    for (const st of inlineStyles) {
      if (hasLeftSolidRe.test(st) && hasRadiusRe.test(st)) {
        findings.push({
          id: 'left-accent-card',
          severity: 'P0',
          title: '圆角卡片叠加彩色左边框',
          message: '行内样式在圆角容器上叠加了粗左边框，视觉显得模板化。',
          fix: '去掉彩色左边框改用统一的 1px 全周细边，或改用直角引用条（border-radius: 0）。',
          snippet: clip(st),
        });
        break;
      }
    }
  }

  // P0-7: Invented startup hype metrics
  for (const re of INVENTED_METRIC_PATTERNS) {
    const m = re.exec(visibleText);
    if (m) {
      findings.push({
        id: 'invented-metric',
        severity: 'P0',
        title: '存在凭空杜撰的夸张指标',
        message: `检测到常见编造指标「${m[0]}」，缺乏真实业务依据。`,
        fix: '删除虚构倍数或夸大百分比，改用贴合业务的具体示例数据或清晰标注待确认。',
        snippet: clip(m[0]),
      });
      break;
    }
  }

  // P0-8: Filler / placeholder text
  for (const re of FILLER_PATTERNS) {
    const m = re.exec(visibleText);
    if (m) {
      findings.push({
        id: 'filler-copy',
        severity: 'P0',
        title: '存在占位假文案',
        message: `检测到占位文案「${m[0]}」，页面显得像未完工模板。`,
        fix: '替换为符合产品真实场景的具体内容；若模块无实质内容则直接删去。',
        snippet: clip(m[0]),
      });
      break;
    }
  }

  // P0-9: Empty AI marketing buzzwords
  for (const re of AI_BUZZWORD_PATTERNS) {
    const m = re.exec(visibleText);
    if (m) {
      findings.push({
        id: 'ai-buzzword-copy',
        severity: 'P0',
        title: '文案包含高频 AI 套话',
        message: `检测到空洞宣传词「${m[0]}」，容易产生浓重机器文案感。`,
        fix: '改用直白具体的动宾短句说明真实功能或使用场景，避免“赋能 / 一站式 / 极致 / 开启之旅”等套话。',
        snippet: clip(m[0]),
      });
      break;
    }
  }

  // P1-1: ALL CAPS without adequate positive letter-spacing (>= 0.04em / 0.5px)
  for (const rule of cssRules) {
    if (/text-transform\s*:\s*uppercase\b/i.test(rule.body) && !hasAdequateUppercaseTracking(rule.body)) {
      findings.push({
        id: 'all-caps-no-tracking',
        severity: 'P1',
        title: '全大写标签缺少字距调整',
        message: `选择器 ${rule.selector.slice(0, 48)} 启用了 text-transform: uppercase，但未设置正向 letter-spacing。`,
        fix: '在同一规则中补充 letter-spacing: 0.06em–0.08em，避免大写字母挤在一起。',
        snippet: clip(`${rule.selector} { ${rule.body} }`),
      });
      break;
    }
  }

  // P1-2 & P1-2b: CJK heading typography checks
  // - cjk-tight-display-leading: CJK <h1> with tight Latin line-height <= 1.15
  // - cjk-negative-tracking: CJK <h1> / <h2> / <h3> with negative letter-spacing (CSS rules, inline styles, or Tailwind classes)
  const cjkHeadings = extractCjkHeadings(htmlWithoutStylesOrScripts);

  if (cjkHeadings.length > 0) {
    const rootVars = extractRootCustomProperties(cssRules);
    let tightLh: { val: string; selector: string } | null = null;
    let negTrack: { val: string; selector: string; tag: CjkHeadingTag; isTailwind?: boolean } | null =
      null;

    for (const heading of cjkHeadings) {
      if (heading.tag === 'h1' && !tightLh) {
        let bestUncond: CascadeCandidate | null = null;
        const condCandidates: CascadeCandidate[] = [];

        for (let ruleIdx = 0; ruleIdx < cssRules.length; ruleIdx += 1) {
          const rule = cssRules[ruleIdx];
          const matched = matchSelectorAgainstHeading(rule.selector, heading);
          if (!matched) continue;
          const decl = getEffectiveDeclaration(rule.body, 'line-height');
          if (!decl) continue;
          const resolvedVal = resolveCssVarValue(decl.val, rootVars);
          const candidate: CascadeCandidate = {
            val: resolvedVal,
            selector: rule.selector,
            tier: getCssRuleTier(decl.important, Boolean(rule.layered)),
            spec: matched.specificity,
            order: ruleIdx,
          };
          if (!rule.conditional) {
            if (!bestUncond || compareCascade(candidate, bestUncond) >= 0) {
              bestUncond = candidate;
            }
          } else {
            condCandidates.push(candidate);
          }
        }

        const inlineLh = heading.inlineStyle
          ? getEffectiveDeclaration(heading.inlineStyle, 'line-height')
          : null;
        if (inlineLh) {
          const inlineCandidate: CascadeCandidate = {
            val: resolveCssVarValue(inlineLh.val, rootVars),
            selector: heading.tag,
            tier: inlineLh.important ? 6 : 3,
            spec: [0, 0, 0],
            order: cssRules.length + 1000,
          };
          if (!bestUncond || compareCascade(inlineCandidate, bestUncond) >= 0) {
            bestUncond = inlineCandidate;
          }
        }

        const uncondTight = parseTightUnitlessLineHeight(bestUncond?.val ?? null);
        if (uncondTight && bestUncond) {
          tightLh = { val: uncondTight, selector: bestUncond.selector };
        } else {
          for (const cond of condCandidates) {
            if (bestUncond && compareCascade(cond, bestUncond) < 0) continue;
            const parsed = parseTightUnitlessLineHeight(cond.val);
            if (parsed) {
              tightLh = { val: parsed, selector: cond.selector };
              break;
            }
          }
        }
      }

      if (!negTrack) {
        let bestUncond: CascadeCandidate | null = null;
        const condCandidates: CascadeCandidate[] = [];

        for (let ruleIdx = 0; ruleIdx < cssRules.length; ruleIdx += 1) {
          const rule = cssRules[ruleIdx];
          const matched = matchSelectorAgainstHeading(rule.selector, heading);
          if (!matched) continue;
          const decl = getEffectiveDeclaration(rule.body, 'letter-spacing');
          if (!decl) continue;
          const resolvedVal = resolveCssVarValue(decl.val, rootVars);
          const candidate: CascadeCandidate = {
            val: resolvedVal,
            selector: rule.selector,
            tier: getCssRuleTier(decl.important, Boolean(rule.layered)),
            spec: matched.specificity,
            order: ruleIdx,
          };
          if (!rule.conditional) {
            if (!bestUncond || compareCascade(candidate, bestUncond) >= 0) {
              bestUncond = candidate;
            }
          } else {
            condCandidates.push(candidate);
          }
        }

        // Fold Tailwind tracking utilities directly into the unified CSS cascade model
        const twUtilities = parseTailwindTrackingUtilities(heading.classes);
        for (const tw of twUtilities) {
          const candidate: CascadeCandidate = {
            val: tw.isNegative ? '-0.025em' : '0',
            selector: tw.rawClass,
            tier: tw.important ? 4 : 2,
            spec: [0, 1, 0],
            order: cssRules.length + tw.tailwindRank,
            isTailwind: true,
          };
          if (!tw.conditional) {
            if (!bestUncond || compareCascade(candidate, bestUncond) >= 0) {
              bestUncond = candidate;
            }
          } else {
            condCandidates.push(candidate);
          }
        }

        const inlineLs = heading.inlineStyle
          ? getEffectiveDeclaration(heading.inlineStyle, 'letter-spacing')
          : null;
        if (inlineLs) {
          const inlineCandidate: CascadeCandidate = {
            val: resolveCssVarValue(inlineLs.val, rootVars),
            selector: heading.tag,
            tier: inlineLs.important ? 6 : 3,
            spec: [0, 0, 0],
            order: cssRules.length + 1000,
          };
          if (!bestUncond || compareCascade(inlineCandidate, bestUncond) >= 0) {
            bestUncond = inlineCandidate;
          }
        }

        const uncondNeg = parseNegativeLetterSpacingValue(bestUncond?.val ?? null);
        if (uncondNeg && bestUncond) {
          negTrack = bestUncond.isTailwind
            ? {
                val: bestUncond.selector,
                selector: `<${heading.tag} class="${bestUncond.selector}">`,
                tag: heading.tag,
                isTailwind: true,
              }
            : { val: uncondNeg, selector: bestUncond.selector, tag: heading.tag };
        } else {
          for (const cond of condCandidates) {
            if (bestUncond && compareCascade(cond, bestUncond) < 0) continue;
            const parsed = parseNegativeLetterSpacingValue(cond.val);
            if (parsed) {
              negTrack = cond.isTailwind
                ? {
                    val: cond.selector,
                    selector: `<${heading.tag} class="${cond.selector}">`,
                    tag: heading.tag,
                    isTailwind: true,
                  }
                : { val: parsed, selector: cond.selector, tag: heading.tag };
              break;
            }
          }
        }
      }

      if (tightLh && negTrack) break;
    }

    if (tightLh) {
      findings.push({
        id: 'cjk-tight-display-leading',
        severity: 'P1',
        title: '中文主标题行高过紧',
        message: `中文主标题设置了西文紧凑行高 line-height: ${tightLh.val}，多行换行时字形容易贴撞。`,
        fix: '将中文主标题 line-height 调整到 1.25–1.4，确保折行呼吸感。',
        snippet: clip(`${tightLh.selector} { line-height: ${tightLh.val} }`),
      });
    }

    if (negTrack) {
      findings.push({
        id: 'cjk-negative-tracking',
        severity: 'P1',
        title: '中文标题使用了负字距',
        message: negTrack.isTailwind
          ? `中文标题（<${negTrack.tag}>）使用了西文负字距类 ${negTrack.val}，汉字等宽方块容易显得拥挤。`
          : `中文标题（<${negTrack.tag}>）设置了西文负字距 letter-spacing: ${negTrack.val}，汉字等宽方块容易显得拥挤。`,
        fix: '将中文标题 letter-spacing 归零（0），仅在纯英文标题或全大写标签上调整字距。',
        snippet: negTrack.isTailwind
          ? clip(negTrack.selector)
          : clip(`${negTrack.selector} { letter-spacing: ${negTrack.val} }`),
      });
    }
  }

  // P1-3: Large decorative ambient blur orbs (filter: blur(>=40px), strictly excluding backdrop-filter)
  const blurOrbRe = /(?:^|[;\s{])filter\s*:\s*blur\(\s*([4-9]\d|[1-9]\d{2,})px\s*\)/i;
  let blurSnippet: string | null = null;
  for (const rule of cssRules) {
    const m = blurOrbRe.exec(rule.body);
    if (m) {
      blurSnippet = m[0].replace(/^[;\s{]+/, '');
      break;
    }
  }
  if (!blurSnippet) {
    for (const st of inlineStyles) {
      const m = blurOrbRe.exec(st);
      if (m) {
        blurSnippet = m[0].replace(/^[;\s{]+/, '');
        break;
      }
    }
  }
  if (!blurSnippet) {
    for (const cls of classAttrs) {
      const m = /\b(?:blur-3xl|blur-\[(?:[4-9]\d|[1-9]\d{2,})px\])\b/.exec(cls);
      if (m) {
        blurSnippet = m[0];
        break;
      }
    }
  }
  if (blurSnippet) {
    findings.push({
      id: 'ambient-glow-blob',
      severity: 'P1',
      title: '存在大面积模糊光斑装饰',
      message: `检测到 ${blurSnippet}，背景漂浮发光色块属于典型 AI 落地页装饰套路。`,
      fix: '删除无功能意义的背景发光光斑，改用干净底色、1px 细线或真实的界面内容撑起层次。',
      snippet: clip(blurSnippet),
    });
  }

  // P1-4: Fragile external placeholder image CDNs
  const extImgMatch =
    /<img\b[^>]+src\s*=\s*["']https?:\/\/(?:images\.unsplash\.com|placehold\.co|placekitten\.com|via\.placeholder\.com|picsum\.photos|loremflickr\.com)[^"']*["']/i.exec(
      htmlWithoutStylesOrScripts
    );
  if (extImgMatch) {
    findings.push({
      id: 'external-placeholder-cdn',
      severity: 'P1',
      title: '依赖外部随机占位图链接',
      message: '外部免费图床链接离线易裂图，且常与业务主题不符。',
      fix: '改用贴合业务的内联 SVG 图示、数据图表或结构化占位容器。',
      snippet: clip(extImgMatch[0]),
    });
  }

  // P1-5: Raw hex color sprawl outside :root token blocks (distinct non-B&W hex values inside CSS property values)
  const distinctRawHexes = new Set<string>();
  for (const rule of cssRules) {
    const isRoot = isPureTokenRootSelector(rule.selector);
    for (const { prop, val } of splitDeclarations(rule.body)) {
      if (isRoot && prop.startsWith('--')) continue;
      if (prop.startsWith('--')) continue;
      const matches = val.match(/#[0-9a-fA-F]{3,8}\b/g);
      if (!matches) continue;
      for (const hex of matches) {
        const norm = normalizeHexColor(hex);
        if (norm === '#000000' || norm === '#ffffff') continue;
        distinctRawHexes.add(norm);
      }
    }
  }
  if (distinctRawHexes.size > 12) {
    findings.push({
      id: 'raw-hex-sprawl',
      severity: 'P1',
      title: '大量硬编码色值未复用设计变量',
      message: `在设计变量外发现了 ${distinctRawHexes.size} 种不同的硬编码色值，可能未遵循当前设计规范。`,
      fix: '将颜色收敛到 :root 变量（--bg / --surface / --fg / --muted / --border / --accent）并通过 var() 引用。',
      snippet: Array.from(distinctRawHexes).slice(0, 6).join(' '),
    });
  }

  // P1-6: Excessive inline var(--accent) overuse in rendered body
  const inlineAccentCount = (htmlWithoutStylesOrScripts.match(/var\(--accent\)/g) || []).length;
  if (inlineAccentCount > 6) {
    findings.push({
      id: 'accent-overuse',
      severity: 'P1',
      title: '强调色内联使用过密',
      message: `正文内联样式中出现 ${inlineAccentCount} 次 var(--accent)，会削弱主视觉焦点。`,
      fix: '将强调色克制在主操作按钮与当前激活态（每屏 2–3 处焦点），其余降级为中性文字色。',
    });
  }

  // P1-7: scrollIntoView() inside prototype scripts breaks parent preview iframe scroll
  if (/\.scrollIntoView\s*\(/.test(html)) {
    findings.push({
      id: 'scroll-into-view',
      severity: 'P1',
      title: '脚本调用了 scrollIntoView()',
      message: '在预览 iframe 中调用 scrollIntoView() 会连带拉动宿主工作区滚动条。',
      fix: '改用目标滚动容器自身的 scrollTo({ top, behavior: "smooth" })。',
    });
  }

  if (antiSlopCache.size >= ANTI_SLOP_CACHE_MAX) {
    const oldest = antiSlopCache.keys().next().value;
    if (oldest !== undefined) antiSlopCache.delete(oldest);
  }
  antiSlopCache.set(
    rawHtml,
    findings.map((f) => ({ ...f }))
  );

  return findings;
}

export function formatAntiSlopWarningsForAgent(findings: AntiSlopFinding[]): string[] {
  return findings.map(
    (f) => `[Anti-Slop ${f.severity} · ${f.id}] ${f.title}：${f.message} 建议：${f.fix}`
  );
}

const LEAKED_STAGE_PREFIX_RE = /^\s*(?:\[Stage:\s*(?:idea|sketch|prototype)\]\s*)+/i;

/**
 * Strips accidental internal context prefixes (such as `[Stage: idea]`) from assistant text
 * without trimming trailing content, safe for both live streaming previews and persisted chat turns.
 */
export function stripLeakedStagePrefix(raw: string): string {
  if (!raw) return '';
  return raw.replace(LEAKED_STAGE_PREFIX_RE, '');
}

/**
 * Strips accidental internal context prefixes (such as `[Stage: idea]`) and generic
 * robotic closing filler from assistant replies while leaving substantive content untouched.
 */
export function sanitizeAssistantReply(raw: string): string {
  if (!raw) return '';
  let text = stripLeakedStagePrefix(raw);
  const closingRe =
    /\n+(?:希望(?:这(?:些|份|个)?(?:内容|方案|修改|建议)?|以上(?:内容|方案|说明|修改|建议)?)?(?:能帮(?:助)?到您|对您有所帮助)|如果(?:您)?还有任何(?:问题|需求|想法|疑问|需要调整的地方)[，,]?\s*(?:欢迎|请)?随时(?:告诉我|沟通|联系我)|祝您(?:使用|体验|设计)愉快)[！!。.]*\s*$/;
  let prev: string;
  do {
    prev = text;
    text = text.replace(closingRe, '');
  } while (text !== prev);
  return text.trim();
}
