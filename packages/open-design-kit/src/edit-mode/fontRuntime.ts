/**
 * Prototype WebFont Auto-Resolver & CSS `@import` Hoister.
 *
 * Ensures that:
 * 1. Open-source Latin & Chinese (artistic / calligraphic / editorial / rounded / mono) Google Fonts
 *    referenced in Design System `tokens.css`, prototype `<style>` / inline `style`, or user Tweaks
 *    (`--font-display`, `--font-body`, `--font-mono`, `--font-sign`, `font-family`, `font`) are
 *    loaded non-blockingly (`media="print" onload="this.media='all'"`) from the sandbox-whitelisted
 *    `https://fonts.googleapis.com/css2` endpoint whenever not already linked or provided via `@font-face`.
 * 2. Misplaced top-level CSS `@import` statements (e.g. appended via `patch_html` after `:root {}`
 *    or produced when joining multiple `<style>` blocks) are hoisted to the top of the stylesheet
 *    so browsers never silently discard them per CSS Cascading §6.2.
 */

interface GoogleFontEntry {
  /** Exact `family=` query parameter value for `https://fonts.googleapis.com/css2` */
  query: string;
  /** Whether this typeface primarily covers CJK characters */
  isCjk?: boolean;
}

export const CURATED_GOOGLE_FONT_MAP: Readonly<Record<string, GoogleFontEntry>> = {
  // Chinese artistic / calligraphic / handwritten / signage / editorial web fonts
  'ma shan zheng': { query: 'Ma+Shan+Zheng', isCjk: true },
  'zcool kuaile': { query: 'ZCOOL+KuaiLe', isCjk: true },
  'zcool qingke huangyou': { query: 'ZCOOL+QingKe+HuangYou', isCjk: true },
  'zcool xiaowei': { query: 'ZCOOL+XiaoWei', isCjk: true },
  'long cang': { query: 'Long+Cang', isCjk: true },
  'liu jian mao cao': { query: 'Liu+Jian+Mao+Cao', isCjk: true },
  'zhi mang xing': { query: 'Zhi+Mang+Xing', isCjk: true },
  'lxgw wenkai tc': { query: 'LXGW+WenKai+TC:wght@400;700', isCjk: true },
  'lxgw wenkai mono tc': { query: 'LXGW+WenKai+Mono+TC:wght@400;700', isCjk: true },
  'noto serif sc': { query: 'Noto+Serif+SC:wght@400;600;700', isCjk: true },
  'noto sans sc': { query: 'Noto+Sans+SC:wght@400;500;700', isCjk: true },

  // Latin geometric / humanist / rounded / expressive sans-serifs
  inter: { query: 'Inter:wght@400;500;600;700' },
  'inter variable': { query: 'Inter:wght@400;500;600;700' },
  geist: { query: 'Geist:wght@400;500;600;700' },
  'geist sans': { query: 'Geist:wght@400;500;600;700' },
  'mona sans': { query: 'Mona+Sans:wght@400;500;600;700;800' },
  nunito: { query: 'Nunito:wght@600;700;800;900' },
  fredoka: { query: 'Fredoka:wght@500;600;700' },
  'space grotesk': { query: 'Space+Grotesk:wght@400;500;600;700' },
  'plus jakarta sans': { query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800' },
  'bricolage grotesque': { query: 'Bricolage+Grotesque:wght@500;600;700;800' },
  syne: { query: 'Syne:wght@600;700;800' },
  outfit: { query: 'Outfit:wght@400;500;600;700' },
  'dm sans': { query: 'DM+Sans:wght@400;500;600;700' },
  manrope: { query: 'Manrope:wght@400;500;600;700;800' },
  sora: { query: 'Sora:wght@400;500;600;700' },
  quicksand: { query: 'Quicksand:wght@500;600;700' },
  rubik: { query: 'Rubik:wght@400;500;600;700' },
  poppins: { query: 'Poppins:wght@400;500;600;700' },
  montserrat: { query: 'Montserrat:wght@400;500;600;700;800' },
  'work sans': { query: 'Work+Sans:wght@400;500;600;700' },
  'instrument sans': { query: 'Instrument+Sans:wght@400;500;600;700' },
  figtree: { query: 'Figtree:wght@400;500;600;700' },
  'cal sans': { query: 'Cal+Sans' },
  'archivo black': { query: 'Archivo+Black' },
  'bebas neue': { query: 'Bebas+Neue' },
  oswald: { query: 'Oswald:wght@500;600;700' },
  caveat: { query: 'Caveat:wght@500;600;700' },
  pacifico: { query: 'Pacifico' },

  // Latin editorial & display serifs
  fraunces: { query: 'Fraunces:opsz,wght@9..144,400;9..144,600;9..144,700' },
  'playfair display': { query: 'Playfair+Display:wght@500;600;700;800' },
  newsreader: { query: 'Newsreader:opsz,wght@6..72,400;6..72,500;6..72,600' },
  'instrument serif': { query: 'Instrument+Serif' },
  'dm serif display': { query: 'DM+Serif+Display' },
  'abril fatface': { query: 'Abril+Fatface' },
  'cormorant garamond': { query: 'Cormorant+Garamond:wght@500;600;700' },
  'source serif 4': { query: 'Source+Serif+4:opsz,wght@8..60,400;8..60,600;8..60,700' },
  'source serif pro': { query: 'Source+Serif+Pro:wght@400;600;700' },
  lora: { query: 'Lora:wght@400;500;600;700' },
  merriweather: { query: 'Merriweather:wght@400;700' },
  'libre baskerville': { query: 'Libre+Baskerville:wght@400;700' },
  'eb garamond': { query: 'EB+Garamond:wght@400;500;600;700' },
  'crimson pro': { query: 'Crimson+Pro:wght@400;500;600;700' },

  // Monospace engineering faces
  'geist mono': { query: 'Geist+Mono:wght@400;500;600' },
  geistmono: { query: 'Geist+Mono:wght@400;500;600' },
  'jetbrains mono': { query: 'JetBrains+Mono:wght@400;500;600;700' },
  'ibm plex mono': { query: 'IBM+Plex+Mono:wght@400;500;600' },
  'source code pro': { query: 'Source+Code+Pro:wght@400;500;600;700' },
  sourcecodepro: { query: 'Source+Code+Pro:wght@400;500;600;700' },
  'azeret mono': { query: 'Azeret+Mono:wght@400;500;600' },
  'fira code': { query: 'Fira+Code:wght@400;500;600' },
  'space mono': { query: 'Space+Mono:wght@400;700' },
  inconsolata: { query: 'Inconsolata:wght@400;500;600;700' },
  'roboto mono': { query: 'Roboto+Mono:wght@400;500;600' },
};

const INSTALLED_LATIN_OR_GENERIC_FAMILIES = new Set([
  'system-ui',
  '-apple-system',
  'blinkmacsystemfont',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'ui-rounded',
  'sans-serif',
  'serif',
  'monospace',
  'cursive',
  'fantasy',
  'helvetica',
  'helvetica neue',
  'arial',
  'arial black',
  'georgia',
  'times new roman',
  'times',
  'menlo',
  'monaco',
  'consolas',
  'courier new',
  'courier',
  'sf pro',
  'sf pro display',
  'sf pro text',
  'sf mono',
  'sfmono-regular',
  'segoe ui',
]);

const INSTALLED_CJK_OS_FAMILIES = new Set([
  'pingfang sc',
  'hiragino sans gb',
  'microsoft yahei',
  'heiti sc',
  'stheiti',
  'songti sc',
  'stsong',
  'simsun',
  'nsimsun',
  'kaiti sc',
  'stkaiti',
  'kaiti',
  'fangsong',
  'stfangsong',
]);

const SKIP_FONT_KEYWORDS = new Set([
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
  'normal',
  'italic',
  'oblique',
  'bold',
  'bolder',
  'lighter',
  'small-caps',
  'caption',
  'icon',
  'menu',
  'message-box',
  'small-caption',
  'status-bar',
]);

const MAX_AUTO_GOOGLE_FAMILIES = 6;

const RAW_HTML_BLOCK_RE =
  /<!--[\s\S]*?(?:-->|$)|<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)|<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)|<textarea\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/textarea\s*>|$)|<title\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/title\s*>|$)/gi;

