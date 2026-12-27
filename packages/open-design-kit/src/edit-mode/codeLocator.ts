/**
 * Bidirectional HTML source <-> `data-od-id` character-offset & line locator for CodeMirror 6
 * Split-View synchronization. Mirrors `stampSourceIds` in `inject.ts` 1-for-1 so both already-stamped
 * AND unstamped raw HTML drafts resolve exact `od-el-N` IDs and byte/char spans deterministically.
 */

const STAMPABLE_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'span', 'strong', 'em', 'b', 'i', 'u', 's', 'small', 'mark', 'sub', 'sup',
  'code', 'pre', 'kbd', 'time', 'cite', 'q', 'abbr', 'address', 'del', 'ins',
  'button', 'a', 'img', 'svg', 'video', 'picture', 'canvas', 'hr',
  'section', 'header', 'nav', 'article', 'aside', 'main', 'footer',
  'div', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'figure', 'figcaption', 'blockquote', 'details', 'summary', 'dialog',
  'form', 'fieldset', 'legend', 'label', 'input', 'textarea', 'select', 'option',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
]);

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

export interface HtmlOdElementSpan {
  odId: string;
  tagName: string;
  /** Start offset of opening `<tag...>` in source string */
  openFrom: number;
  /** End offset of opening `<tag...>` in source string */
  openTo: number;
  /** End offset of full element `<tag>...</tag>` in source string */
  elementTo: number;
  /** 1-based line number of opening tag */
  line: number;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineNumber(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid]! <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function extractExplicitOdId(rawAttrs: string): string | null {
  const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let am: RegExpExecArray | null;
  while ((am = attrRe.exec(rawAttrs)) !== null) {
    if (am[1]!.toLowerCase() === 'data-od-id') {
      return (am[2] ?? am[3] ?? am[4] ?? '').trim();
    }
  }
  return null;
}

function hasSandboxShimAttr(rawAttrs: string): boolean {
  const strippedVals = rawAttrs.replace(/=\s*(?:"[^"]*"|'[^']*')/g, '=1');
  return /\bdata-od-sandbox-shim\b/i.test(strippedVals);
}

/**
 * Indexes every stampable HTML element in `html` with its exact `data-od-id` (either explicit
 * or deterministic `od-el-N` matching `stampSourceIds`), opening-tag range, full element range,
 * and 1-based line number.
 */
export function indexHtmlSourceOdElements(html: string): HtmlOdElementSpan[] {
  if (!html) return [];

  const existingIds = new Set<string>();
  const existingRe = /\bdata-od-id\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let em: RegExpExecArray | null;
  while ((em = existingRe.exec(html)) !== null) {
    const val = (em[1] ?? em[2] ?? '').trim();
    if (val) existingIds.add(val);
  }

  let counter = 0;
  const nextId = (): string => {
    do {
      counter += 1;
    } while (existingIds.has(`od-el-${counter}`));
    const id = `od-el-${counter}`;
    existingIds.add(id);
    return id;
  };

  const lineStarts = buildLineStarts(html);
  const spans: HtmlOdElementSpan[] = [];
  const openStack: Array<{ tagName: string; spanIdx: number }> = [];
  const seenIds = new Set<string>();

  const tokenRe =
    /<!--[\s\S]*?-->|<script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/script>|<style\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/style>|<(textarea)\b(\s(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?<\/textarea>)|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(\s(?:[^>"']|"[^"]*"|'[^']*')*)?\s*(\/?)>/gi;

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html)) !== null) {
    const matchStart = m.index;
    const full = m[0];
    const matchEnd = matchStart + full.length;

    // <textarea ...>...</textarea>
    if (m[1]) {
      const attrs = m[2] || '';
      if (hasSandboxShimAttr(attrs)) continue;
      const explicit = extractExplicitOdId(attrs);
      const odId = explicit && !seenIds.has(explicit) ? explicit : nextId();
      seenIds.add(odId);
      const openTagEnd = matchStart + `<${m[1]}${attrs}>`.length;
      spans.push({
        odId,
        tagName: 'textarea',
        openFrom: matchStart,
        openTo: openTagEnd,
        elementTo: matchEnd,
        line: offsetToLineNumber(lineStarts, matchStart),
      });
      continue;
    }

    const isClose = m[4] === '/';
    const rawTag = m[5];
    if (!rawTag) continue; // comment, <script>, or <style>
    const tagLower = rawTag.toLowerCase();

    if (isClose) {
      for (let i = openStack.length - 1; i >= 0; i -= 1) {
        if (openStack[i]!.tagName === tagLower) {
          const popped = openStack[i]!;
          if (popped.spanIdx >= 0 && spans[popped.spanIdx]) {
            spans[popped.spanIdx]!.elementTo = matchEnd;
          }
          openStack.length = i;
          break;
        }
      }
      continue;
    }

    const attrs = m[6] || '';
    const isSelfClose = m[7] === '/' || VOID_TAGS.has(tagLower);

    let spanIdx = -1;
    if (!hasSandboxShimAttr(attrs)) {
      const explicit = extractExplicitOdId(attrs);
      if (explicit !== null || STAMPABLE_TAGS.has(tagLower)) {
        const odId = explicit && !seenIds.has(explicit) ? explicit : nextId();
        seenIds.add(odId);
        spanIdx = spans.length;
        spans.push({
          odId,
          tagName: tagLower,
          openFrom: matchStart,
          openTo: matchEnd,
          elementTo: matchEnd,
          line: offsetToLineNumber(lineStarts, matchStart),
        });
      }
    }

    if (!isSelfClose) {
      openStack.push({ tagName: tagLower, spanIdx });
    }
  }

  return spans;
}

/**
 * Resolves a Canvas `data-od-id` (e.g. `"od-el-14"` or custom `"hero-cta"`) to its exact opening-tag
 * character offsets `{ from, to, elementTo, line }` inside `html` (stamped or unstamped).
 */
export function locateOdIdInHtmlSource(
  html: string,
  odId: string
): { from: number; to: number; elementTo: number; line: number; tagName: string } | null {
  const cleanId = (odId || '').trim();
  if (!html || !cleanId || cleanId.startsWith('od-dyn:')) return null;

  const spans = indexHtmlSourceOdElements(html);
  const exact = spans.find((s) => s.odId === cleanId);
  if (!exact) return null;

  return {
    from: exact.openFrom,
    to: exact.openTo,
    elementTo: exact.elementTo,
    line: exact.line,
    tagName: exact.tagName,
  };
}

/**
 * Given a cursor character offset inside CodeMirror 6, resolves the innermost enclosing
 * stampable HTML element and returns its deterministic `data-od-id` so the split-screen
 * Prototype Canvas can highlight & scroll to that element in real time.
 */
export function resolveEnclosingOdIdAtOffset(
  html: string,
  cursorOffset: number
): { odId: string; tagName: string; from: number; to: number; line: number } | null {
  if (!html || !Number.isFinite(cursorOffset)) return null;
  const clamped = Math.max(0, Math.min(html.length, Math.floor(cursorOffset)));
  const spans = indexHtmlSourceOdElements(html);

  let best: HtmlOdElementSpan | null = null;
  for (const s of spans) {
    if (clamped >= s.openFrom && clamped <= s.elementTo) {
      if (
        !best ||
        s.openFrom >= best.openFrom
      ) {
        best = s;
      }
    }
  }

  if (!best) return null;
  return {
    odId: best.odId,
    tagName: best.tagName,
    from: best.openFrom,
    to: best.openTo,
    line: best.line,
  };
}

/**
 * Computes the minimal single-span `{ from, to, insert }` replacement between `currentText`
 * and `nextText` (preserving UTF-16 surrogate pairs) so CodeMirror 6 external sync transactions
 * keep cursor selection, code folds, and scroll position intact instead of wiping `0..doc.length`.
 */
export function computeMinimalTextChange(
  currentText: string,
  nextText: string
): { from: number; to: number; insert: string } | null {
  if (currentText === nextText) return null;
  const curLen = currentText.length;
  const nextLen = nextText.length;
  const minLen = Math.min(curLen, nextLen);

  const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
  const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

  let prefix = 0;
  while (prefix < minLen && currentText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
    prefix += 1;
  }
  if (
    prefix > 0 &&
    (isHighSurrogate(currentText.charCodeAt(prefix - 1)) ||
      isHighSurrogate(nextText.charCodeAt(prefix - 1)))
  ) {
    prefix -= 1;
  }

  let curEnd = curLen;
  let nextEnd = nextLen;
  while (
    curEnd > prefix &&
    nextEnd > prefix &&
    currentText.charCodeAt(curEnd - 1) === nextText.charCodeAt(nextEnd - 1)
  ) {
    curEnd -= 1;
    nextEnd -= 1;
  }
  if (
    (curEnd < curLen && isLowSurrogate(currentText.charCodeAt(curEnd))) ||
    (nextEnd < nextLen && isLowSurrogate(nextText.charCodeAt(nextEnd)))
  ) {
    curEnd += 1;
    nextEnd += 1;
  }

  return {
    from: prefix,
    to: curEnd,
    insert: nextText.slice(prefix, nextEnd),
  };
}
