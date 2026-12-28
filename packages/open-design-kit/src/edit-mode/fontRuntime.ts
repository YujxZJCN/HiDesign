/**
 * Prototype WebFont Auto-Resolver, Zero-Byte `@font-face` Alias Bridge & CSS `@import` Hoister.
 *
 * Ensures that:
 * 1. Open-source Latin & Chinese (artistic / calligraphic / editorial / rounded / mono) Google Fonts
 *    referenced in Design System `tokens.css`, prototype `<style>` / inline `style`, runtime JS DOM
 *    mutations, or user Tweaks (`--font`, `--font-*`, `--*-font`, `--ff-*`, `--mono`, `--sans`,
 *    `--serif`, `font-family`, `font`) are loaded non-blockingly (`media="print" onload="..."`)
 *    from the sandbox-whitelisted `https://fonts.googleapis.com/css2` endpoint whenever not already
 *    linked or provided via `@font-face`.
 * 2. Spelling aliases (`GeistMono`, `SourceCodePro`, `Geist Sans`, `Inter Variable`, `LXGW WenKai`)
 *    and unbundled proprietary Design-System display/body/mono face names (`Feather Bold`,
 *    `DIN Round Pro`, `Anthropic Serif`, `Circular`, `CursorGothic`, `Söhne`, etc.) automatically
 *    bridge to their loaded Google Fonts `@font-face` rules via CSSOM with zero extra network bytes
 *    whenever no custom Brand Font `@font-face` defines that family.
 * 3. Misplaced top-level CSS `@import` statements (e.g. appended via `patch_html` after `:root {}`
 *    or produced when joining multiple `<style>` blocks) are hoisted to the top of the stylesheet
 *    so browsers never silently discard them per CSS Cascading §6.2.
 */

export interface GoogleFontEntry {
  /** Exact `family=` query parameter value for `https://fonts.googleapis.com/css2` */
  query: string;
  /** Whether this typeface primarily covers CJK characters */
  isCjk?: boolean;
  /**
   * When the referenced CSS family name differs from Google Fonts' `@font-face` `font-family`
   * (e.g. `"GeistMono"` -> `"Geist Mono"`, `"LXGW WenKai"` -> `"LXGW WenKai TC"`, or unbundled
   * proprietary `"Feather Bold"` -> `"Nunito"`), specifies the canonical Google Font family name
   * and display-cased alias name so runtime CSSOM clones `@font-face` with zero extra network bytes.
   */
  canonicalFamily?: string;
  aliasFamily?: string;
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
  'lxgw wenkai': {
    query: 'LXGW+WenKai+TC:wght@400;700',
    isCjk: true,
    canonicalFamily: 'LXGW WenKai TC',
    aliasFamily: 'LXGW WenKai',
  },
  'lxgw wenkai mono tc': { query: 'LXGW+WenKai+Mono+TC:wght@400;700', isCjk: true },
  'lxgw wenkai mono': {
    query: 'LXGW+WenKai+Mono+TC:wght@400;700',
    isCjk: true,
    canonicalFamily: 'LXGW WenKai Mono TC',
    aliasFamily: 'LXGW WenKai Mono',
  },
  'noto serif sc': { query: 'Noto+Serif+SC:wght@400;600;700', isCjk: true },
  'noto sans sc': { query: 'Noto+Sans+SC:wght@400;500;700', isCjk: true },