function skipCssQuotedString(css: string, start: number): number {
  const quote = css[start];
  let i = start + 1;
  while (i < css.length) {
    if (css[i] === '\\') {
      i += 2;
      continue;
    }
    if (css[i] === quote) return i + 1;
    i += 1;
  }
  return css.length;
}

/**
 * Hoists misplaced top-level `@import ...;` rules (that appear after regular CSS rules in a
 * stylesheet) to the top of `cssText` (immediately after any leading `@charset` / statement
 * `@layer` rules) while preserving comments and string literals untouched.
 *
 * Returns `cssText` byte-for-byte unchanged if there are no misplaced `@import` rules.
 */
export function hoistCssImportsInStyleText(cssText: string): string {
  if (!cssText || !/@import\b/i.test(cssText)) return cssText;

  const len = cssText.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let sawNonImportPrologueRule = false;
  let firstPrologueEnd = 0;
  let hasMisplacedImport = false;

  const importRanges: Array<{ start: number; end: number; ruleText: string }> = [];

  while (i < len) {
    const ch = cssText[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      i += 1;
      continue;
    }

    // Comments
    if (ch === '/' && cssText[i + 1] === '*') {
      const end = cssText.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'") {
      i = skipCssQuotedString(cssText, i);
      continue;
    }

    if (ch === '{') {
      if (braceDepth === 0 && parenDepth === 0) {
        sawNonImportPrologueRule = true;
      }
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0) {
      if (ch === '@') {
        const rest = cssText.slice(i, i + 16);
        // Leading @charset "..."; or statement @layer foo, bar; (without `{`) is valid before @import
        if (/^@(?:charset|layer)\b/i.test(rest)) {
          let p = i + 1;
          let pParen = 0;
          let hitBrace = false;
          while (p < len) {
            const c = cssText[p];
            if (c === '/' && cssText[p + 1] === '*') {
              const ce = cssText.indexOf('*/', p + 2);
              p = ce === -1 ? len : ce + 2;
              continue;
            }
            if (c === '"' || c === "'") {
              p = skipCssQuotedString(cssText, p);
              continue;
            }
            if (c === '(') pParen += 1;
            else if (c === ')') pParen = Math.max(0, pParen - 1);
            else if (c === '{' && pParen === 0) {
              hitBrace = true;
              break;
            } else if (c === ';' && pParen === 0) {
              p += 1;
              break;
            }
            p += 1;
          }
          if (!hitBrace) {
            if (!sawNonImportPrologueRule) {
              firstPrologueEnd = p;
            }
            i = p;
            continue;
          }
        }

        if (/^@import(?:\s|["'(])/i.test(rest)) {
          let p = i + 7;
          let pParen = 0;
          let validImport = false;
          while (p < len) {
            const c = cssText[p];
            if (c === '/' && cssText[p + 1] === '*') {
              const ce = cssText.indexOf('*/', p + 2);
              p = ce === -1 ? len : ce + 2;
              continue;
            }
            if (c === '"' || c === "'") {
              p = skipCssQuotedString(cssText, p);
              continue;
            }
            if (c === '(') pParen += 1;
            else if (c === ')') pParen = Math.max(0, pParen - 1);
            else if (c === '{' && pParen === 0) {
              // Malformed @import followed by block
              break;
            } else if (c === ';' && pParen === 0) {
              p += 1;
              validImport = true;
              break;
            }
            p += 1;
          }
          if (validImport) {
            const ruleText = cssText.slice(i, p).trim();
            importRanges.push({ start: i, end: p, ruleText });
            if (sawNonImportPrologueRule) {
              hasMisplacedImport = true;
            } else {
              firstPrologueEnd = p;
            }
            i = p;
            continue;
          }
        }
      }

      // Any other top-level token starts a non-@import rule
      sawNonImportPrologueRule = true;
    }

    i += 1;
  }

  if (!hasMisplacedImport || importRanges.length === 0) {
    return cssText;
  }

  // Only remove and hoist the misplaced @import rules (keeping already-leading @import rules in place)
  const misplaced = importRanges.filter((r) => r.start >= firstPrologueEnd);
  if (misplaced.length === 0) return cssText;

  let rebuilt = '';
  let cursor = 0;
  for (const r of misplaced) {
    rebuilt += cssText.slice(cursor, r.start);
    cursor = r.end;
    if (cssText[cursor] === '\r' && cssText[cursor + 1] === '\n') cursor += 2;
    else if (cssText[cursor] === '\n') cursor += 1;
  }
  rebuilt += cssText.slice(cursor);

  const hoistedBlock = misplaced.map((r) => r.ruleText).join('\n');
  const before = rebuilt.slice(0, firstPrologueEnd);
  const after = rebuilt.slice(firstPrologueEnd);
  const sepBefore = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
  const sepAfter = after.startsWith('\n') || after.startsWith('\r') ? '' : '\n';
  return `${before}${sepBefore}${hoistedBlock}${sepAfter}${after}`;
}

/**
 * Hoists misplaced `@import` rules inside every `<style>` block of an HTML document
 * (outside `<script>`, `<textarea>`, `<title>`, and HTML comments).
 */
export function hoistCssImportsInHtmlStyles(html: string): string {
  if (!html || !/@import\b/i.test(html)) return html;
  RAW_HTML_BLOCK_RE.lastIndex = 0;
  let lastIdx = 0;
  let out = '';
  let changed = false;
  let m: RegExpExecArray | null;
  while ((m = RAW_HTML_BLOCK_RE.exec(html)) !== null) {
    if (m.index > lastIdx) {
      out += html.slice(lastIdx, m.index);
    }
    const block = m[0];
    if (/^<style\b/i.test(block) && /@import\b/i.test(block)) {
      const styleMatch = block.match(/^(<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?)(<\/style\s*>)$/i);
      if (styleMatch) {
        const hoisted = hoistCssImportsInStyleText(styleMatch[2]);
        if (hoisted !== styleMatch[2]) {
          changed = true;
          out += `${styleMatch[1]}${hoisted}${styleMatch[3]}`;
        } else {
          out += block;
        }
      } else {
        out += block;
      }
    } else {
      out += block;
    }
    lastIdx = m.index + block.length;
    if (block.length === 0) RAW_HTML_BLOCK_RE.lastIndex += 1;
  }
  if (lastIdx < html.length) {
    out += html.slice(lastIdx);
  }
  return changed ? out : html;
}

function normalizeFontFamilyName(raw: string): string {
  return raw
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      cur += ch;
      if (ch === quote && input[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '(') {
      parenDepth += 1;
      cur += ch;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      cur += ch;
    } else if (ch === ',' && parenDepth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function stripCssCommentsFast(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, ' ');
}

function extractDeclaredFontFaceFamilies(cssChunks: readonly string[]): Set<string> {
  const declared = new Set<string>();
  const faceRe = /@font-face\s*\{([^}]*)\}/gi;
  for (const chunk of cssChunks) {
    if (!chunk || !/@font-face/i.test(chunk)) continue;
    const cleaned = stripCssCommentsFast(chunk);
    faceRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = faceRe.exec(cleaned)) !== null) {
      const famMatch = m[1].match(/\bfont-family\s*:\s*([^;]+)/i);
      if (famMatch) {
        const fam = normalizeFontFamilyName(famMatch[1]);
        if (fam) declared.add(fam);
      }
    }
  }
  return declared;
}

function extractAlreadyLinkedGoogleFontQueries(
  html: string,
  cssChunks: readonly string[]
): Set<string> {
  const coveredQueries = new Set<string>();
  const coveredNames = new Set<string>();
  const collectFromUrl = (rawUrl: string) => {
    const decoded = rawUrl.replace(/&amp;/gi, '&');
    if (!/fonts\.(?:googleapis\.com|bunny\.net|font\.im)\/css/i.test(decoded)) return;
    const famParamRe = /[?&]family=([^&#"'\s)]+)/gi;
    let fm: RegExpExecArray | null;
    while ((fm = famParamRe.exec(decoded)) !== null) {
      const rawParam = fm[1];
      // CSS1 multi-family syntax uses `|` (e.g. family=Lora:400,700|Inter)
      for (const seg of rawParam.split('|')) {
        const baseName = decodeURIComponent(seg.split(':')[0].replace(/\+/g, ' '))
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
        if (baseName) {
          coveredNames.add(baseName);
          const mapped = CURATED_GOOGLE_FONT_MAP[baseName];
          if (mapped) coveredQueries.add(mapped.query);
        }
      }
    }
  };

  if (html) {
    const linkHrefRe = /<link\b[^>]*?\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi;
    let lm: RegExpExecArray | null;
    while ((lm = linkHrefRe.exec(html)) !== null) {
      collectFromUrl(lm[1] || lm[2] || '');
    }
  }
  const importUrlRe =
    /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)|"([^"]+)"|'([^']+)')/gi;
  for (const chunk of cssChunks) {
    if (!chunk || !/@import/i.test(chunk)) continue;
    importUrlRe.lastIndex = 0;
    let im: RegExpExecArray | null;
    while ((im = importUrlRe.exec(chunk)) !== null) {
      collectFromUrl(im[1] || im[2] || im[3] || im[4] || im[5] || '');
    }
  }

  for (const name of coveredNames) {
    const entry = CURATED_GOOGLE_FONT_MAP[name];
    if (entry) coveredQueries.add(entry.query);
  }
  return coveredQueries;
}

