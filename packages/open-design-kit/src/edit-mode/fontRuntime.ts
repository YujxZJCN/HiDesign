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

/**
 * Neutralizes top-level `@import` rules inside `cssText` whose decoded URL has already been
 * synchronously pre-inlined into `<head>` (`#hidesign-cached-webfonts`), preventing sandboxed
 * `srcdoc` frames from making redundant render-blocking cross-origin `@import` fetches or
 * overriding pre-inlined `font-display: block` base64 `@font-face` rules with later `swap` rules.
 */
export function stripPreInlinedCssImportsInStyleText(
  cssText: string,
  inlinedHrefs?: ReadonlySet<string>
): string {
  if (!cssText || !inlinedHrefs || inlinedHrefs.size === 0 || !/@import\b/i.test(cssText)) {
    return cssText;
  }
  const len = cssText.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  const muteRanges: Array<{ start: number; end: number }> = [];

  while (i < len) {
    const ch = cssText[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      i += 1;
      continue;
    }
    if (ch === '/' && cssText[i + 1] === '*') {
      const end = cssText.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipCssQuotedString(cssText, i);
      continue;
    }
    if (ch === '{') {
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
    if (braceDepth === 0 && parenDepth === 0 && ch === '@') {
      const rest = cssText.slice(i, i + 16);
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
          else if (c === '{' && pParen === 0) break;
          else if (c === ';' && pParen === 0) {
            p += 1;
            validImport = true;
            break;
          }
          p += 1;
        }
        if (validImport) {
          const ruleText = cssText.slice(i, p);
          const urlMatch =
            /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)|"([^"]+)"|'([^']+)')/i.exec(
              ruleText
            );
          const rawUrl = (
            urlMatch?.[1] ||
            urlMatch?.[2] ||
            urlMatch?.[3] ||
            urlMatch?.[4] ||
            urlMatch?.[5] ||
            ''
          )
            .replace(/&amp;/gi, '&')
            .trim();
          if (rawUrl && inlinedHrefs.has(rawUrl)) {
            muteRanges.push({ start: i, end: p });
          }
          i = p;
          continue;
        }
      }
    }
    i += 1;
  }

  if (muteRanges.length === 0) return cssText;
  let out = '';
  let cursor = 0;
  for (const r of muteRanges) {
    out += cssText.slice(cursor, r.start) + '/* hd-inlined-import */';
    cursor = r.end;
  }
  out += cssText.slice(cursor);
  return out;
}

/**
 * Neutralizes pre-inlined `@import` font rules inside every `<style>` block of an HTML document
 * (outside `<script>`, `<textarea>`, `<title>`, and HTML comments).
 */
export function stripPreInlinedCssImportsInHtmlStyles(
  html: string,
  inlinedHrefs?: ReadonlySet<string>
): string {
  if (!html || !inlinedHrefs || inlinedHrefs.size === 0 || !/@import\b/i.test(html)) return html;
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
        const stripped = stripPreInlinedCssImportsInStyleText(styleMatch[2], inlinedHrefs);
        if (stripped !== styleMatch[2]) {
          changed = true;
          out += `${styleMatch[1]}${stripped}${styleMatch[3]}`;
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

export const HIDESIGN_FONT_GATE_CSS = [
  'html[data-hd-fonts-loading="1"] { background-color: var(--bg, var(--surface, #ffffff)); }',
  'html[data-theme="dark"], html.dark { color-scheme: dark; }',
  'html[data-hd-fonts-loading="1"][data-theme="dark"], html.dark[data-hd-fonts-loading="1"] { background-color: var(--bg, var(--surface, #141413)); }',
  '@keyframes hidesign-font-gate-fallback { to { opacity: 1; } }',
  'html[data-hd-fonts-loading="1"] body { opacity: 0 !important; animation: hidesign-font-gate-fallback 0s 3.6s forwards; }',
  '@media print { html[data-hd-fonts-loading="1"] body { opacity: 1 !important; animation: none !important; } }',
].join('\n');

const EXTERNAL_FONT_HOST_RE =
  /fonts\.(?:googleapis\.com|bunny\.net|font\.im)|use\.typekit\.net/i;

/**
 * Determines at compile/injection time whether a prototype HTML document + Design System / Tweaks CSS
 * references any external webfont stylesheets, `@import` font rules, or embedded `@font-face` rules
 * that should be synchronized before first body reveal. Pure system-font documents return `false`
 * so they incur zero gating overhead.
 */
export function hasInitialWebFontsToAwait(
  html: string,
  extraCssList: readonly string[] = [],
  autoFontTag = ''
): boolean {
  if (autoFontTag && autoFontTag.trim().length > 0) return true;

  for (const css of extraCssList) {
    if (!css) continue;
    const cleaned = stripCssCommentsFast(css);
    if (/@font-face\b/i.test(cleaned)) return true;
    if (/@import\b/i.test(cleaned) && EXTERNAL_FONT_HOST_RE.test(cleaned)) return true;
  }

  if (!html) return false;
  RAW_HTML_BLOCK_RE.lastIndex = 0;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  const checkMarkupChunk = (seg: string): boolean =>
    /<link\b[^>]*>/i.test(seg) && EXTERNAL_FONT_HOST_RE.test(seg);

  while ((m = RAW_HTML_BLOCK_RE.exec(html)) !== null) {
    if (m.index > lastIdx && checkMarkupChunk(html.slice(lastIdx, m.index))) {
      return true;
    }
    const block = m[0];
    if (/^<style\b/i.test(block)) {
      const cleaned = stripCssCommentsFast(block);
      if (/@font-face\b/i.test(cleaned)) return true;
      if (/@import\b/i.test(cleaned) && EXTERNAL_FONT_HOST_RE.test(cleaned)) return true;
    }
    lastIdx = m.index + block.length;
    if (block.length === 0) RAW_HTML_BLOCK_RE.lastIndex += 1;
  }
  if (lastIdx < html.length && checkMarkupChunk(html.slice(lastIdx))) {
    return true;
  }
  return false;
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

export function extractDeclaredCssFontFaceFamilies(
  html: string,
  extraCssList: readonly string[] = []
): Set<string> {
  const chunks: string[] = [...extraCssList.filter(Boolean)];
  if (html && /@font-face/i.test(html)) {
    RAW_HTML_BLOCK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = RAW_HTML_BLOCK_RE.exec(html)) !== null) {
      const block = m[0];
      if (/^<style\b/i.test(block) && /@font-face/i.test(block)) {
        const bodyMatch = block.match(
          /^<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)(?:<\/style\s*>|$)/i
        );
        if (bodyMatch?.[1]) chunks.push(bodyMatch[1]);
      }
      if (block.length === 0) RAW_HTML_BLOCK_RE.lastIndex += 1;
    }
  }
  return extractDeclaredFontFaceFamilies(chunks);
}

export interface SynchronousWebFontResolveInput {
  html: string;
  extraCssList?: readonly string[];
  extraSampleText?: string;
  autoResolution?: AutoGoogleFontResolution;
  includeSandboxShimAttr?: boolean;
}

export interface SynchronousWebFontResolveResult {
  styleTagsHtml: string;
  inlinedHrefs: ReadonlySet<string>;
  allExternalFontsInlined: boolean;
}

export type SynchronousWebFontResolver = (
  input: SynchronousWebFontResolveInput
) => SynchronousWebFontResolveResult | null;

interface GlobalSyncWebFontState {
  resolver: SynchronousWebFontResolver | null;
  epoch: number;
}

const GLOBAL_SYNC_WEBFONT_KEY = '__HIDESIGN_SYNC_WEBFONT_STATE__';

function getGlobalSyncWebFontState(): GlobalSyncWebFontState {
  const g = globalThis as unknown as Record<string, GlobalSyncWebFontState | undefined>;
  let st = g[GLOBAL_SYNC_WEBFONT_KEY];
  if (!st) {
    st = { resolver: null, epoch: 0 };
    g[GLOBAL_SYNC_WEBFONT_KEY] = st;
  }
  return st;
}

export function registerSynchronousWebFontResolver(
  resolver: SynchronousWebFontResolver | null
): void {
  getGlobalSyncWebFontState().resolver = resolver;
}

export function bumpSynchronousWebFontCacheEpoch(): number {
  const st = getGlobalSyncWebFontState();
  st.epoch += 1;
  return st.epoch;
}

export function getSynchronousWebFontCacheEpoch(): number {
  return getGlobalSyncWebFontState().epoch;
}

export function resolveSynchronousWebFontHeadBlock(
  input: SynchronousWebFontResolveInput
): SynchronousWebFontResolveResult | null {
  const resolver = getGlobalSyncWebFontState().resolver;
  if (!resolver) return null;
  try {
    return resolver(input);
  } catch {
    return null;
  }
}

/**
 * Builds a high-priority preloaded, non-blocking `<link data-od-sandbox-shim ...>` tag pair for
 * auto-resolved Google Fonts, or `''` when no unloaded curated Google Fonts are referenced.
 */