  // Latin geometric / humanist / rounded / expressive sans-serifs
  inter: { query: 'Inter:wght@400;500;600;700' },
  'inter variable': {
    query: 'Inter:wght@400;500;600;700',
    canonicalFamily: 'Inter',
    aliasFamily: 'Inter Variable',
  },
  'inter fallback': {
    query: 'Inter:wght@400;500;600;700',
    canonicalFamily: 'Inter',
    aliasFamily: 'Inter Fallback',
  },
  geist: { query: 'Geist:wght@400;500;600;700' },
  'geist sans': {
    query: 'Geist:wght@400;500;600;700',
    canonicalFamily: 'Geist',
    aliasFamily: 'Geist Sans',
  },
  'mona sans': { query: 'Mona+Sans:wght@400;500;600;700;800' },
  nunito: { query: 'Nunito:wght@600;700;800;900' },
  'nunito sans': { query: 'Nunito+Sans:wght@400;600;700;800' },
  fredoka: { query: 'Fredoka:wght@500;600;700' },
  'space grotesk': { query: 'Space+Grotesk:wght@400;500;600;700' },
  spacegrotesk: {
    query: 'Space+Grotesk:wght@400;500;600;700',
    canonicalFamily: 'Space Grotesk',
    aliasFamily: 'SpaceGrotesk',
  },
  'plus jakarta sans': { query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800' },
  plusjakartasans: {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'PlusJakartaSans',
  },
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
  roboto: { query: 'Roboto:wght@400;500;700' },
  'open sans': { query: 'Open+Sans:wght@400;600;700' },
  lato: { query: 'Lato:wght@400;700' },
  'noto sans': { query: 'Noto+Sans:wght@400;500;600;700' },
  lexend: { query: 'Lexend:wght@400;500;600;700' },
  archivo: { query: 'Archivo:wght@400;500;600;700' },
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
  'noto serif': { query: 'Noto+Serif:wght@400;600;700' },
  lora: { query: 'Lora:wght@400;500;600;700' },
  merriweather: { query: 'Merriweather:wght@400;700' },
  'libre baskerville': { query: 'Libre+Baskerville:wght@400;700' },
  'eb garamond': { query: 'EB+Garamond:wght@400;500;600;700' },
  'crimson pro': { query: 'Crimson+Pro:wght@400;500;600;700' },
  'bodoni moda': { query: 'Bodoni+Moda:opsz,wght@6..96,500;6..96,700' },
  cinzel: { query: 'Cinzel:wght@500;600;700' },
  spectral: { query: 'Spectral:wght@400;500;600;700' },

  // Monospace engineering faces
  'geist mono': { query: 'Geist+Mono:wght@400;500;600' },
  geistmono: {
    query: 'Geist+Mono:wght@400;500;600',
    canonicalFamily: 'Geist Mono',
    aliasFamily: 'GeistMono',
  },
  'jetbrains mono': { query: 'JetBrains+Mono:wght@400;500;600;700' },
  jetbrainsmono: {
    query: 'JetBrains+Mono:wght@400;500;600;700',
    canonicalFamily: 'JetBrains Mono',
    aliasFamily: 'JetBrainsMono',
  },
  'ibm plex mono': { query: 'IBM+Plex+Mono:wght@400;500;600' },
  'source code pro': { query: 'Source+Code+Pro:wght@400;500;600;700' },
  sourcecodepro: {
    query: 'Source+Code+Pro:wght@400;500;600;700',
    canonicalFamily: 'Source Code Pro',
    aliasFamily: 'SourceCodePro',
  },
  'azeret mono': { query: 'Azeret+Mono:wght@400;500;600' },
  'fira code': { query: 'Fira+Code:wght@400;500;600' },
  'space mono': { query: 'Space+Mono:wght@400;700' },
  inconsolata: { query: 'Inconsolata:wght@400;500;600;700' },
  'roboto mono': { query: 'Roboto+Mono:wght@400;500;600' },

  // Unbundled proprietary Design-System faces bridged to open-source equivalents when not provided via @font-face
  'feather bold': {
    query: 'Nunito:wght@600;700;800;900',
    canonicalFamily: 'Nunito',
    aliasFamily: 'Feather Bold',
  },
  'din round pro': {
    query: 'Nunito:wght@600;700;800;900',
    canonicalFamily: 'Nunito',
    aliasFamily: 'DIN Round Pro',
  },
  'anthropic serif': {
    query: 'Newsreader:opsz,wght@6..72,400;6..72,500;6..72,600',
    canonicalFamily: 'Newsreader',
    aliasFamily: 'Anthropic Serif',
  },
  'anthropic sans': {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'Anthropic Sans',
  },
  'anthropic mono': {
    query: 'JetBrains+Mono:wght@400;500;600;700',
    canonicalFamily: 'JetBrains Mono',
    aliasFamily: 'Anthropic Mono',
  },
  signifier: {
    query: 'Source+Serif+4:opsz,wght@8..60,400;8..60,600;8..60,700',
    canonicalFamily: 'Source Serif 4',
    aliasFamily: 'Signifier',
  },
  'argent cf': {
    query: 'Source+Serif+4:opsz,wght@8..60,400;8..60,600;8..60,700',
    canonicalFamily: 'Source Serif 4',
    aliasFamily: 'Argent CF',
  },
  jjannon: {
    query: 'Newsreader:opsz,wght@6..72,400;6..72,500;6..72,600',
    canonicalFamily: 'Newsreader',
    aliasFamily: 'jjannon',
  },
  'söhne': { query: 'Inter:wght@400;500;600;700', canonicalFamily: 'Inter', aliasFamily: 'Söhne' },
  sohne: { query: 'Inter:wght@400;500;600;700', canonicalFamily: 'Inter', aliasFamily: 'Sohne' },
  'sohne-var': {
    query: 'Inter:wght@400;500;600;700',
    canonicalFamily: 'Inter',
    aliasFamily: 'sohne-var',
  },
  'söhne mono': {
    query: 'JetBrains+Mono:wght@400;500;600;700',
    canonicalFamily: 'JetBrains Mono',
    aliasFamily: 'Söhne Mono',
  },
  'sohne mono': {
    query: 'JetBrains+Mono:wght@400;500;600;700',
    canonicalFamily: 'JetBrains Mono',
    aliasFamily: 'Sohne Mono',
  },
  figmasans: {
    query: 'Inter:wght@400;500;600;700',
    canonicalFamily: 'Inter',
    aliasFamily: 'figmaSans',
  },
  figmamono: {
    query: 'JetBrains+Mono:wght@400;500;600;700',
    canonicalFamily: 'JetBrains Mono',
    aliasFamily: 'figmaMono',
  },
  notioninter: {
    query: 'Inter:wght@400;500;600;700',
    canonicalFamily: 'Inter',
    aliasFamily: 'NotionInter',
  },
  'ant sans': {
    query: 'Inter:wght@400;500;600;700',
    canonicalFamily: 'Inter',
    aliasFamily: 'Ant Sans',
  },
  coinbasedisplay: {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'CoinbaseDisplay',
  },
  'coinbase display': {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'Coinbase Display',
  },
  coinbasesans: {
    query: 'Inter:wght@400;500;600;700',
    canonicalFamily: 'Inter',
    aliasFamily: 'CoinbaseSans',
  },
  'coinbase sans': {
    query: 'Inter:wght@400;500;600;700',
    canonicalFamily: 'Inter',
    aliasFamily: 'Coinbase Sans',
  },
  coinbasetext: {
    query: 'Inter:wght@400;500;600;700',
    canonicalFamily: 'Inter',
    aliasFamily: 'CoinbaseText',
  },
  'airbnb cereal vf': {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'Airbnb Cereal VF',
  },
  'airbnb cereal app': {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'Airbnb Cereal App',
  },
  circular: {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'Circular',
  },
  circularsp: {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'CircularSp',
  },
  spotifymixuititle: {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'SpotifyMixUITitle',
  },
  spotifymixui: {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'SpotifyMixUI',
  },
  'gg sans': {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'gg sans',
  },
  'gg mono': {
    query: 'JetBrains+Mono:wght@400;500;600;700',
    canonicalFamily: 'JetBrains Mono',
    aliasFamily: 'gg mono',
  },
  larsseit: {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'Larsseit',
  },
  'gt walsheim': {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'GT Walsheim',
  },
  'gt walsheim medium': {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'GT Walsheim Medium',
  },
  'gt walsheim framer medium': {
    query: 'Plus+Jakarta+Sans:wght@400;500;600;700;800',
    canonicalFamily: 'Plus Jakarta Sans',
    aliasFamily: 'GT Walsheim Framer Medium',
  },
  cursorgothic: {
    query: 'Space+Grotesk:wght@400;500;600;700',
    canonicalFamily: 'Space Grotesk',
    aliasFamily: 'CursorGothic',
  },
  coheretext: {
    query: 'Space+Grotesk:wght@400;500;600;700',
    canonicalFamily: 'Space Grotesk',
    aliasFamily: 'CohereText',
  },
  coheremono: {
    query: 'JetBrains+Mono:wght@400;500;600;700',
    canonicalFamily: 'JetBrains Mono',
    aliasFamily: 'CohereMono',
  },
  waldenburg: {
    query: 'Space+Grotesk:wght@400;500;600;700',
    canonicalFamily: 'Space Grotesk',
    aliasFamily: 'Waldenburg',
  },
  'berkeley mono': {
    query: 'JetBrains+Mono:wght@400;500;600;700',
    canonicalFamily: 'JetBrains Mono',
    aliasFamily: 'Berkeley Mono',
  },
  berkeleymono: {
    query: 'JetBrains+Mono:wght@400;500;600;700',
    canonicalFamily: 'JetBrains Mono',
    aliasFamily: 'berkeleyMono',
  },
};

/**
 * Only truly universal CSS generic/system keywords and ubiquitous core web-safe Latin families
 * count as shadowing subsequent web fonts. Single-OS or non-web-exposed literal names (`SF Pro Display`,
 * `SF Mono`, `Segoe UI`, `Menlo`, `Monaco`, `Consolas`) are intentionally excluded so cross-platform
 * fallbacks like `"SF Pro Display", "Inter", sans-serif` still auto-resolve `Inter`.
 */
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
  'courier new',
  'courier',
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

const NON_FAMILY_FONT_VAR_RE =
  /^--font-(?:size|weight|style|smoothing|feature|variation|optical|stretch|kerning|variant|scale|synthesis)\b/i;

const MAX_AUTO_GOOGLE_FAMILIES = 8;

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

function safeDecodeUriComponent(raw: string): string {
  if (!raw || raw.indexOf('%') === -1) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/%[0-9A-Fa-f]{2}/g, (m) => {
      try {
        return decodeURIComponent(m);
      } catch {
        return m;
      }
    });
  }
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
      const styleMatch = block.match(
        /^(<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?)(<\/style\s*>)$/i
      );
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
  markupOnlyHtml: string,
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
        const baseName = safeDecodeUriComponent(seg.split(':')[0].replace(/\+/g, ' '))
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
        if (baseName) {
          coveredNames.add(baseName);
          const mapped = CURATED_GOOGLE_FONT_MAP[baseName];
          if (mapped && !mapped.canonicalFamily) {
            coveredQueries.add(mapped.query);
          }
        }
      }
    }
  };

  if (markupOnlyHtml) {
    const linkHrefRe = /<link\b[^>]*?\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi;
    let lm: RegExpExecArray | null;
    while ((lm = linkHrefRe.exec(markupOnlyHtml)) !== null) {
      collectFromUrl(lm[1] || lm[2] || '');
    }
  }
  const importUrlRe =
    /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)|"([^"]+)"|'([^']+)')/gi;
  for (const chunk of cssChunks) {
    if (!chunk || !/@import/i.test(chunk)) continue;
    const cleanedChunk = stripCssCommentsFast(chunk);
    importUrlRe.lastIndex = 0;
    let im: RegExpExecArray | null;
    while ((im = importUrlRe.exec(cleanedChunk)) !== null) {
      collectFromUrl(im[1] || im[2] || im[3] || im[4] || im[5] || '');
    }
  }

  for (const name of coveredNames) {
    const entry = CURATED_GOOGLE_FONT_MAP[name];
    if (entry && !entry.canonicalFamily) coveredQueries.add(entry.query);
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
  // Match `--font`, `--font-*`, `--*-font`, `--ff-*`, `--mono`, `--sans`, `--serif`, `font-family`, and `font`
  const declRe =
    /(?:^|[;{]\s*)(--font(?:-[a-z0-9_-]+)?|--[a-z0-9_-]+-font|--ff-[a-z0-9_-]+|--(?:mono|sans|serif)|font-family|font)\s*:\s*([^;{}]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(cleaned)) !== null) {
    const prop = m[1].toLowerCase();
    if (NON_FAMILY_FONT_VAR_RE.test(prop)) continue;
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

export interface AutoGoogleFontResolution {
  href: string;
  /** Pairs of `[aliasFamily, canonicalGoogleFamily]` needing zero-byte CSSOM `@font-face` bridging */
  aliases: Array<[string, string]>;
}

export function resolveAutoGoogleFontResolution(
  html: string,
  extraCssList: readonly string[] = []
): AutoGoogleFontResolution {
  const styleBlocks: string[] = [];
  const inlineStyles: string[] = [];
  const markupSegments: string[] = [];

  if (html) {
    RAW_HTML_BLOCK_RE.lastIndex = 0;
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    while ((m = RAW_HTML_BLOCK_RE.exec(html)) !== null) {
      if (m.index > lastIdx) {
        const markupSeg = html.slice(lastIdx, m.index);
        markupSegments.push(markupSeg);
        const inlineRe = /\bstyle\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
        let sm: RegExpExecArray | null;
        while ((sm = inlineRe.exec(markupSeg)) !== null) {
          const sv = sm[1] || sm[2] || '';
          if (/font|--/i.test(sv)) inlineStyles.push(sv);
        }
      }
      const block = m[0];
      if (/^<style\b/i.test(block)) {
        const bodyMatch = block.match(
          /^<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)(?:<\/style\s*>|$)/i
        );
        if (bodyMatch && bodyMatch[1]) styleBlocks.push(bodyMatch[1]);
      }
      lastIdx = m.index + block.length;
      if (block.length === 0) RAW_HTML_BLOCK_RE.lastIndex += 1;
    }
    if (lastIdx < html.length) {
      const tailSeg = html.slice(lastIdx);
      markupSegments.push(tailSeg);
      const inlineRe = /\bstyle\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
      let sm: RegExpExecArray | null;
      while ((sm = inlineRe.exec(tailSeg)) !== null) {
        const sv = sm[1] || sm[2] || '';
        if (/font|--/i.test(sv)) inlineStyles.push(sv);
      }
    }
  }

  // Match exact CSS cascade priority:
  // When callers pass `[explicitTweaksCss, designTokensCss]`, user Tweaks override author `<style>`,
  // while author `<style>` overrides base Design System `tokens.css`.
  const nonEmptyExtras = extraCssList.filter(Boolean);
  const orderedCssChunks =
    extraCssList.length >= 2
      ? [
          ...(extraCssList[0] ? [extraCssList[0]] : []),
          ...styleBlocks,
          ...inlineStyles,
          ...extraCssList.slice(1).filter(Boolean),
        ]
      : [...styleBlocks, ...inlineStyles, ...nonEmptyExtras];

  if (orderedCssChunks.length === 0) {
    return { href: '', aliases: [] };
  }

  // Remove `@font-face { ... }` blocks when scanning for *referenced* stacks so `@font-face` declarations
  // themselves don't trigger external Google Font fetches for already-embedded workspace brand fonts.
  const declaredFaces = extractDeclaredFontFaceFamilies(orderedCssChunks);
  const coveredQueries = extractAlreadyLinkedGoogleFontQueries(
    markupSegments.join('\n'),
    orderedCssChunks
  );

  const stacks: string[] = [];
  for (const chunk of orderedCssChunks) {
    const withoutFontFace = chunk.replace(/@font-face\s*\{[^}]*\}/gi, ' ');
    collectFontStacksFromCss(withoutFontFace, stacks);
  }
  if (stacks.length === 0) {
    return { href: '', aliases: [] };
  }

  const primaryCandidates: GoogleFontEntry[] = [];
  const secondaryCandidates: GoogleFontEntry[] = [];
  const aliasMap = new Map<string, [string, string]>();

  const recordAliasIfNeeded = (entry: GoogleFontEntry, rawLabel: string) => {
    if (!entry.canonicalFamily) return;
    const cleanRaw = rawLabel.trim().replace(/^["']+|["']+$/g, '').replace(/\s+/g, ' ').trim();
    const aliasName = cleanRaw || entry.aliasFamily || '';
    if (!aliasName) return;
    const lowerAlias = aliasName.toLowerCase();
    if (lowerAlias === entry.canonicalFamily.toLowerCase()) return;
    if (!aliasMap.has(lowerAlias)) {
      aliasMap.set(lowerAlias, [aliasName, entry.canonicalFamily]);
    }
  };

  for (const stack of stacks) {
    let sawInstalledLatin = false;
    let sawInstalledCjk = false;
    let primaryLatinQuery: string | null = null;
    let primaryCjkQuery: string | null = null;

    const inspectCandidateToken = (rawToken: string) => {
      const fam = normalizeFontFamilyName(rawToken);
      if (!fam || SKIP_FONT_KEYWORDS.has(fam) || declaredFaces.has(fam)) return;
      if (INSTALLED_LATIN_OR_GENERIC_FAMILIES.has(fam)) {
        sawInstalledLatin = true;
        return;
      }
      if (INSTALLED_CJK_OS_FAMILIES.has(fam)) {
        sawInstalledCjk = true;
        return;
      }
      const entry = CURATED_GOOGLE_FONT_MAP[fam];
      if (!entry) return;
      if (entry.isCjk ? sawInstalledCjk : sawInstalledLatin) return;

      recordAliasIfNeeded(entry, rawToken);
      if (entry.isCjk) {
        if (!primaryCjkQuery || primaryCjkQuery === entry.query) {
          primaryCjkQuery = entry.query;
          primaryCandidates.push(entry);
        } else {
          secondaryCandidates.push(entry);
        }
      } else {
        if (!primaryLatinQuery || primaryLatinQuery === entry.query) {
          primaryLatinQuery = entry.query;
          primaryCandidates.push(entry);
        } else {
          secondaryCandidates.push(entry);
        }
      }
    };

    for (const rawItem of splitTopLevelCommas(stack)) {
      const trimmed = rawItem.trim();
      if (!trimmed) continue;

      // Unwrap simple `var(--foo, Fallback Font)` fallback arguments if present
      if (/^var\(/i.test(trimmed)) {
        const innerComma = trimmed.indexOf(',');
        if (innerComma > 0 && trimmed.endsWith(')')) {
          const fallbackInner = trimmed.slice(innerComma + 1, -1).trim();
          if (fallbackInner) {
            for (const sub of splitTopLevelCommas(fallbackInner)) {
              inspectCandidateToken(sub);
            }
          }
        }
        continue;
      }

      inspectCandidateToken(trimmed);
    }
  }

  const selectedQueries: string[] = [];
  const seenQueries = new Set<string>(coveredQueries);
  const includedQueries = new Set<string>(coveredQueries);

  // Pass 1: Guarantee primary lead Latin & CJK faces across active Tweaks, HTML styles, and Design System tokens
  // Pass 2: Include explicit secondary webfont fallbacks if budget remains under MAX_AUTO_GOOGLE_FAMILIES
  for (const entry of [...primaryCandidates, ...secondaryCandidates]) {
    if (selectedQueries.length >= MAX_AUTO_GOOGLE_FAMILIES) break;
    if (!seenQueries.has(entry.query)) {
      seenQueries.add(entry.query);
      includedQueries.add(entry.query);
      selectedQueries.push(entry.query);
    }
  }

  // Only emit aliases whose underlying canonical Google Font query is actually loaded (either auto-selected or already linked)
  const activeCanonicals = new Set<string>();
  for (const entry of Object.values(CURATED_GOOGLE_FONT_MAP)) {
    if (includedQueries.has(entry.query)) {
      if (entry.canonicalFamily) {
        activeCanonicals.add(entry.canonicalFamily.toLowerCase());
      } else {
        const baseName = safeDecodeUriComponent(entry.query.split(':')[0].replace(/\+/g, ' '))
          .trim()
          .toLowerCase();
        if (baseName) activeCanonicals.add(baseName);
      }
    }
  }
  const activeAliases = Array.from(aliasMap.values()).filter(([, canonical]) =>
    activeCanonicals.has(canonical.toLowerCase())
  );

  if (selectedQueries.length === 0) {
    return { href: '', aliases: activeAliases };
  }
  const href = `https://fonts.googleapis.com/css2?${selectedQueries
    .map((q) => `family=${q}`)
    .join('&')}&display=swap`;
  return { href, aliases: activeAliases };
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
  return resolveAutoGoogleFontResolution(html, extraCssList).href;
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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
  const { href, aliases } = resolveAutoGoogleFontResolution(html, extraCssList);
  if (!href) return '';
  const isStandalone = opts?.includeSandboxShimAttr === false;
  const shimAttr = isStandalone ? '' : ' data-od-sandbox-shim';
  const escHref = escapeHtmlAttr(href);
  const aliasSpec =
    aliases.length > 0
      ? ` data-hd-font-aliases="${escapeHtmlAttr(
          aliases.map(([alias, canonical]) => `${alias}=${canonical}`).join('|')
        )}"`
      : '';
  const onloadJs =
    aliases.length > 0
      ? "this.media='all';window.__hdSyncFontAliases&&window.__hdSyncFontAliases(this)"
      : "this.media='all'";
  const linkTag = `<link${shimAttr} id="hidesign-auto-webfonts" rel="stylesheet" crossorigin="anonymous" href="${escHref}"${aliasSpec} media="print" onload="${onloadJs}">`;
  if (isStandalone) {
    return `${linkTag}\n<noscript><link rel="stylesheet" crossorigin="anonymous" href="${escHref}"></noscript>`;
  }
  return linkTag;
}

/**
 * Emits a compact browser-side JS snippet defining:
 * - `window.__hdSyncFontAliases(linkEl)`: zero-byte CSSOM `@font-face` bridge for spelling aliases
 *   (`GeistMono`, `SourceCodePro`, `LXGW WenKai`) and unbundled proprietary Design-System faces
 *   (`Feather Bold` -> `Nunito`, `Anthropic Serif` -> `Newsreader`, `Circular` -> `Plus Jakarta Sans`).
 * - `ensureDynamicGoogleFonts(rawText)`: 0ms dynamic Google Fonts loader for `postMessage` Tweaks,
 *   Design System token switches, Specimen live edits, Direct Edit `fontFamily`, and runtime JS mutations.
 * - Coalesced `MutationObserver` watching author `<script>` runtime `style` attribute & `<style>` updates.
 */
export function buildRuntimeDynamicWebFontLoaderJs(opts?: {
  includeSandboxShimAttr?: boolean;
}): string {
  const useShimAttr = opts?.includeSandboxShimAttr !== false;
  const compactMap: Record<string, string | [string, string, string]> = {};
  for (const [k, v] of Object.entries(CURATED_GOOGLE_FONT_MAP)) {
    if (v.canonicalFamily) {
      compactMap[k] = [v.query, v.canonicalFamily, v.aliasFamily || k];
    } else {
      compactMap[k] = v.query;
    }
  }
  const shimSetStyleJs = useShimAttr
    ? "styleEl.setAttribute('data-od-sandbox-shim', 'true');"
    : '';
  const shimSetLinkJs = useShimAttr
    ? "link.setAttribute('data-od-sandbox-shim', 'true');"
    : '';
  const shimCheckTargetJs = useShimAttr
    ? "if (rec.target.hasAttribute && rec.target.hasAttribute('data-od-sandbox-shim')) continue;"
    : '';
  const shimCheckNodeJs = useShimAttr
    ? "if (nd.hasAttribute && nd.hasAttribute('data-od-sandbox-shim')) continue;"
    : '';
  const shimCheckParentJs = useShimAttr
    ? "!(pStyle.hasAttribute && pStyle.hasAttribute('data-od-sandbox-shim'))"
    : 'true';
  const shimCheckCharParentJs = useShimAttr
    ? "!(ps.hasAttribute && ps.hasAttribute('data-od-sandbox-shim'))"
    : 'true';
  const shimSkipBootElJs = useShimAttr
    ? "if (el.hasAttribute && el.hasAttribute('data-od-sandbox-shim')) continue;"
    : '';
  return `
  var __HD_GFONT_MAP__ = ${JSON.stringify(compactMap)};
  var __HD_GFONT_LOADED__ = Object.create(null);
  var __HD_GFONT_ALIASES__ = Object.create(null);
  var __HD_GFONT_APPLIED_ALIASES__ = Object.create(null);
  function __hdHasGoogleFontInDom(query) {
    if (!document || !document.head) return false;
    var base = String(query || '').split(':')[0];
    if (!base) return false;
    var links = document.head.querySelectorAll('link[rel="stylesheet"][href*="fonts.googleapis.com"]');
    var escBase = base.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&');
    var exactRe = new RegExp('[?&]family=' + escBase + '(?:[:&]|$)', 'i');
    for (var i = 0; i < links.length; i++) {
      var h = links[i].getAttribute('href') || '';
      if (exactRe.test(h)) return true;
    }
    return false;
  }
  function __hdSyncFontAliases(optLink) {
    try {
      if (!document || !document.head) return;
      var links = optLink && optLink.tagName
        ? [optLink]
        : Array.prototype.slice.call(document.head.querySelectorAll('link[rel="stylesheet"][href*="fonts.googleapis.com"]'));
      for (var li = 0; li < links.length; li++) {
        var lnk = links[li];
        var attrSpec = lnk.getAttribute && lnk.getAttribute('data-hd-font-aliases');
        if (attrSpec) {
          var pairs = attrSpec.split('|');
          for (var pi = 0; pi < pairs.length; pi++) {
            var eq = pairs[pi].indexOf('=');
            if (eq > 0) {
              var aName = pairs[pi].slice(0, eq).trim();
              var cName = pairs[pi].slice(eq + 1).trim();
              if (aName && cName) __HD_GFONT_ALIASES__[aName.toLowerCase()] = [aName, cName];
            }
          }
        }
      }
      var aliasKeys = Object.keys(__HD_GFONT_ALIASES__);
      if (aliasKeys.length === 0) return;
      var allLinks = document.head.querySelectorAll('link[rel="stylesheet"][href*="fonts.googleapis.com"]');
      var newRules = [];
      for (var ai = 0; ai < aliasKeys.length; ai++) {
        var ak = aliasKeys[ai];
        if (__HD_GFONT_APPLIED_ALIASES__[ak]) continue;
        var pair = __HD_GFONT_ALIASES__[ak];
        var aliasFam = pair[0];
        var canonLower = pair[1].toLowerCase();
        var matchedForAlias = false;
        for (var si = 0; si < allLinks.length; si++) {
          var sheet = null;
          try { sheet = allLinks[si].sheet; } catch (_) { sheet = null; }
          if (!sheet) continue;
          var cssRules = null;
          try { cssRules = sheet.cssRules; } catch (_) { cssRules = null; }
          if (!cssRules) continue;
          for (var ri = 0; ri < cssRules.length; ri++) {
            var rt = cssRules[ri] && cssRules[ri].cssText ? String(cssRules[ri].cssText) : '';
            if (!rt || rt.indexOf('@font-face') === -1) continue;
            var fm = rt.match(/font-family\\s*:\\s*["']?([^;"']+)["']?\\s*;/i);
            if (fm && fm[1] && fm[1].trim().toLowerCase() === canonLower) {
              var safeAlias = aliasFam.replace(/["\\\\]/g, '');
              newRules.push(rt.replace(/font-family\\s*:\\s*[^;]+;/i, 'font-family: "' + safeAlias + '";'));
              matchedForAlias = true;
            }
          }
        }
        if (matchedForAlias) __HD_GFONT_APPLIED_ALIASES__[ak] = true;
      }
      if (newRules.length > 0) {
        var styleEl = document.getElementById('hidesign-webfont-aliases');
        if (!styleEl) {
          styleEl = document.createElement('style');
          styleEl.id = 'hidesign-webfont-aliases';
          ${shimSetStyleJs}
          document.head.appendChild(styleEl);
        }
        styleEl.textContent = (styleEl.textContent ? styleEl.textContent + '\\n' : '') + newRules.join('\\n');
      }
    } catch (_) {}
  }
  try { window.__hdSyncFontAliases = __hdSyncFontAliases; } catch (_) {}
  function __hdExtractShorthandFamilies(val) {
    var m = /(?:^|\\s)(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:px|rem|em|pt|%|vw|vh|vmin|vmax|ch|ex)(?:\\s*\\/\\s*(?:normal|[\\d.]+(?:px|rem|em|%)?))?\\s+([\\s\\S]+)$/i.exec(val);
    return m ? m[1] : val;
  }
  function ensureDynamicGoogleFonts(rawCssOrFont) {
    try {
      if (!rawCssOrFont || typeof rawCssOrFont !== 'string' || !document || !document.head) return;
      var queries = [];
      var hasNewAlias = false;
      var cleaned = rawCssOrFont.replace(/\\/\\*[\\s\\S]*?\\*\\//g, ' ');
      var statements = cleaned.split(/[;{}]/);
      for (var s = 0; s < statements.length && queries.length < 8; s++) {
        var stmt = statements[s];
        if (!stmt) continue;
        var colonIdx = stmt.indexOf(':');
        if (colonIdx >= 0) {
          var prop = stmt.slice(0, colonIdx).trim().toLowerCase();
          if (prop.indexOf('--font-size') === 0 || prop.indexOf('--font-weight') === 0) continue;
          stmt = stmt.slice(colonIdx + 1);
        }
        stmt = __hdExtractShorthandFamilies(stmt.replace(/!important/gi, '').trim());
        var parts = stmt.split(/[(),]/);
        for (var i = 0; i < parts.length && queries.length < 8; i++) {
          var fam = parts[i].trim().replace(/^["']+|["']+$/g, '').replace(/\\s+/g, ' ').toLowerCase();
          if (!fam || fam.indexOf('--') === 0) continue;
          var entry = __HD_GFONT_MAP__[fam];
          if (!entry) continue;
          var q = typeof entry === 'string' ? entry : entry[0];
          if (typeof entry !== 'string' && entry[1] && entry[2]) {
            var ak = entry[2].toLowerCase();
            if (!__HD_GFONT_ALIASES__[ak]) {
              __HD_GFONT_ALIASES__[ak] = [entry[2], entry[1]];
              hasNewAlias = true;
            }
          }
          if (__HD_GFONT_LOADED__[q]) continue;
          var alreadyInDom = __hdHasGoogleFontInDom(q);
          __HD_GFONT_LOADED__[q] = true;
          if (!alreadyInDom) queries.push(q);
        }
      }
      if (queries.length > 0) {
        var link = document.createElement('link');
        ${shimSetLinkJs}
        link.rel = 'stylesheet';
        link.crossOrigin = 'anonymous';
        link.onload = function () { __hdSyncFontAliases(link); };
        link.href = 'https://fonts.googleapis.com/css2?' + queries.map(function (q) { return 'family=' + q; }).join('&') + '&display=swap';
        document.head.appendChild(link);
      } else if (hasNewAlias) {
        __hdSyncFontAliases();
      }
    } catch (_) {}
  }
  function __hdScanExistingRuntimeFontStyles() {
    try {
      if (!document || !document.querySelectorAll) return;
      var samples = [];
      var styled = document.querySelectorAll('[style]');
      for (var i = 0; i < styled.length && i < 250 && samples.length < 24; i++) {
        var el = styled[i];
        ${shimSkipBootElJs}
        var sv = el.getAttribute && el.getAttribute('style');
        if (sv && (/font/i.test(sv) || sv.indexOf('--') !== -1)) samples.push(sv);
      }
      var dynStyles = document.querySelectorAll('style');
      for (var j = 0; j < dynStyles.length && j < 24 && samples.length < 32; j++) {
        var el = dynStyles[j];
        ${shimSkipBootElJs}
        if (el.id && el.id.indexOf('hidesign-') === 0) continue;
        var st = el.textContent || '';
        if (st && (/font/i.test(st) || st.indexOf('--') !== -1)) samples.push(st);
      }
      if (samples.length > 0) ensureDynamicGoogleFonts(samples.join('; '));
    } catch (_) {}
  }
  __hdSyncFontAliases();
  __hdScanExistingRuntimeFontStyles();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('load', function () {
      __hdSyncFontAliases();
      __hdScanExistingRuntimeFontStyles();
    }, { once: true });
  }
  if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
    try {
      var __hdMutBuf = [];
      var __hdMutScheduled = false;
      var __hdFlushFontMut = function () {
        __hdMutScheduled = false;
        if (__hdMutBuf.length === 0) return;
        var batch = __hdMutBuf.join('; ');
        __hdMutBuf.length = 0;
        ensureDynamicGoogleFonts(batch);
      };
      var __hdQueueFontSample = function (txt) {
        if (!txt || (!/font/i.test(txt) && txt.indexOf('--') === -1 && !/["']/.test(txt))) return;
        if (__hdMutBuf.length < 24) __hdMutBuf.push(txt);
        if (!__hdMutScheduled) {
          __hdMutScheduled = true;
          if (typeof queueMicrotask === 'function') queueMicrotask(__hdFlushFontMut);
          else setTimeout(__hdFlushFontMut, 0);
        }
      };
      var __hdFontObs = new MutationObserver(function (records) {
        for (var r = 0; r < records.length; r++) {
          var rec = records[r];
          if (rec.type === 'attributes' && rec.target && rec.target.getAttribute) {
            ${shimCheckTargetJs}
            var sv = rec.target.getAttribute('style') || '';
            if (sv && (/font/i.test(sv) || sv.indexOf('--') !== -1)) __hdQueueFontSample(sv);
          } else if (rec.type === 'childList' && rec.addedNodes) {
            for (var n = 0; n < rec.addedNodes.length; n++) {
              var nd = rec.addedNodes[n];
              if (!nd) continue;
              if (nd.nodeType === 1) {
                ${shimCheckNodeJs}
                if (nd.tagName === 'STYLE' && nd.textContent) __hdQueueFontSample(nd.textContent);
                else if (nd.getAttribute) {
                  var isv = nd.getAttribute('style');
                  if (isv && (/font/i.test(isv) || isv.indexOf('--') !== -1)) __hdQueueFontSample(isv);
                }
              } else if (nd.nodeType === 3 && nd.parentNode && nd.parentNode.tagName === 'STYLE') {
                var pStyle = nd.parentNode;
                if (${shimCheckParentJs}) {
                  __hdQueueFontSample(nd.nodeValue || '');
                }
              }
            }
          } else if (rec.type === 'characterData' && rec.target && rec.target.parentNode && rec.target.parentNode.tagName === 'STYLE') {
            var ps = rec.target.parentNode;
            if (${shimCheckCharParentJs}) {
              __hdQueueFontSample(rec.target.nodeValue || '');
            }
          }
        }
      });
      __hdFontObs.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['style'],
      });
    } catch (_) {}
  }`;
}