function extractFamilyListFromShorthandFont(rawFontVal: string): string {
  // CSS `font:` shorthand requires `<font-size>` (optionally `/ <line-height>`) right before `<font-family>`.
  const cleaned = rawFontVal.replace(/\s*!important\s*$/i, '').trim();
  if (!cleaned || /^var\(/i.test(cleaned)) return cleaned;
  const sizeMatch =
    /(?:^|\s)(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|pt|%|vw|vh|vmin|vmax|ch|ex)(?:\s*\/\s*(?:normal|[\d.]+(?:px|rem|em|%)?))?\s+([\s\S]+)$/i.exec(
      cleaned
    );
  return sizeMatch ? sizeMatch[1].trim() : '';
}

function collectFontStacksFromCss(cssText: string, outStacks: string[]): void {
  if (!cssText) return;
  const cleaned = stripCssCommentsFast(cssText);
  // Match `--font-*: ...`, `font-family: ...`, and `font: ...`
  const declRe = /(?:^|[;{]\s*)(--font-[a-z0-9_-]+|font-family|font)\s*:\s*([^;{}]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(cleaned)) !== null) {
    const prop = m[1].toLowerCase();
    const rawVal = m[2].replace(/\s*!important\s*$/i, '').trim();
    if (!rawVal) continue;
    if (prop === 'font') {
      const famPart = extractFamilyListFromShorthandFont(rawVal);
      if (famPart) outStacks.push(famPart);
    } else {
      outStacks.push(rawVal);
    }
  }
}

/**
 * Resolves the consolidated `https://fonts.googleapis.com/css2?...&display=swap` URL
 * for all curated Google Fonts referenced in `html` and `extraCssList` that are not already
 * covered by `<link>`, `@import`, or `@font-face`. Returns `''` when none are needed.
 */
export function resolveAutoGoogleFontsHref(
  html: string,
  extraCssList: readonly string[] = []
): string {
  const styleBlocks: string[] = [];
  const inlineStyles: string[] = [];

  if (html) {
    RAW_HTML_BLOCK_RE.lastIndex = 0;
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    while ((m = RAW_HTML_BLOCK_RE.exec(html)) !== null) {
      if (m.index > lastIdx) {
        const markupSeg = html.slice(lastIdx, m.index);
        const inlineRe = /\bstyle\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
        let sm: RegExpExecArray | null;
        while ((sm = inlineRe.exec(markupSeg)) !== null) {
          const sv = sm[1] || sm[2] || '';
          if (/font/i.test(sv)) inlineStyles.push(sv);
        }
      }
      const block = m[0];
      if (/^<style\b/i.test(block)) {
        const bodyMatch = block.match(/^<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)(?:<\/style\s*>|$)/i);
        if (bodyMatch && bodyMatch[1]) styleBlocks.push(bodyMatch[1]);
      }
      lastIdx = m.index + block.length;
      if (block.length === 0) RAW_HTML_BLOCK_RE.lastIndex += 1;
    }
    if (lastIdx < html.length) {
      const tailSeg = html.slice(lastIdx);
      const inlineRe = /\bstyle\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
      let sm: RegExpExecArray | null;
      while ((sm = inlineRe.exec(tailSeg)) !== null) {
        const sv = sm[1] || sm[2] || '';
        if (/font/i.test(sv)) inlineStyles.push(sv);
      }
    }
  }

  // Prioritize author prototype styles & explicit tweaks BEFORE base Design System fallback tokens
  const orderedCssChunks = [
    ...styleBlocks,
    ...inlineStyles,
    ...extraCssList.filter(Boolean),
  ];
  if (orderedCssChunks.length === 0) return '';

  // Remove `@font-face { ... }` blocks when scanning for *referenced* stacks so `@font-face` declarations
  // themselves don't trigger external Google Font fetches for already-embedded workspace brand fonts.
  const declaredFaces = extractDeclaredFontFaceFamilies(orderedCssChunks);
  const coveredQueries = extractAlreadyLinkedGoogleFontQueries(html, orderedCssChunks);

  const stacks: string[] = [];
  for (const chunk of orderedCssChunks) {
    const withoutFontFace = chunk.replace(/@font-face\s*\{[^}]*\}/gi, ' ');
    collectFontStacksFromCss(withoutFontFace, stacks);
  }
  if (stacks.length === 0) return '';

  const selectedQueries: string[] = [];
  const seenQueries = new Set<string>(coveredQueries);

  for (const stack of stacks) {
    if (selectedQueries.length >= MAX_AUTO_GOOGLE_FAMILIES) break;
    let sawInstalledLatin = false;
    let sawInstalledCjk = false;

    for (const rawItem of splitTopLevelCommas(stack)) {
      if (selectedQueries.length >= MAX_AUTO_GOOGLE_FAMILIES) break;
      const trimmed = rawItem.trim();
      if (!trimmed) continue;

      // Unwrap simple `var(--foo, Fallback Font)` fallback arguments if present
      if (/^var\(/i.test(trimmed)) {
        const innerComma = trimmed.indexOf(',');
        if (innerComma > 0 && trimmed.endsWith(')')) {
          const fallbackInner = trimmed.slice(innerComma + 1, -1).trim();
          if (fallbackInner) {
            for (const sub of splitTopLevelCommas(fallbackInner)) {
              const subFam = normalizeFontFamilyName(sub);
              if (!subFam || SKIP_FONT_KEYWORDS.has(subFam) || declaredFaces.has(subFam)) continue;
              if (INSTALLED_LATIN_OR_GENERIC_FAMILIES.has(subFam)) {
                sawInstalledLatin = true;
                continue;
              }
              if (INSTALLED_CJK_OS_FAMILIES.has(subFam)) {
                sawInstalledCjk = true;
                continue;
              }
              const entry = CURATED_GOOGLE_FONT_MAP[subFam];
              if (!entry) continue;
              if (entry.isCjk ? sawInstalledCjk : sawInstalledLatin) continue;
              if (!seenQueries.has(entry.query)) {
                seenQueries.add(entry.query);
                selectedQueries.push(entry.query);
              }
            }
          }
        }
        continue;
      }

      const fam = normalizeFontFamilyName(trimmed);
      if (!fam || SKIP_FONT_KEYWORDS.has(fam) || declaredFaces.has(fam)) continue;
      if (INSTALLED_LATIN_OR_GENERIC_FAMILIES.has(fam)) {
        sawInstalledLatin = true;
        continue;
      }
      if (INSTALLED_CJK_OS_FAMILIES.has(fam)) {
        sawInstalledCjk = true;
        continue;
      }

      const entry = CURATED_GOOGLE_FONT_MAP[fam];
      if (!entry) continue;
      if (entry.isCjk ? sawInstalledCjk : sawInstalledLatin) continue;
      if (!seenQueries.has(entry.query)) {
        seenQueries.add(entry.query);
        selectedQueries.push(entry.query);
      }
    }
  }

  if (selectedQueries.length === 0) return '';
  return `https://fonts.googleapis.com/css2?${selectedQueries.map((q) => `family=${q}`).join('&')}&display=swap`;
}