export function resolveAutoGoogleFontLinkTag(
  html: string,
  extraCssList: readonly string[] = [],
  opts?: {
    includeSandboxShimAttr?: boolean;
    preInlined?: boolean;
    preResolved?: AutoGoogleFontResolution;
  }
): string {
  const { href, aliases } =
    opts?.preResolved ?? resolveAutoGoogleFontResolution(html, extraCssList);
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
  if (opts?.preInlined && !isStandalone) {
    return `<link${shimAttr} id="hidesign-auto-webfonts" rel="stylesheet" crossorigin="anonymous" href="${escHref}"${aliasSpec} data-hd-font-inlined="1" media="print">`;
  }
  const preloadTag = `<link${shimAttr} id="hidesign-auto-webfonts-preload" rel="preload" as="style" crossorigin="anonymous" href="${escHref}">`;
  const onloadJs =
    aliases.length > 0
      ? "this.__hdFontLinkLoaded=true;if(!this.__hdFontCachedHit)this.media='all';window.__hdSyncFontAliases&&window.__hdSyncFontAliases(this);window.__hdNotifyFontLinkSettled&&window.__hdNotifyFontLinkSettled(this,false)"
      : "this.__hdFontLinkLoaded=true;if(!this.__hdFontCachedHit)this.media='all';window.__hdNotifyFontLinkSettled&&window.__hdNotifyFontLinkSettled(this,false)";
  const onerrorJs =
    'this.__hdFontLinkErrored=true;window.__hdNotifyFontLinkSettled&&window.__hdNotifyFontLinkSettled(this,true)';
  const linkTag = `${preloadTag}\n<link${shimAttr} id="hidesign-auto-webfonts" rel="stylesheet" crossorigin="anonymous" href="${escHref}"${aliasSpec} media="print" onload="${onloadJs}" onerror="${onerrorJs}">`;
  if (isStandalone) {
    return `${linkTag}\n<noscript><link rel="stylesheet" crossorigin="anonymous" href="${escHref}"></noscript>`;
  }
  return linkTag;
}

export interface RuntimeDynamicWebFontLoaderOptions {
  includeSandboxShimAttr?: boolean;
  /**
   * When true, activates the fail-safe `<head>` First-Paint Font Gate (`data-hd-fonts-loading="1"`)
   * so `<body>` reveals only once active webfont stylesheets, CSSOM `@font-face` aliases, and
   * visible glyph binaries have decoded (eliminating FOUT / glyph-swap jumps).
   */
  awaitInitialFonts?: boolean;
  /**
   * Optional pre-resolved `[aliasFamily, canonicalGoogleFamily]` pairs so aliases still bridge
   * from Frame 0 even when the canonical Google Font query was already linked by author `<link>` or `@import`.
   */
  initialAliases?: ReadonlyArray<readonly [string, string]>;
  /**
   * Optional JS expression evaluating to the active screen filePath (e.g. `ACTIVE_FILE` or `"index.html"`).
   * When provided, posts `{ type: 'HIDESIGN_FONTS_READY', filePath }` to `window.parent` on font settlement.
   */
  notifyParentFilePathExpr?: string;
  /**
   * Optional extra `postMessage` event type (e.g. `'HIDESIGN_THUMB_FONTS_READY'`) posted alongside
   * `'HIDESIGN_FONTS_READY'` on initial font settlement.
   */
  extraReadyMessageType?: string;
}

/**
 * Emits a compact, idempotent browser-side JS snippet defining:
 * - Zero-FOUT `<head>` First-Paint Font Gate (`data-hd-fonts-loading="1"`) awaiting external font
 *   stylesheets, zero-byte CSSOM `@font-face` alias rules, and active `document.fonts.load(...)`
 *   subset binaries before revealing `<body>` (with instant 0ms offline `onerror` & 1150ms fail-safe).
 * - `window.__hdSyncFontAliases(linkEl)`: zero-byte CSSOM `@font-face` bridge for spelling aliases
 *   (`GeistMono`, `SourceCodePro`, `LXGW WenKai`) and unbundled proprietary Design-System faces
 *   (`Feather Bold` -> `Nunito`, `Anthropic Serif` -> `Newsreader`, `Circular` -> `Plus Jakarta Sans`).
 * - `ensureDynamicGoogleFonts(rawText, optOnReady)`: atomic dynamic Google Fonts loader for `postMessage`
 *   Tweaks, Design System token switches, Specimen live edits, Direct Edit `fontFamily`, and runtime JS mutations.
 * - Coalesced `MutationObserver` watching author `<script>` runtime `style` attribute & `<style>` updates.
 */