/**
 * Builds a non-blocking `<link data-od-sandbox-shim ...>` tag for auto-resolved Google Fonts,
 * or `''` when no unloaded curated Google Fonts are referenced.
 */
export function resolveAutoGoogleFontLinkTag(
  html: string,
  extraCssList: readonly string[] = [],
  opts?: { includeSandboxShimAttr?: boolean }
): string {
  const href = resolveAutoGoogleFontsHref(html, extraCssList);
  if (!href) return '';
  const shimAttr = opts?.includeSandboxShimAttr === false ? '' : ' data-od-sandbox-shim';
  const escHref = href.replace(/&/g, '&amp;');
  return `<link${shimAttr} id="hidesign-auto-webfonts" rel="stylesheet" href="${escHref}" media="print" onload="this.media='all'">`;
}

/**
 * Emits a compact browser-side JS snippet defining `ensureDynamicGoogleFonts(rawText)` so
 * 0ms `postMessage` Tweaks (`fontMood`), Design System switches, Specimen live edits, and
 * Direct Edit `fontFamily` changes dynamically mount missing Google Fonts `<link>` tags
 * in `document.head` without reloading the iframe.
 */
export function buildRuntimeDynamicWebFontLoaderJs(): string {
  const compactMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(CURATED_GOOGLE_FONT_MAP)) {
    compactMap[k] = v.query;
  }
  return `
  var __HD_GFONT_MAP__ = ${JSON.stringify(compactMap)};
  var __HD_GFONT_LOADED__ = Object.create(null);
  function ensureDynamicGoogleFonts(rawCssOrFont) {
    try {
      if (!rawCssOrFont || typeof rawCssOrFont !== 'string' || !document.head) return;
      var queries = [];
      var cleaned = rawCssOrFont.replace(/\\/\\*[\\s\\S]*?\\*\\//g, ' ');
      var tokens = cleaned.split(/[,;{}()]/);
      for (var i = 0; i < tokens.length && queries.length < 6; i++) {
        var t = tokens[i];
        var colonIdx = t.indexOf(':');
        if (colonIdx >= 0) t = t.slice(colonIdx + 1);
        var fam = t.replace(/!important/gi, '').trim().replace(/^["']+|["']+$/g, '').replace(/\\s+/g, ' ').toLowerCase();
        if (!fam) continue;
        var q = __HD_GFONT_MAP__[fam];
        if (!q || __HD_GFONT_LOADED__[q]) continue;
        var existing = document.head.querySelectorAll('link[rel="stylesheet"][href*="fonts.googleapis.com"]');
        var alreadyInDom = false;
        for (var e = 0; e < existing.length; e++) {
          var h = existing[e].getAttribute('href') || '';
          if (h.indexOf('family=' + q.split(':')[0]) !== -1) { alreadyInDom = true; break; }
        }
        __HD_GFONT_LOADED__[q] = true;
        if (!alreadyInDom) queries.push(q);
      }
      if (queries.length > 0) {
        var link = document.createElement('link');
        link.setAttribute('data-od-sandbox-shim', 'true');
        link.rel = 'stylesheet';
        link.href = 'https://fonts.googleapis.com/css2?' + queries.map(function (q) { return 'family=' + q; }).join('&') + '&display=swap';
        document.head.appendChild(link);
      }
    } catch (_) {}
  }`;
}