export function buildRuntimeDynamicWebFontLoaderJs(
  opts?: RuntimeDynamicWebFontLoaderOptions
): string {
  const useShimAttr = opts?.includeSandboxShimAttr !== false;
  const shouldAwaitInitial = Boolean(opts?.awaitInitialFonts);
  const initialAliases = Array.isArray(opts?.initialAliases) ? opts.initialAliases : [];
  const filePathExpr = opts?.notifyParentFilePathExpr || '';
  const extraMsgType = opts?.extraReadyMessageType || '';
  const compactMap: Record<string, string | [string, string, string]> = {};
  const cjkFontKeyMap: Record<string, 1> = {};
  for (const [k, v] of Object.entries(CURATED_GOOGLE_FONT_MAP)) {
    if (v.isCjk) cjkFontKeyMap[k] = 1;
    if (v.canonicalFamily) {
      compactMap[k] = [v.query, v.canonicalFamily, v.aliasFamily || k];
    } else {
      compactMap[k] = v.query;
    }
  }
  const installedLatinMap = Object.fromEntries(
    Array.from(INSTALLED_LATIN_OR_GENERIC_FAMILIES, (k) => [k, 1])
  );
  const installedCjkMap = Object.fromEntries(
    Array.from(INSTALLED_CJK_OS_FAMILIES, (k) => [k, 1])
  );
  const shimSetStyleJs = useShimAttr
    ? "styleEl.setAttribute('data-od-sandbox-shim', 'true');"
    : '';
  const shimSetCacheStyleJs = useShimAttr
    ? "cacheStyle.setAttribute('data-od-sandbox-shim', 'true');"
    : '';
  const shimSetLinkJs = useShimAttr
    ? "link.setAttribute('data-od-sandbox-shim', 'true');"
    : '';
  const shimSetPreloadJs = useShimAttr
    ? "pl.setAttribute('data-od-sandbox-shim', 'true');"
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
  const postReadyJs = filePathExpr
    ? `
      try {
        if (typeof window !== 'undefined' && window.parent && window.parent !== window && typeof window.parent.postMessage === 'function') {
          var __hdFp = ${filePathExpr};
          window.parent.postMessage({ type: 'HIDESIGN_FONTS_READY', filePath: __hdFp }, '*');
          ${extraMsgType ? `window.parent.postMessage({ type: ${JSON.stringify(extraMsgType)}, filePath: __hdFp }, '*');` : ''}
        }
      } catch (_) {}`
    : extraMsgType
      ? `
      try {
        if (typeof window !== 'undefined' && window.parent && window.parent !== window && typeof window.parent.postMessage === 'function') {
          window.parent.postMessage({ type: ${JSON.stringify(extraMsgType)} }, '*');
        }
      } catch (_) {}`
      : '';

  return `
  var __hdExistingFontRt = (typeof window !== 'undefined' && window.__HD_WEBFONT_RUNTIME__) ? window.__HD_WEBFONT_RUNTIME__ : null;
  var __hdSyncFontAliases;
  var ensureDynamicGoogleFonts;
  var __hdRevealFontsNow;
  if (__hdExistingFontRt) {
    __hdSyncFontAliases = __hdExistingFontRt.syncAliases;
    ensureDynamicGoogleFonts = __hdExistingFontRt.ensureDynamicGoogleFonts;
    __hdRevealFontsNow = __hdExistingFontRt.revealNow;
  } else {
    var __HD_GFONT_MAP__ = ${JSON.stringify(compactMap)};
    var __HD_CJK_KEYS__ = ${JSON.stringify(cjkFontKeyMap)};
    var __HD_INSTALLED_LAT__ = ${JSON.stringify(installedLatinMap)};
    var __HD_INSTALLED_CJK__ = ${JSON.stringify(installedCjkMap)};
    var __HD_GFONT_LOADED__ = Object.create(null);
    var __HD_FAM_DECODED__ = Object.create(null);
    var __HD_GFONT_ALIASES__ = Object.create(null);
    var __HD_GFONT_APPLIED_ALIASES__ = Object.create(null);
    var __HD_INIT_ALIASES__ = ${JSON.stringify(initialAliases)};
    for (var __hdAi = 0; __hdAi < __HD_INIT_ALIASES__.length; __hdAi++) {
      var __hdAp = __HD_INIT_ALIASES__[__hdAi];
      if (__hdAp && __hdAp[0] && __hdAp[1]) {
        __HD_GFONT_ALIASES__[String(__hdAp[0]).toLowerCase()] = [String(__hdAp[0]), String(__hdAp[1])];
      }
    }
    var __hdNativeSetTimeout = typeof setTimeout === 'function' ? setTimeout : null;
    var __hdNativeClearTimeout = typeof clearTimeout === 'function' ? clearTimeout : null;
    var __hdNativeRAF = (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function')
      ? function (cb) { return window.requestAnimationFrame(cb); }
      : null;
    var __hdFontLinkListeners = [];
    var __hdCacheHitListeners = [];
    var __hdCacheMissListeners = [];
    var __hdParentCacheSettled = false;
    function __hdNotifyFontLinkSettled(lnk, isErr) {
      if (lnk) {
        if (isErr) lnk.__hdFontLinkErrored = true;
        else lnk.__hdFontLinkLoaded = true;
      }
      var copy = __hdFontLinkListeners.slice();
      for (var i = 0; i < copy.length; i++) {
        try { copy[i](lnk, !!isErr); } catch (_) {}
      }
    }
    try { if (typeof window !== 'undefined') window.__hdNotifyFontLinkSettled = __hdNotifyFontLinkSettled; } catch (_) {}
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('error', function (ev) {
        var t = ev && ev.target;
        if (t && String(t.tagName || '').toUpperCase() === 'LINK') {
          __hdNotifyFontLinkSettled(t, true);
        }
      }, true);
      window.addEventListener('load', function (ev) {
        var t = ev && ev.target;
        if (t && String(t.tagName || '').toUpperCase() === 'LINK') {
          t.__hdFontLinkLoaded = true;
        }
      }, true);
    }
    function __hdSafeDecodeFamily(raw) {
      var s = String(raw || '').replace(/\\+/g, ' ');
      if (s.indexOf('%') !== -1) {
        try { s = decodeURIComponent(s); } catch (_) {}
      }
      return s.replace(/\\s+/g, ' ').trim();
    }
    function __hdCollectAuthorDeclaredFontFaces(optExtraCss) {
      var map = Object.create(null);
      var scanCss = function (txt) {
        if (!txt || txt.indexOf('@font-face') === -1) return;
        var fRe = /@font-face\\s*\\{([^}]*)\\}/gi;
        var fm;
        while ((fm = fRe.exec(txt)) !== null) {
          var nm = fm[1].match(/\\bfont-family\\s*:\\s*([^;]+)/i);
          if (nm && nm[1]) {
            var clean = nm[1].trim().replace(/^["']+|["']+$/g, '').replace(/\\s+/g, ' ').toLowerCase();
            if (clean) map[clean] = true;
          }
        }
      };
      if (typeof optExtraCss === 'string' && optExtraCss) scanCss(optExtraCss);
      if (document && document.querySelectorAll) {
        var styles = document.querySelectorAll('style');
        for (var i = 0; i < styles.length; i++) {
          var sid = styles[i].id || '';
          if (sid === 'hidesign-webfont-aliases' || sid === 'hidesign-cached-webfonts') continue;
          scanCss(styles[i].textContent || '');
        }
      }
      return map;
    }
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
      if (document.querySelectorAll) {
        var styles = document.querySelectorAll('style');
        for (var si = 0; si < styles.length; si++) {
          var st = styles[si].textContent || '';
          if (st.indexOf('@import') !== -1 && st.indexOf('fonts.googleapis.com') !== -1 && exactRe.test(st)) {
            return true;
          }
        }
      }
      return false;
    }
    __hdSyncFontAliases = function (optLink, optDeltaCssText) {
      try {
        if (!document || !document.head) return;
        var isDeltaOnly = typeof optDeltaCssText === 'string' && optDeltaCssText.length > 0;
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
        var authorFaces = __hdCollectAuthorDeclaredFontFaces();
        var ruleTexts = [];
        if (isDeltaOnly) {
          var dFaceRe = /@font-face\\s*\\{[^}]*\\}/gi;
          var dfm;
          while ((dfm = dFaceRe.exec(optDeltaCssText)) !== null) {
            ruleTexts.push(dfm[0]);
          }
        } else {
          var allLinks = document.head.querySelectorAll('link[rel="stylesheet"][href*="fonts.googleapis.com"]');
          for (var si = 0; si < allLinks.length; si++) {
            var sheet = null;
            try { sheet = allLinks[si].sheet; } catch (_) { sheet = null; }
            if (!sheet) continue;
            var cssRules = null;
            try { cssRules = sheet.cssRules; } catch (_) { cssRules = null; }
            if (!cssRules) continue;
            for (var ri = 0; ri < cssRules.length; ri++) {
              var rt = cssRules[ri] && cssRules[ri].cssText ? String(cssRules[ri].cssText) : '';
              if (rt && rt.indexOf('@font-face') !== -1) ruleTexts.push(rt);
            }
          }
          if (document.querySelectorAll) {
            var impStyles = document.querySelectorAll('style');
            for (var isi = 0; isi < impStyles.length; isi++) {
              var stTxt = impStyles[isi].textContent || '';
              if (stTxt.indexOf('@import') === -1 || stTxt.indexOf('fonts.googleapis.com') === -1) continue;
              var stSheet = null;
              try { stSheet = impStyles[isi].sheet; } catch (_) { stSheet = null; }
              if (!stSheet) continue;
              var stRules = null;
              try { stRules = stSheet.cssRules; } catch (_) { stRules = null; }
              if (!stRules) continue;
              for (var sri = 0; sri < stRules.length; sri++) {
                var impRule = stRules[sri];
                var childSheet = null;
                try { childSheet = impRule && impRule.styleSheet; } catch (_) { childSheet = null; }
                if (!childSheet) continue;
                var childRules = null;
                try { childRules = childSheet.cssRules; } catch (_) { childRules = null; }
                if (!childRules) continue;
                for (var cri = 0; cri < childRules.length; cri++) {
                  var crt = childRules[cri] && childRules[cri].cssText ? String(childRules[cri].cssText) : '';
                  if (crt && crt.indexOf('@font-face') !== -1) ruleTexts.push(crt);
                }
              }
            }
          }
          var cachedStyleEl = document.getElementById ? document.getElementById('hidesign-cached-webfonts') : null;
          if (cachedStyleEl && cachedStyleEl.textContent) {
            var cFaceRe = /@font-face\\s*\\{[^}]*\\}/gi;
            var cfm;
            while ((cfm = cFaceRe.exec(cachedStyleEl.textContent)) !== null) {
              ruleTexts.push(cfm[0]);
            }
          }
        }
        if (ruleTexts.length === 0) return;
        var newRules = [];
        for (var ai = 0; ai < aliasKeys.length; ai++) {
          var ak = aliasKeys[ai];
          if (authorFaces[ak]) continue;
          if (!isDeltaOnly && __HD_GFONT_APPLIED_ALIASES__[ak]) continue;
          var pair = __HD_GFONT_ALIASES__[ak];
          var aliasFam = pair[0];
          var canonLower = pair[1].toLowerCase();
          var matchedForAlias = false;
          for (var rti = 0; rti < ruleTexts.length; rti++) {
            var ruleStr = ruleTexts[rti];
            var fm = ruleStr.match(/font-family\\s*:\\s*["']?([^;"']+)["']?\\s*;/i);
            if (fm && fm[1] && fm[1].trim().toLowerCase() === canonLower) {
              var safeAlias = aliasFam.replace(/["\\\\]/g, '');
              newRules.push(ruleStr.replace(/font-family\\s*:\\s*[^;]+;/i, 'font-family: "' + safeAlias + '";'));
              matchedForAlias = true;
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
    };
    try { if (typeof window !== 'undefined') window.__hdSyncFontAliases = __hdSyncFontAliases; } catch (_) {}
    function __hdBuildUniqueSampleText(maxChars) {
      var cap = maxChars || 1200;
      var out = '';
      var seen = Object.create(null);
      var pushChars = function (str) {
        if (!str || typeof str !== 'string') return;
        for (var i = 0; i < str.length && out.length < cap; i++) {
          var ch = str.charAt(i);
          if (ch <= ' ') continue;
          if (!seen[ch]) {
            seen[ch] = true;
            out += ch;
          }
        }
      };
      try {
        if (document && document.body) {
          if (typeof document.createTreeWalker === 'function') {
            var walker = document.createTreeWalker(document.body, 4);
            var tn;
            while ((tn = walker.nextNode()) && out.length < cap) {
              var pTag = tn.parentNode && tn.parentNode.tagName ? String(tn.parentNode.tagName).toUpperCase() : '';
              if (pTag === 'SCRIPT' || pTag === 'STYLE' || pTag === 'NOSCRIPT') continue;
              pushChars(tn.nodeValue || '');
            }
          } else if (typeof document.body.textContent === 'string') {
            pushChars(document.body.textContent);
          }
          if (out.length < cap && typeof document.body.querySelectorAll === 'function') {
            var attrEls = document.body.querySelectorAll('input,textarea,[placeholder],[aria-label],template');
            for (var ai = 0; ai < attrEls.length && out.length < cap; ai++) {
              var ael = attrEls[ai];
              if (!ael) continue;
              if (ael.tagName === 'TEMPLATE' && ael.content && typeof ael.content.textContent === 'string') {
                pushChars(ael.content.textContent);
                continue;
              }
              if (ael.getAttribute) {
                pushChars(ael.getAttribute('placeholder') || '');
                pushChars(ael.getAttribute('aria-label') || '');
                pushChars(ael.getAttribute('value') || '');
              }
              if (typeof ael.value === 'string' && ael.value) pushChars(ael.value);
            }
          }
        }
      } catch (_) {
        if (document && document.body && typeof document.body.textContent === 'string') {
          pushChars(document.body.textContent);
        }
      }
      return out;
    }
    var __HD_CACHED_HREFS__ = Object.create(null);
    var __hdCachedHrefList = [];
    var __hdSampledNonAscii = Object.create(null);
    var __hdPendingCacheReq = null;
    var __hdHadPreInlinedCache = false;
    function __hdRecordSampledNonAscii(str) {
      if (!str || typeof str !== 'string') return;
      for (var i = 0; i < str.length; i++) {
        if (str.charCodeAt(i) > 127) {
          __hdSampledNonAscii[str.charAt(i)] = true;
        }
      }
    }
    try {
      if (typeof document !== 'undefined' && document && typeof document.getElementById === 'function') {
        var __hdPreCachedStyle = document.getElementById('hidesign-cached-webfonts');
        if (__hdPreCachedStyle && __hdPreCachedStyle.getAttribute) {
          var __hdPreHrefs = __hdPreCachedStyle.getAttribute('data-hd-inlined-hrefs') || '';
          if (__hdPreHrefs) {
            var __hdPreList = __hdPreHrefs.split(/\\s+/);
            for (var __hdPi = 0; __hdPi < __hdPreList.length; __hdPi++) {
              var __hdPh = __hdPreList[__hdPi].trim();
              if (__hdPh) {
                __HD_CACHED_HREFS__[__hdPh] = true;
                if (__hdCachedHrefList.indexOf(__hdPh) === -1) __hdCachedHrefList.push(__hdPh);
                __hdHadPreInlinedCache = true;
              }
            }
          }
          if (__hdHadPreInlinedCache && document.querySelectorAll) {
            var __hdInlinedLinks = document.querySelectorAll('link[data-hd-font-inlined="1"]');
            for (var __hdIli = 0; __hdIli < __hdInlinedLinks.length; __hdIli++) {
              __hdInlinedLinks[__hdIli].__hdFontCachedHit = true;
            }
          }
          var __hdPreSample = __hdPreCachedStyle.getAttribute('data-hd-inlined-sample') || '';
          if (__hdPreSample) {
            __hdRecordSampledNonAscii(__hdPreSample);
          }
        }
        var __hdPreAliasStyle = document.getElementById('hidesign-webfont-aliases');
        if (__hdPreAliasStyle && __hdPreAliasStyle.getAttribute) {
          var __hdPreAliases = __hdPreAliasStyle.getAttribute('data-hd-applied-aliases') || '';
          if (__hdPreAliases) {
            var __hdPreAliasList = __hdPreAliases.split('|');
            for (var __hdPai = 0; __hdPai < __hdPreAliasList.length; __hdPai++) {
              var __hdPak = __hdPreAliasList[__hdPai].trim().toLowerCase();
              if (__hdPak) __HD_GFONT_APPLIED_ALIASES__[__hdPak] = true;
            }
          }
        }
      }
    } catch (_) {}
    function __hdRequestParentFontCache(hrefs, optUsedFamilies, optDeltaSample) {
      try {
        if (!hrefs || !hrefs.length) return;
        var isDelta = typeof optDeltaSample === 'string' && optDeltaSample.length > 0;
        var pendingHrefs = [];
        for (var hi = 0; hi < hrefs.length; hi++) {
          var h = hrefs[hi];
          if (!h) continue;
          if (isDelta || !__HD_CACHED_HREFS__[h]) pendingHrefs.push(h);
          if (__hdCachedHrefList.indexOf(h) === -1) __hdCachedHrefList.push(h);
        }
        if (!pendingHrefs.length) return;
        var usedList = Array.isArray(optUsedFamilies) ? optUsedFamilies : [];
        var sampleStr = isDelta ? optDeltaSample : __hdBuildUniqueSampleText(1500);
        __hdRecordSampledNonAscii(sampleStr);
        if (!isDelta) {
          __hdPendingCacheReq = { hrefs: pendingHrefs, usedFamilies: usedList };
        }
        if (typeof window === 'undefined' || !window.parent || window.parent === window || typeof window.parent.postMessage !== 'function') {
          return;
        }
        window.parent.postMessage({
          type: 'HIDESIGN_REQUEST_FONT_CACHE',
          hrefs: pendingHrefs,
          sampleText: sampleStr,
          usedFamilies: usedList,
          isDelta: isDelta,
        }, '*');
      } catch (_) {}
    }
    function __hdApplyParentFontCacheHits(hits, isDelta) {
      try {
        if (!Array.isArray(hits) || !hits.length || !document || !document.head) return;
        var chunks = [];
        var hitHrefs = [];
        for (var i = 0; i < hits.length; i++) {
          var item = hits[i];
          if (!item || typeof item.href !== 'string' || typeof item.cssText !== 'string' || !item.cssText) continue;
          if (!isDelta && __HD_CACHED_HREFS__[item.href]) continue;
          __HD_CACHED_HREFS__[item.href] = true;
          if (__hdCachedHrefList.indexOf(item.href) === -1) __hdCachedHrefList.push(item.href);
          chunks.push(item.cssText);
          hitHrefs.push(item.href);
        }
        var joinedDeltaCss = chunks.join('\\n');
        if (chunks.length > 0) {
          var cacheStyle = document.getElementById ? document.getElementById('hidesign-cached-webfonts') : null;
          if (!cacheStyle) {
            cacheStyle = document.createElement('style');
            cacheStyle.id = 'hidesign-cached-webfonts';
            ${shimSetCacheStyleJs}
            document.head.appendChild(cacheStyle);
          }
          cacheStyle.textContent = (cacheStyle.textContent ? cacheStyle.textContent + '\\n' : '') + joinedDeltaCss;
        }
        if (hitHrefs.length > 0) {
          if (document.querySelectorAll) {
            var links = document.querySelectorAll('link[rel="stylesheet"][href]');
            for (var li = 0; li < links.length; li++) {
              var lnk = links[li];
              var lh = lnk.getAttribute('href') || '';
              if (hitHrefs.indexOf(lh) !== -1) {
                lnk.__hdFontCachedHit = true;
                if (lnk.media !== 'print') lnk.media = 'print';
                if (!isDelta) {
                  __hdSyncFontAliases(lnk);
                  __hdNotifyFontLinkSettled(lnk, false);
                }
              }
            }
          }
          if (isDelta) {
            __hdSyncFontAliases(null, joinedDeltaCss);
            __hdLoadFontFacesForFamilies(__hdCollectActiveWebFontFamilies(), null, 800);
          } else {
            __hdSyncFontAliases();
          }
          var hListeners = __hdCacheHitListeners.slice();
          for (var hli = 0; hli < hListeners.length; hli++) {
            try { hListeners[hli](hitHrefs); } catch (_) {}
          }
        }
      } catch (_) {}
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('message', function (ev) {
        var d = ev && ev.data;
        if (!d || typeof d !== 'object') return;
        if (d.type === 'HIDESIGN_FONT_CACHE_HIT' && Array.isArray(d.hits)) {
          if (!d.isDelta) __hdParentCacheSettled = true;
          __hdApplyParentFontCacheHits(d.hits, !!d.isDelta);
        } else if (d.type === 'HIDESIGN_FONT_CACHE_MISS') {
          if (!d.isDelta) {
            __hdParentCacheSettled = true;
            var mListeners = __hdCacheMissListeners.slice();
            for (var mli = 0; mli < mListeners.length; mli++) {
              try { mListeners[mli](Array.isArray(d.hrefs) ? d.hrefs : []); } catch (_) {}
            }
          }
        } else if (d.type === 'HIDESIGN_FONT_CACHE_HOST_READY' && __hdPendingCacheReq) {
          __hdRequestParentFontCache(__hdPendingCacheReq.hrefs, __hdPendingCacheReq.usedFamilies);
        }
      });
    }
    function __hdLoadFontFacesForFamilies(families, onDone, timeoutMs) {
      var finished = false;
      var timerId = 0;
      var finish = function () {
        if (finished) return;
        finished = true;
        if (timerId && __hdNativeClearTimeout) {
          try { __hdNativeClearTimeout(timerId); } catch (_) {}
        }
        if (typeof onDone === 'function') onDone();
      };
      try {
        if (!document || !document.fonts || typeof document.fonts.load !== 'function') {
          finish();
          return;
        }
        if (document.body) {
          try { void document.body.offsetWidth; } catch (_) {}
        }
        var sample = __hdBuildUniqueSampleText(1500) + 'BESbswy0189' + String.fromCharCode(165, 8250);
        var promises = [];
        var seenFam = Object.create(null);
        var requestedLowFams = [];
        var weights = ['400', '500', '600', '700', '800', '900'];
        if (Array.isArray(families)) {
          for (var fi = 0; fi < families.length && promises.length < 64; fi++) {
            var rawFam = String(families[fi] || '').replace(/["\\\\]/g, '').trim();
            if (!rawFam) continue;
            var low = rawFam.toLowerCase();
            if (seenFam[low]) continue;
            seenFam[low] = true;
            requestedLowFams.push(low);
            for (var wi = 0; wi < weights.length; wi++) {
              try {
                var p = document.fonts.load(weights[wi] + ' 16px "' + rawFam + '"', sample);
                if (p && typeof p.then === 'function') {
                  promises.push(p.then(function () {}, function () {}));
                }
              } catch (_) {}
            }
          }
        }
        if (document.fonts.ready && typeof document.fonts.ready.then === 'function') {
          promises.push(document.fonts.ready.then(function () {}, function () {}));
        }
        var markRequestedDecoded = function () {
          for (var di = 0; di < requestedLowFams.length; di++) {
            __HD_FAM_DECODED__[requestedLowFams[di]] = true;
          }
        };
        if (promises.length === 0) {
          markRequestedDecoded();
          finish();
          return;
        }
        if (__hdNativeSetTimeout) {
          timerId = __hdNativeSetTimeout(finish, timeoutMs || 900);
        }
        Promise.all(promises).then(function () {
          markRequestedDecoded();
          finish();
        }, finish);
      } catch (_) {
        finish();
      }
    }
    function __hdExtractShorthandFamilies(val) {
      var m = /(?:^|\\s)(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:px|rem|em|pt|%|vw|vh|vmin|vmax|ch|ex)(?:\\s*\\/\\s*(?:normal|[\\d.]+(?:px|rem|em|%)?))?\\s+([\\s\\S]+)$/i.exec(val);
      return m ? m[1] : val;
    }
    ensureDynamicGoogleFonts = function (rawCssOrFont, optOnReady) {
      var callReadySync = function () {
        if (typeof optOnReady === 'function') optOnReady();
      };
      try {
        if (!rawCssOrFont || typeof rawCssOrFont !== 'string' || !document || !document.head) {
          callReadySync();
          return false;
        }
        var queries = [];
        var targetFamilies = [];
        var hasNewAlias = false;
        var authorFaces = __hdCollectAuthorDeclaredFontFaces(rawCssOrFont);
        var cleaned = rawCssOrFont
          .replace(/\\/\\*[\\s\\S]*?\\*\\//g, ' ')
          .replace(/@font-face\\s*\\{[^}]*\\}/gi, ' ');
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
          var sawInstalledLat = false;
          var sawInstalledCjk = false;
          var parts = stmt.split(/[(),]/);
          for (var i = 0; i < parts.length && queries.length < 8; i++) {
            var fam = parts[i].trim().replace(/^["']+|["']+$/g, '').replace(/\\s+/g, ' ').toLowerCase();
            if (!fam || fam.indexOf('--') === 0 || authorFaces[fam]) continue;
            if (__HD_INSTALLED_LAT__[fam]) {
              sawInstalledLat = true;
              continue;
            }
            if (__HD_INSTALLED_CJK__[fam]) {
              sawInstalledCjk = true;
              continue;
            }
            var entry = __HD_GFONT_MAP__[fam];
            if (!entry) continue;
            if (__HD_CJK_KEYS__[fam] ? sawInstalledCjk : sawInstalledLat) continue;
            var q = typeof entry === 'string' ? entry : entry[0];
            var canonFam = typeof entry === 'string' ? __hdSafeDecodeFamily(q.split(':')[0]) : entry[1];
            if (canonFam && !authorFaces[canonFam.toLowerCase()]) {
              targetFamilies.push(canonFam);
            }
            if (typeof entry !== 'string' && entry[1] && entry[2]) {
              var ak = entry[2].toLowerCase();
              if (!authorFaces[ak]) {
                targetFamilies.push(entry[2]);
                if (!__HD_GFONT_ALIASES__[ak]) {
                  __HD_GFONT_ALIASES__[ak] = [entry[2], entry[1]];
                  hasNewAlias = true;
                }
              }
            }
            if (__HD_GFONT_LOADED__[q]) continue;
            var alreadyInDom = __hdHasGoogleFontInDom(q);
            __HD_GFONT_LOADED__[q] = true;
            if (!alreadyInDom) queries.push(q);
          }
        }
        var hasRealFontApi = !!(document.fonts && typeof document.fonts.load === 'function');
        if (queries.length > 0) {
          var link = document.createElement('link');
          ${shimSetLinkJs}
          link.rel = 'stylesheet';
          link.crossOrigin = 'anonymous';
          link.media = 'print';
          var dynHref = 'https://fonts.googleapis.com/css2?' + queries.map(function (q) { return 'family=' + q; }).join('&') + '&display=swap';
          if (typeof optOnReady === 'function' && hasRealFontApi) {
            var dynDone = false;
            var dynDecodeStarted = false;
            var dynTimer = 0;
            var finishDyn = function () {
              if (dynDone) return;
              dynDone = true;
              if (dynTimer && __hdNativeClearTimeout) {
                try { __hdNativeClearTimeout(dynTimer); } catch (_) {}
              }
              optOnReady();
            };
            if (__hdNativeSetTimeout) {
              dynTimer = __hdNativeSetTimeout(finishDyn, 1600);
            }
            var startDynDecode = function () {
              if (dynDecodeStarted || dynDone) return;
              dynDecodeStarted = true;
              __hdSyncFontAliases(link);
              __hdLoadFontFacesForFamilies(targetFamilies, finishDyn, 1400);
            };
            var onDynLinkReady = function () {
              if (!link.__hdFontCachedHit && link.media === 'print') link.media = 'all';
              __hdNotifyFontLinkSettled(link, false);
              startDynDecode();
            };
            link.onload = onDynLinkReady;
            link.onerror = function () {
              __hdNotifyFontLinkSettled(link, true);
              finishDyn();
            };
            __hdFontLinkListeners.push(function (target, isErr) {
              if (target === link) {
                if (isErr) finishDyn();
                else startDynDecode();
              }
            });
          } else {
            link.onload = function () {
              if (!link.__hdFontCachedHit && link.media === 'print') link.media = 'all';
              __hdSyncFontAliases(link);
              __hdNotifyFontLinkSettled(link, false);
            };
            link.onerror = function () {
              __hdNotifyFontLinkSettled(link, true);
            };
          }
          link.href = dynHref;
          link.setAttribute('href', dynHref);
          document.head.appendChild(link);
          __hdRequestParentFontCache([dynHref], targetFamilies);
          if (typeof optOnReady === 'function' && !hasRealFontApi) {
            optOnReady();
          }
          return hasRealFontApi;
        }
        if (hasNewAlias) {
          __hdSyncFontAliases();
        }
        if (typeof optOnReady === 'function' && hasRealFontApi && targetFamilies.length > 0) {
          var inFlightLinks = [];
          if (document.head && document.head.querySelectorAll) {
            var existingFontLinks = document.head.querySelectorAll('link[rel="stylesheet"][href*="fonts."]');
            for (var efi = 0; efi < existingFontLinks.length; efi++) {
              var efl = existingFontLinks[efi];
              var eflReady = false;
              try { eflReady = !!efl.sheet; } catch (_) { eflReady = !!efl.__hdFontLinkLoaded; }
              if (!eflReady && !efl.__hdFontLinkLoaded && !efl.__hdFontCachedHit && !efl.__hdFontLinkErrored) {
                inFlightLinks.push(efl);
              }
            }
          }
          if (inFlightLinks.length > 0) {
            var waitLeft = inFlightLinks.length;
            var waitDone = false;
            var waitTimer = __hdNativeSetTimeout ? __hdNativeSetTimeout(function () {
              if (waitDone) return;
              waitDone = true;
              __hdSyncFontAliases();
              __hdLoadFontFacesForFamilies(targetFamilies, optOnReady, 900);
            }, 1400) : 0;
            __hdFontLinkListeners.push(function (target) {
              if (waitDone || inFlightLinks.indexOf(target) === -1) return;
              waitLeft--;
              if (waitLeft <= 0) {
                waitDone = true;
                if (waitTimer && __hdNativeClearTimeout) {
                  try { __hdNativeClearTimeout(waitTimer); } catch (_) {}
                }
                __hdSyncFontAliases();
                __hdLoadFontFacesForFamilies(targetFamilies, optOnReady, 900);
              }
            });
            return true;
          }
          var hasUndecodedTarget = false;
          for (var tfi = 0; tfi < targetFamilies.length; tfi++) {
            var tfl = String(targetFamilies[tfi] || '').trim().toLowerCase();
            if (tfl && !__HD_FAM_DECODED__[tfl]) {
              hasUndecodedTarget = true;
              break;
            }
          }
          if (hasNewAlias || hasUndecodedTarget) {
            __hdLoadFontFacesForFamilies(targetFamilies, optOnReady, 900);
            return true;
          }
        }
        callReadySync();
        return false;
      } catch (_) {
        callReadySync();
        return false;
      }
    };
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

    var __hdGateRevealed = false;
    var __hdGateActive = false;
    var __hdGateTimer = 0;
    var __hdGateStartMs = Date.now ? Date.now() : 0;
    var __hdTempRootBg = false;
    var __hdReadyCallbacks = [];
    var __hdNotifiedParent = false;

    function __hdEmitInitialReady() {
      if (__hdNotifiedParent) return;
      __hdNotifiedParent = true;
      ${postReadyJs}
      var cbs = __hdReadyCallbacks.slice();
      __hdReadyCallbacks.length = 0;
      for (var ci = 0; ci < cbs.length; ci++) {
        try { cbs[ci](); } catch (_) {}
      }
    }

    __hdRevealFontsNow = function () {
      if (__hdGateRevealed) return;
      __hdGateRevealed = true;
      if (__hdGateTimer && __hdNativeClearTimeout) {
        try { __hdNativeClearTimeout(__hdGateTimer); } catch (_) {}
        __hdGateTimer = 0;
      }
      try {
        var root = document && document.documentElement;
        if (root && __hdGateActive) {
          if (__hdTempRootBg && root.style && typeof root.style.removeProperty === 'function') {
            root.style.removeProperty('background-color');
          }
          if (typeof root.removeAttribute === 'function') {
            root.removeAttribute('data-hd-fonts-loading');
          }
        }
      } catch (_) {}
      __hdEmitInitialReady();
    };
    try { if (typeof window !== 'undefined') window.__hdRevealFontsNow = __hdRevealFontsNow; } catch (_) {}

    function __hdWhenInitialFontsReady(cb) {
      if (typeof cb !== 'function') return;
      if (__hdGateRevealed) cb();
      else __hdReadyCallbacks.push(cb);
    }

    function __hdCollectActiveWebFontFamilies() {
      var out = [];
      var addFam = function (f) {
        var clean = String(f || '').replace(/^["']+|["']+$/g, '').trim();
        if (clean && out.indexOf(clean) === -1) out.push(clean);
      };
      var aliasKeys = Object.keys(__HD_GFONT_ALIASES__);
      for (var ai = 0; ai < aliasKeys.length; ai++) {
        var pair = __HD_GFONT_ALIASES__[aliasKeys[ai]];
        if (pair) { addFam(pair[0]); addFam(pair[1]); }
      }
      if (document && document.querySelectorAll) {
        var links = document.querySelectorAll('link[rel="stylesheet"][href]');
        for (var li = 0; li < links.length; li++) {
          var href = links[li].getAttribute('href') || '';
          if (!/fonts\\.(?:googleapis\\.com|bunny\\.net|font\\.im)/i.test(href)) continue;
          var re = /[?&]family=([^&#"'\\s)]+)/gi;
          var m;
          while ((m = re.exec(href)) !== null) {
            var segs = String(m[1]).split('|');
            for (var si = 0; si < segs.length; si++) {
              addFam(__hdSafeDecodeFamily(segs[si].split(':')[0]));
            }
          }
        }
        var styles = document.querySelectorAll('style');
        for (var sti = 0; sti < styles.length; sti++) {
          var css = styles[sti].textContent || '';
          if (css.indexOf('@font-face') !== -1) {
            var fRe = /@font-face\\s*\\{([^}]*)\\}/gi;
            var fm;
            while ((fm = fRe.exec(css)) !== null) {
              var nm = fm[1].match(/\\bfont-family\\s*:\\s*([^;]+)/i);
              if (nm && nm[1]) addFam(nm[1]);
            }
          }
          if (css.indexOf('@import') !== -1 && /fonts\\.(?:googleapis\\.com|bunny\\.net|font\\.im)/i.test(css)) {
            var impRe = /[?&]family=([^&#"'\\s)]+)/gi;
            var im;
            while ((im = impRe.exec(css)) !== null) {
              var isegs = String(im[1]).split('|');
              for (var isi = 0; isi < isegs.length; isi++) {
                addFam(__hdSafeDecodeFamily(isegs[isi].split(':')[0]));
              }
            }
          }
        }
      }
      return out;
    }

    function __hdFilterDomUsedWebFontFamilies(declared) {
      try {
        if (
          !Array.isArray(declared) ||
          declared.length === 0 ||
          !document ||
          !document.body ||
          typeof document.body.querySelectorAll !== 'function' ||
          typeof window === 'undefined' ||
          typeof window.getComputedStyle !== 'function'
        ) {
          return declared;
        }
        var declMap = Object.create(null);
        for (var di = 0; di < declared.length; di++) {
          var df = String(declared[di] || '').trim();
          if (df) declMap[df.toLowerCase()] = df;
        }
        var nodes = [document.body].concat(
          Array.prototype.slice.call(document.body.querySelectorAll('*'), 0, 220)
        );
        var used = [];
        var addUsed = function (name) {
          if (name && used.indexOf(name) === -1) used.push(name);
        };
        for (var ni = 0; ni < nodes.length; ni++) {
          var el = nodes[ni];
          if (!el) continue;
          var cs = window.getComputedStyle(el);
          var ff = cs && cs.fontFamily ? String(cs.fontFamily) : '';
          if (!ff) continue;
          var stack = ff.split(',');
          for (var si = 0; si < stack.length; si++) {
            var candidate = stack[si].replace(/^[\\s"']+|[\\s"']+$/g, '').replace(/\\s+/g, ' ').toLowerCase();
            if (!candidate) continue;
            if (declMap[candidate]) {
              addUsed(declMap[candidate]);
              var aliasPair = __HD_GFONT_ALIASES__[candidate];
              if (aliasPair && aliasPair[1]) addUsed(aliasPair[1]);
              break;
            }
          }
        }
        return used.length > 0 ? used : declared;
      } catch (_) {
        return declared;
      }
    }

    function __hdHasDeclaredFontFaceInStyles() {
      if (!document || !document.querySelectorAll) return false;
      var styles = document.querySelectorAll('style');
      for (var i = 0; i < styles.length; i++) {
        if (styles[i].id === 'hidesign-webfont-aliases') continue;
        var txt = styles[i].textContent || '';
        if (txt.indexOf('@font-face') !== -1) return true;
      }
      return false;
    }

    var __hdShouldGateInitial = ${shouldAwaitInitial ? 'true' : 'false'};
    var __hdIsOffline = false;
    try {
      __hdIsOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    } catch (_) {}

    function __hdResetGateTimer(ms) {
      if (__hdGateRevealed || !__hdNativeSetTimeout) return;
      if (__hdGateTimer && __hdNativeClearTimeout) {
        try { __hdNativeClearTimeout(__hdGateTimer); } catch (_) {}
      }
      __hdGateTimer = __hdNativeSetTimeout(__hdRevealFontsNow, ms);
    }

    if (
      __hdShouldGateInitial &&
      !__hdIsOffline &&
      typeof document !== 'undefined' &&
      document &&
      document.documentElement &&
      typeof document.documentElement.setAttribute === 'function'
    ) {
      __hdGateActive = true;
      document.documentElement.setAttribute('data-hd-fonts-loading', '1');
      __hdResetGateTimer(3400);
    }

    var __hdDomFontSettledStarted = false;
    function __hdRunDomFontSettlement() {
      if (__hdDomFontSettledStarted) return;
      __hdDomFontSettledStarted = true;
      __hdSyncFontAliases();
      __hdScanExistingRuntimeFontStyles();
      if (__hdGateActive) {
        try {
          if (
            !__hdGateRevealed &&
            document.body &&
            document.documentElement &&
            document.documentElement.style &&
            !document.documentElement.style.backgroundColor &&
            typeof window !== 'undefined' &&
            typeof window.getComputedStyle === 'function'
          ) {
            var bCs = window.getComputedStyle(document.body);
            var bBg = bCs ? bCs.backgroundColor : '';
            if (bBg && bBg !== 'transparent' && bBg !== 'rgba(0, 0, 0, 0)') {
              __hdTempRootBg = true;
              document.documentElement.style.backgroundColor = bBg;
            }
          }
        } catch (_) {}
      }

      var fontHostRe = /fonts\\.(?:googleapis\\.com|bunny\\.net|font\\.im)|use\\.typekit\\.net/i;
      var cacheCssUrlRe = /^https:\\/\\/(?:fonts\\.googleapis\\.com|fonts\\.bunny\\.net)\\/css2?\\?/i;
      var allLinks = (document && document.querySelectorAll)
        ? Array.prototype.slice.call(document.querySelectorAll('link[rel="stylesheet"][href]'))
        : [];
      var fontLinks = [];
      var cacheableHrefs = [];
      for (var i = 0; i < allLinks.length; i++) {
        var h = allLinks[i].getAttribute('href') || '';
        if (fontHostRe.test(h)) {
          fontLinks.push(allLinks[i]);
          if (cacheCssUrlRe.test(h) && cacheableHrefs.indexOf(h) === -1) {
            cacheableHrefs.push(h);
          }
        }
      }
      var importCacheHrefs = [];
      if (document && document.querySelectorAll) {
        var allStyles = document.querySelectorAll('style');
        var impExtractRe = /@import\\s+(?:url\\(\\s*(?:"([^"]+)"|'([^']+)'|([^)\\s'"]+))\\s*\\)|"([^"]+)"|'([^']+)')/gi;
        for (var sti = 0; sti < allStyles.length; sti++) {
          var stTxt = allStyles[sti].textContent || '';
          if (stTxt.indexOf('@import') === -1) continue;
          impExtractRe.lastIndex = 0;
          var imMatch;
          while ((imMatch = impExtractRe.exec(stTxt)) !== null) {
            var impUrl = (imMatch[1] || imMatch[2] || imMatch[3] || imMatch[4] || imMatch[5] || '').trim();
            if (cacheCssUrlRe.test(impUrl)) {
              if (cacheableHrefs.indexOf(impUrl) === -1) cacheableHrefs.push(impUrl);
              if (importCacheHrefs.indexOf(impUrl) === -1) importCacheHrefs.push(impUrl);
            }
          }
        }
      }

      var hasParentHost = false;
      try {
        hasParentHost = Boolean(
          typeof window !== 'undefined' &&
            window.parent &&
            window.parent !== window &&
            typeof window.parent.postMessage === 'function'
        );
      } catch (_) {}

      var pending = 0;
      var loadedCount = 0;
      var erroredCount = 0;
      var allLinksPreInlined = fontLinks.length > 0 || importCacheHrefs.length > 0;
      var finishedSheets = false;

      var proceedDecodeAndReveal = function () {
        if (!__hdGateActive || __hdGateRevealed) {
          __hdRevealFontsNow();
          return;
        }
        __hdSyncFontAliases();
        __hdResetGateTimer(2800);
        var activeFams = __hdFilterDomUsedWebFontFamilies(__hdCollectActiveWebFontFamilies());
        __hdLoadFontFacesForFamilies(activeFams, function () {
          var isHiddenFrame = false;
          try {
            isHiddenFrame =
              Boolean(document && document.hidden) ||
              (typeof window !== 'undefined' && (window.innerWidth === 0 || window.innerHeight === 0));
          } catch (_) {}
          if (!isHiddenFrame && __hdNativeRAF) {
            if (__hdNativeSetTimeout) __hdNativeSetTimeout(__hdRevealFontsNow, 24);
            __hdNativeRAF(__hdRevealFontsNow);
          } else {
            __hdRevealFontsNow();
          }
        }, 2600);
      };

      var afterSheets = function () {
        if (finishedSheets || __hdGateRevealed) return;
        finishedSheets = true;
        if (!__hdGateActive) {
          __hdSyncFontAliases();
          __hdRevealFontsNow();
          return;
        }
        if (fontLinks.length > 0 && loadedCount === 0 && erroredCount === fontLinks.length && !__hdHasDeclaredFontFaceInStyles()) {
          __hdRevealFontsNow();
          return;
        }
        for (var k = 0; k < fontLinks.length; k++) {
          if (
            !fontLinks[k].__hdFontCachedHit &&
            fontLinks[k].media === 'print' &&
            (fontLinks[k].sheet || fontLinks[k].__hdFontLinkLoaded)
          ) {
            fontLinks[k].media = 'all';
          }
        }
        __hdSyncFontAliases();
        var hasUnappliedAlias = false;
        if (hasParentHost && cacheableHrefs.length > 0 && !__hdParentCacheSettled) {
          var aKeys = Object.keys(__HD_GFONT_ALIASES__);
          if (aKeys.length > 0) {
            var aFaces = __hdCollectAuthorDeclaredFontFaces();
            for (var aki = 0; aki < aKeys.length; aki++) {
              var ak = aKeys[aki];
              if (!aFaces[ak] && !__HD_GFONT_APPLIED_ALIASES__[ak]) {
                hasUnappliedAlias = true;
                break;
              }
            }
          }
        }
        if (hasUnappliedAlias) {
          var aliasWaitDone = false;
          var aliasWaitTimer = __hdNativeSetTimeout ? __hdNativeSetTimeout(function () {
            if (aliasWaitDone) return;
            aliasWaitDone = true;
            proceedDecodeAndReveal();
          }, 900) : 0;
          var onParentCacheSettled = function () {
            if (aliasWaitDone) return;
            aliasWaitDone = true;
            if (aliasWaitTimer && __hdNativeClearTimeout) {
              try { __hdNativeClearTimeout(aliasWaitTimer); } catch (_) {}
            }
            proceedDecodeAndReveal();
          };
          __hdCacheHitListeners.push(onParentCacheSettled);
          __hdCacheMissListeners.push(onParentCacheSettled);
          return;
        }
        proceedDecodeAndReveal();
      };

      for (var j = 0; j < fontLinks.length; j++) {
        (function (lnk) {
          var linkHrefVal = lnk.getAttribute('href') || '';
          if (
            (lnk.getAttribute && lnk.getAttribute('data-hd-font-inlined') === '1') ||
            (linkHrefVal && __HD_CACHED_HREFS__[linkHrefVal])
          ) {
            lnk.__hdFontCachedHit = true;
            if (lnk.media !== 'print') lnk.media = 'print';
            __hdSyncFontAliases(lnk);
            loadedCount++;
            return;
          }
          allLinksPreInlined = false;
          if (!lnk.__hdOnloadGuarded) {
            lnk.__hdOnloadGuarded = true;
            var prevOnload = lnk.onload;
            lnk.onload = function (ev) {
              if (this.__hdFontCachedHit) {
                if (this.media !== 'print') this.media = 'print';
                __hdSyncFontAliases(this);
                __hdNotifyFontLinkSettled(this, false);
                return;
              }
              if (typeof prevOnload === 'function') {
                try { prevOnload.call(this, ev); } catch (_) {}
              } else if (this.media === 'print') {
                this.media = 'all';
              }
              __hdSyncFontAliases(this);
              __hdNotifyFontLinkSettled(this, false);
            };
            if (!lnk.onerror) {
              lnk.onerror = function () {
                __hdNotifyFontLinkSettled(this, true);
              };
            }
          }
          var sheetReady = false;
          try { sheetReady = !!lnk.sheet; } catch (_) { sheetReady = !!lnk.__hdFontLinkLoaded; }
          if (sheetReady || lnk.__hdFontLinkLoaded || lnk.__hdFontCachedHit) {
            if (!lnk.__hdFontCachedHit && lnk.media === 'print') lnk.media = 'all';
            __hdSyncFontAliases(lnk);
            loadedCount++;
            return;
          }
          if (lnk.__hdFontLinkErrored) {
            erroredCount++;
            return;
          }
          // Elevate non-blocking media="print" author stylesheet fetch priority via <link rel="preload" as="style">
          try {
            if (linkHrefVal && document.head && document.head.querySelectorAll) {
              var existingPreloads = document.head.querySelectorAll('link[rel="preload"][as="style"]');
              var hasPreload = false;
              for (var pi = 0; pi < existingPreloads.length; pi++) {
                if ((existingPreloads[pi].getAttribute('href') || '') === linkHrefVal) {
                  hasPreload = true;
                  break;
                }
              }
              if (!hasPreload) {
                var pl = document.createElement('link');
                ${shimSetPreloadJs}
                pl.rel = 'preload';
                pl.as = 'style';
                if (lnk.crossOrigin) pl.crossOrigin = lnk.crossOrigin;
                pl.href = linkHrefVal;
                document.head.appendChild(pl);
              }
            }
          } catch (_) {}
          if (!__hdGateActive) {
            return;
          }
          pending++;
          var linkDone = false;
          var settleLink = function (isErr) {
            if (linkDone) return;
            linkDone = true;
            if (isErr) {
              erroredCount++;
            } else {
              loadedCount++;
              if (lnk.__hdFontCachedHit) {
                if (lnk.media !== 'print') lnk.media = 'print';
              } else if (lnk.media === 'print') {
                lnk.media = 'all';
              }
              __hdSyncFontAliases(lnk);
            }
            pending--;
            if (pending <= 0) afterSheets();
          };
          if (typeof lnk.addEventListener === 'function') {
            lnk.addEventListener('load', function () { settleLink(false); }, { once: true });
            lnk.addEventListener('error', function () { settleLink(true); }, { once: true });
          }
          __hdFontLinkListeners.push(function (target, isErr) {
            if (target === lnk) settleLink(isErr);
          });
        })(fontLinks[j]);
      }

      if (importCacheHrefs.length > 0) {
        var remainingImports = [];
        for (var ici = 0; ici < importCacheHrefs.length; ici++) {
          if (!__HD_CACHED_HREFS__[importCacheHrefs[ici]]) {
            remainingImports.push(importCacheHrefs[ici]);
          }
        }
        if (remainingImports.length > 0) {
          allLinksPreInlined = false;
          if (__hdGateActive && hasParentHost) {
            pending++;
            var impDone = false;
            var impTimer = 0;
            var finishImpWait = function () {
              if (impDone) return;
              impDone = true;
              if (impTimer && __hdNativeClearTimeout) {
                try { __hdNativeClearTimeout(impTimer); } catch (_) {}
              }
              pending--;
              if (pending <= 0) afterSheets();
            };
            if (__hdNativeSetTimeout) {
              impTimer = __hdNativeSetTimeout(finishImpWait, 1800);
            }
            __hdCacheHitListeners.push(function () {
              var allHit = true;
              for (var rii = 0; rii < remainingImports.length; rii++) {
                if (!__HD_CACHED_HREFS__[remainingImports[rii]]) {
                  allHit = false;
                  break;
                }
              }
              if (allHit) finishImpWait();
            });
            __hdCacheMissListeners.push(finishImpWait);
          } else if (
            __hdGateActive &&
            !hasParentHost &&
            document.readyState !== 'complete' &&
            typeof window !== 'undefined' &&
            typeof window.addEventListener === 'function'
          ) {
            pending++;
            var winLoadImpDone = false;
            var winLoadImpTimer = 0;
            var finishWinLoadImp = function () {
              if (winLoadImpDone) return;
              winLoadImpDone = true;
              if (winLoadImpTimer && __hdNativeClearTimeout) {
                try { __hdNativeClearTimeout(winLoadImpTimer); } catch (_) {}
              }
              pending--;
              if (pending <= 0) afterSheets();
            };
            if (__hdNativeSetTimeout) {
              winLoadImpTimer = __hdNativeSetTimeout(finishWinLoadImp, 1800);
            }
            window.addEventListener('load', finishWinLoadImp, { once: true });
          }
        }
      }

      if (cacheableHrefs.length > 0) {
        __hdRequestParentFontCache(
          cacheableHrefs,
          __hdFilterDomUsedWebFontFamilies(__hdCollectActiveWebFontFamilies())
        );
      }

      if (__hdHadPreInlinedCache && hasParentHost && __hdCachedHrefList.length > 0) {
        var __hdPostRenderSample = __hdBuildUniqueSampleText(1500);
        var __hdMissedChars = '';
        for (var __hdMci = 0; __hdMci < __hdPostRenderSample.length && __hdMissedChars.length < 400; __hdMci++) {
          if (__hdPostRenderSample.charCodeAt(__hdMci) > 127) {
            var __hdMch = __hdPostRenderSample.charAt(__hdMci);
            if (!__hdSampledNonAscii[__hdMch]) {
              __hdSampledNonAscii[__hdMch] = true;
              __hdMissedChars += __hdMch;
            }
          }
        }
        if (__hdMissedChars) {
          __hdRequestParentFontCache(
            __hdCachedHrefList.slice(0, 6),
            __hdFilterDomUsedWebFontFamilies(__hdCollectActiveWebFontFamilies()),
            __hdMissedChars
          );
        }
      }

      if (!__hdGateActive) {
        __hdRevealFontsNow();
        return;
      }

      if (pending === 0) {
        afterSheets();
      }
    }

    __hdSyncFontAliases();
    if (typeof document !== 'undefined' && document) {
      if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
        document.addEventListener('DOMContentLoaded', __hdRunDomFontSettlement, { once: true });
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('load', __hdRunDomFontSettlement, { once: true });
        }
      } else {
        __hdRunDomFontSettlement();
      }
    }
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
            else if (__hdNativeSetTimeout) __hdNativeSetTimeout(__hdFlushFontMut, 0);
          }
        };
        var __hdDeltaCharBuf = '';
        var __hdDeltaScheduled = false;
        var __hdFlushTextDelta = function () {
          __hdDeltaScheduled = false;
          if (!__hdDeltaCharBuf) return;
          var deltaSample = __hdDeltaCharBuf;
          __hdDeltaCharBuf = '';
          if (!__hdCachedHrefList.length) return;
          var hasParent = false;
          try {
            hasParent = Boolean(
              typeof window !== 'undefined' &&
                window.parent &&
                window.parent !== window &&
                typeof window.parent.postMessage === 'function'
            );
          } catch (_) {}
          if (hasParent) {
            __hdRequestParentFontCache(
              __hdCachedHrefList.slice(0, 6),
              __hdFilterDomUsedWebFontFamilies(__hdCollectActiveWebFontFamilies()),
              deltaSample
            );
          } else if (document && document.querySelectorAll) {
            var cLinks = document.querySelectorAll('link[rel="stylesheet"][href]');
            for (var cli = 0; cli < cLinks.length; cli++) {
              if (cLinks[cli].__hdFontCachedHit && cLinks[cli].media === 'print') {
                cLinks[cli].media = 'all';
              }
            }
          }
        };
        var __hdQueueTextDeltaCheck = function (rawTxt) {
          if (!rawTxt || typeof rawTxt !== 'string' || !__hdCachedHrefList.length) return;
          var lim = rawTxt.length > 1600 ? 1600 : rawTxt.length;
          var addedAny = false;
          for (var ti = 0; ti < lim && __hdDeltaCharBuf.length < 600; ti++) {
            if (rawTxt.charCodeAt(ti) > 127) {
              var ch = rawTxt.charAt(ti);
              if (!__hdSampledNonAscii[ch]) {
                __hdSampledNonAscii[ch] = true;
                __hdDeltaCharBuf += ch;
                addedAny = true;
              }
            }
          }
          if (addedAny && !__hdDeltaScheduled) {
            __hdDeltaScheduled = true;
            if (__hdNativeSetTimeout) __hdNativeSetTimeout(__hdFlushTextDelta, 16);
            else if (typeof queueMicrotask === 'function') queueMicrotask(__hdFlushTextDelta);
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
                  var nTag = nd.tagName ? String(nd.tagName).toUpperCase() : '';
                  if (nTag === 'STYLE' && nd.textContent) {
                    __hdQueueFontSample(nd.textContent);
                  } else if (nTag !== 'SCRIPT' && nTag !== 'NOSCRIPT') {
                    if (nd.getAttribute) {
                      var isv = nd.getAttribute('style');
                      if (isv && (/font/i.test(isv) || isv.indexOf('--') !== -1)) __hdQueueFontSample(isv);
                    }
                    if (nd.textContent) __hdQueueTextDeltaCheck(nd.textContent);
                  }
                } else if (nd.nodeType === 3) {
                  var pNode = nd.parentNode;
                  var pTagName = pNode && pNode.tagName ? String(pNode.tagName).toUpperCase() : '';
                  if (pTagName === 'STYLE') {
                    var pStyle = pNode;
                    if (${shimCheckParentJs}) {
                      __hdQueueFontSample(nd.nodeValue || '');
                    }
                  } else if (pTagName !== 'SCRIPT' && pTagName !== 'NOSCRIPT') {
                    __hdQueueTextDeltaCheck(nd.nodeValue || '');
                  }
                }
              }
            } else if (rec.type === 'characterData' && rec.target) {
              var ps = rec.target.parentNode;
              var psTag = ps && ps.tagName ? String(ps.tagName).toUpperCase() : '';
              if (psTag === 'STYLE') {
                if (${shimCheckCharParentJs}) {
                  __hdQueueFontSample(rec.target.nodeValue || '');
                }
              } else if (psTag !== 'SCRIPT' && psTag !== 'NOSCRIPT') {
                __hdQueueTextDeltaCheck(rec.target.nodeValue || '');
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
    }
    try {
      if (typeof window !== 'undefined') {
        window.__HD_WEBFONT_RUNTIME__ = {
          syncAliases: __hdSyncFontAliases,
          ensureDynamicGoogleFonts: ensureDynamicGoogleFonts,
          revealNow: __hdRevealFontsNow,
          whenInitialFontsReady: __hdWhenInitialFontsReady,
        };
      }
    } catch (_) {}
  }`;
}
