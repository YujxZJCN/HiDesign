import vm from 'node:vm';

const AsyncFunctionConstructor = Object.getPrototypeOf(async function () {}).constructor as new (
  body: string
) => () => Promise<unknown>;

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

const HTML_RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);

function decodeHtmlAttrEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]{1,6});?/gi, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&#([0-9]{1,7});?/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&amp;/gi, '&');
}

// ============================================================================
// 1. ES Module (<script type="module">) Syntax Validator
// ============================================================================

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

function canTokenPrecedeRegex(prevToken: string): boolean {
  if (!prevToken) return true;
  if (REGEX_PRECEDING_KEYWORDS.has(prevToken)) return true;
  if (
    prevToken === '(' ||
    prevToken === '[' ||
    prevToken === '{' ||
    prevToken === '}' ||
    prevToken === ';' ||
    prevToken === ',' ||
    prevToken === ':' ||
    prevToken === '?' ||
    prevToken === '!' ||
    prevToken === '~' ||
    prevToken === '=' ||
    prevToken === '==' ||
    prevToken === '!=' ||
    prevToken === '=>' ||
    prevToken === '+' ||
    prevToken === '-' ||
    prevToken === '*' ||
    prevToken === '%' ||
    prevToken === '&' ||
    prevToken === '|' ||
    prevToken === '^' ||
    prevToken === '<' ||
    prevToken === '>'
  ) {
    return true;
  }
  return false;
}

function skipJsWsAndComments(
  code: string,
  from: number
): { idx: number; sawNewline: boolean; unclosedComment?: boolean } {
  let i = from;
  const n = code.length;
  let sawNewline = false;
  while (i < n) {
    const ch = code[i];
    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f') {
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      sawNewline = true;
      i += 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < n && code[i] !== '\n' && code[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const start = i;
      i += 2;
      let closed = false;
      while (i < n) {
        if (code[i] === '\n' || code[i] === '\r') sawNewline = true;
        if (code[i] === '*' && code[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { idx: start, sawNewline, unclosedComment: true };
      }
      continue;
    }
    break;
  }
  return { idx: i, sawNewline };
}

function readJsStringLiteral(
  code: string,
  from: number
): { ok: true; end: number; raw: string } | { ok: false; error: string } {
  const quote = code[from];
  if (quote !== '"' && quote !== "'") {
    return { ok: false, error: 'Expected string literal module specifier' };
  }
  let i = from + 1;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      return { ok: false, error: 'Unterminated string literal in module declaration' };
    }
    if (ch === quote) {
      return { ok: true, end: i + 1, raw: code.slice(from, i + 1) };
    }
    i += 1;
  }
  return { ok: false, error: 'Unterminated string literal in module declaration' };
}

const JS_ID_START_RE = /[\p{ID_Start}_$]/u;
const JS_ID_CONTINUE_RE = /[\p{ID_Continue}$]/u;

function isJsIdentifierStartAt(code: string, pos: number): boolean {
  if (pos >= code.length) return false;
  const cp = code.codePointAt(pos);
  if (cp === undefined) return false;
  return JS_ID_START_RE.test(String.fromCodePoint(cp));
}

function readJsIdentifier(code: string, from: number): { ident: string; end: number } | null {
  if (!isJsIdentifierStartAt(code, from)) return null;
  const firstCp = code.codePointAt(from)!;
  let i = from + (firstCp > 0xffff ? 2 : 1);
  while (i < code.length) {
    const cp = code.codePointAt(i);
    if (cp === undefined) break;
    const chStr = String.fromCodePoint(cp);
    if (!JS_ID_CONTINUE_RE.test(chStr)) break;
    i += cp > 0xffff ? 2 : 1;
  }
  return { ident: code.slice(from, i), end: i };
}

function consumeOptionalImportAttributes(
  code: string,
  from: number
): { ok: true; end: number } | { ok: false; error: string } {
  const ws = skipJsWsAndComments(code, from);
  if (ws.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
  if (ws.sawNewline) {
    // `assert` has [no LineTerminator here]; `with` allows whitespace, check if next token is with/assert
  }
  const kw = readJsIdentifier(code, ws.idx);
  if (!kw || (kw.ident !== 'with' && kw.ident !== 'assert')) {
    return { ok: true, end: from };
  }
  if (kw.ident === 'assert' && ws.sawNewline) {
    return { ok: true, end: from };
  }
  const afterKw = skipJsWsAndComments(code, kw.end);
  if (afterKw.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
  if (code[afterKw.idx] !== '{') {
    return { ok: false, error: `Expected '{' after '${kw.ident}' in import/export attributes` };
  }
  // Find matching `}` respecting strings & comments
  let i = afterKw.idx + 1;
  let depth = 1;
  while (i < code.length && depth > 0) {
    const step = skipJsWsAndComments(code, i);
    if (step.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
    i = step.idx;
    if (i >= code.length) break;
    const ch = code[i];
    if (ch === '"' || ch === "'") {
      const str = readJsStringLiteral(code, i);
      if (!str.ok) return str;
      i = str.end;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    i += 1;
  }
  if (depth !== 0) {
    return { ok: false, error: 'Unterminated import/export attributes block' };
  }
  const attrObjSrc = code.slice(afterKw.idx, i);
  try {
    // Validate object literal syntax without executing
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function(`"use strict"; return (${attrObjSrc});`);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid import attributes syntax',
    };
  }
  return { ok: true, end: i };
}

function preserveNewlinesPadding(originalSlice: string, replacement: string): string {
  const nlCount = (originalSlice.match(/\n/g) || []).length;
  if (nlCount === 0) return replacement;
  return `${replacement}${'\n'.repeat(nlCount)}`;
}

function parseTopLevelImportDeclaration(
  code: string,
  importStart: number,
  afterImportIdx: number
): { ok: true; end: number; replacement: string } | { ok: false; error: string } {
  const ws0 = skipJsWsAndComments(code, afterImportIdx);
  if (ws0.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
  let cursor = ws0.idx;

  // Case 1: side-effect import `import 'specifier'`
  if (code[cursor] === '"' || code[cursor] === "'") {
    const spec = readJsStringLiteral(code, cursor);
    if (!spec.ok) return spec;
    const attrs = consumeOptionalImportAttributes(code, spec.end);
    if (!attrs.ok) return attrs;
    let end = attrs.end;
    const semiWs = skipJsWsAndComments(code, end);
    if (!semiWs.unclosedComment && code[semiWs.idx] === ';') {
      end = semiWs.idx + 1;
    }
    return {
      ok: true,
      end,
      replacement: preserveNewlinesPadding(code.slice(importStart, end), `void ${spec.raw};`),
    };
  }

  const localBindings: string[] = [];

  const parseNamedImports = (startBraceIdx: number): { ok: true; end: number } | { ok: false; error: string } => {
    let p = startBraceIdx + 1;
    while (p < code.length) {
      const ws = skipJsWsAndComments(code, p);
      if (ws.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
      p = ws.idx;
      if (code[p] === '}') {
        return { ok: true, end: p + 1 };
      }
      let importedIsString = false;
      let firstIdent = '';
      if (code[p] === '"' || code[p] === "'") {
        const s = readJsStringLiteral(code, p);
        if (!s.ok) return s;
        importedIsString = true;
        p = s.end;
      } else {
        const id = readJsIdentifier(code, p);
        if (!id) {
          return { ok: false, error: 'Unexpected token in named import list' };
        }
        firstIdent = id.ident;
        p = id.end;
      }
      const wsAfterFirst = skipJsWsAndComments(code, p);
      if (wsAfterFirst.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
      p = wsAfterFirst.idx;
      const maybeAs = readJsIdentifier(code, p);
      if (maybeAs && maybeAs.ident === 'as') {
        const wsAfterAs = skipJsWsAndComments(code, maybeAs.end);
        if (wsAfterAs.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
        const localId = readJsIdentifier(code, wsAfterAs.idx);
        if (!localId) {
          return { ok: false, error: "Expected local identifier after 'as' in import specifier" };
        }
        localBindings.push(localId.ident);
        p = localId.end;
      } else {
        if (importedIsString) {
          return { ok: false, error: "String module export name in import requires 'as <identifier>'" };
        }
        localBindings.push(firstIdent);
      }
      const wsNext = skipJsWsAndComments(code, p);
      if (wsNext.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
      p = wsNext.idx;
      if (code[p] === ',') {
        p += 1;
        continue;
      }
      if (code[p] === '}') {
        return { ok: true, end: p + 1 };
      }
      return { ok: false, error: "Expected ',' or '}' in import specifier list" };
    }
    return { ok: false, error: "Unterminated '{' in import declaration" };
  };

  const parseNamespaceImport = (starIdx: number): { ok: true; end: number } | { ok: false; error: string } => {
    const wsAs = skipJsWsAndComments(code, starIdx + 1);
    if (wsAs.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
    const asKw = readJsIdentifier(code, wsAs.idx);
    if (!asKw || asKw.ident !== 'as') {
      return { ok: false, error: "Expected 'as' after '*' in namespace import" };
    }
    const wsName = skipJsWsAndComments(code, asKw.end);
    if (wsName.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
    const nsId = readJsIdentifier(code, wsName.idx);
    if (!nsId) {
      return { ok: false, error: "Expected identifier after '* as' in namespace import" };
    }
    localBindings.push(nsId.ident);
    return { ok: true, end: nsId.end };
  };

  if (code[cursor] === '*') {
    const ns = parseNamespaceImport(cursor);
    if (!ns.ok) return ns;
    cursor = ns.end;
  } else if (code[cursor] === '{') {
    const named = parseNamedImports(cursor);
    if (!named.ok) return named;
    cursor = named.end;
  } else {
    const defId = readJsIdentifier(code, cursor);
    if (!defId) {
      return { ok: false, error: 'Unexpected token in import declaration' };
    }
    localBindings.push(defId.ident);
    cursor = defId.end;
    const wsComma = skipJsWsAndComments(code, cursor);
    if (wsComma.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
    if (code[wsComma.idx] === ',') {
      const wsSecondary = skipJsWsAndComments(code, wsComma.idx + 1);
      if (wsSecondary.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
      if (code[wsSecondary.idx] === '*') {
        const ns = parseNamespaceImport(wsSecondary.idx);
        if (!ns.ok) return ns;
        cursor = ns.end;
      } else if (code[wsSecondary.idx] === '{') {
        const named = parseNamedImports(wsSecondary.idx);
        if (!named.ok) return named;
        cursor = named.end;
      } else {
        return { ok: false, error: "Expected '*' or '{' after ',' in import clause" };
      }
    }
  }

  const wsFrom = skipJsWsAndComments(code, cursor);
  if (wsFrom.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
  const fromKw = readJsIdentifier(code, wsFrom.idx);
  if (!fromKw || fromKw.ident !== 'from') {
    return { ok: false, error: "Expected 'from' in import declaration" };
  }
  const wsSpec = skipJsWsAndComments(code, fromKw.end);
  if (wsSpec.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
  const spec = readJsStringLiteral(code, wsSpec.idx);
  if (!spec.ok) return spec;

  const attrs = consumeOptionalImportAttributes(code, spec.end);
  if (!attrs.ok) return attrs;
  let end = attrs.end;
  const semiWs = skipJsWsAndComments(code, end);
  if (!semiWs.unclosedComment && code[semiWs.idx] === ';') {
    end = semiWs.idx + 1;
  }

  const declStmt =
    localBindings.length > 0
      ? `const ${localBindings.map((b) => `${b} = void 0`).join(', ')};`
      : `void ${spec.raw};`;

  return {
    ok: true,
    end,
    replacement: preserveNewlinesPadding(code.slice(importStart, end), declStmt),
  };
}

function parseTopLevelExportDeclaration(
  code: string,
  exportStart: number,
  afterExportIdx: number,
  state: { sawDefaultExport: boolean }
): { ok: true; end: number; replacement: string } | { ok: false; error: string } {
  const ws0 = skipJsWsAndComments(code, afterExportIdx);
  if (ws0.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
  const cursor = ws0.idx;

  // 1. `export * ... from 'spec'`
  if (code[cursor] === '*') {
    let p = cursor + 1;
    const ws1 = skipJsWsAndComments(code, p);
    if (ws1.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
    p = ws1.idx;
    const maybeAs = readJsIdentifier(code, p);
    if (maybeAs && maybeAs.ident === 'as') {
      const wsAlias = skipJsWsAndComments(code, maybeAs.end);
      if (wsAlias.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
      if (code[wsAlias.idx] === '"' || code[wsAlias.idx] === "'") {
        const s = readJsStringLiteral(code, wsAlias.idx);
        if (!s.ok) return s;
        p = s.end;
      } else {
        const aliasId = readJsIdentifier(code, wsAlias.idx);
        if (!aliasId) return { ok: false, error: "Expected exported name after 'export * as'" };
        p = aliasId.end;
      }
      const wsAfterAlias = skipJsWsAndComments(code, p);
      if (wsAfterAlias.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
      p = wsAfterAlias.idx;
    }
    const fromKw = readJsIdentifier(code, p);
    if (!fromKw || fromKw.ident !== 'from') {
      return { ok: false, error: "Expected 'from' in 'export *' declaration" };
    }
    const wsSpec = skipJsWsAndComments(code, fromKw.end);
    if (wsSpec.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
    const spec = readJsStringLiteral(code, wsSpec.idx);
    if (!spec.ok) return spec;
    const attrs = consumeOptionalImportAttributes(code, spec.end);
    if (!attrs.ok) return attrs;
    let end = attrs.end;
    const semiWs = skipJsWsAndComments(code, end);
    if (!semiWs.unclosedComment && code[semiWs.idx] === ';') {
      end = semiWs.idx + 1;
    }
    return {
      ok: true,
      end,
      replacement: preserveNewlinesPadding(code.slice(exportStart, end), `void ${spec.raw};`),
    };
  }

  // 2. `export { ... } [from 'spec']`
  if (code[cursor] === '{') {
    let p = cursor + 1;
    const items: Array<{ localRaw: string; localIsString: boolean }> = [];
    let closedBraceEnd = -1;
    while (p < code.length) {
      const ws = skipJsWsAndComments(code, p);
      if (ws.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
      p = ws.idx;
      if (code[p] === '}') {
        closedBraceEnd = p + 1;
        break;
      }
      let localRaw = '';
      let localIsString = false;
      if (code[p] === '"' || code[p] === "'") {
        const s = readJsStringLiteral(code, p);
        if (!s.ok) return s;
        localRaw = s.raw;
        localIsString = true;
        p = s.end;
      } else {
        const id = readJsIdentifier(code, p);
        if (!id) return { ok: false, error: 'Unexpected token in export specifier list' };
        localRaw = id.ident;
        p = id.end;
      }
      const wsAs = skipJsWsAndComments(code, p);
      if (wsAs.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
      p = wsAs.idx;
      const maybeAs = readJsIdentifier(code, p);
      if (maybeAs && maybeAs.ident === 'as') {
        const wsTarget = skipJsWsAndComments(code, maybeAs.end);
        if (wsTarget.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
        if (code[wsTarget.idx] === '"' || code[wsTarget.idx] === "'") {
          const s = readJsStringLiteral(code, wsTarget.idx);
          if (!s.ok) return s;
          p = s.end;
        } else {
          const targetId = readJsIdentifier(code, wsTarget.idx);
          if (!targetId) return { ok: false, error: "Expected exported name after 'as' in export list" };
          p = targetId.end;
        }
      }
      items.push({ localRaw, localIsString });
      const wsNext = skipJsWsAndComments(code, p);
      if (wsNext.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
      p = wsNext.idx;
      if (code[p] === ',') {
        p += 1;
        continue;
      }
      if (code[p] === '}') {
        closedBraceEnd = p + 1;
        break;
      }
      return { ok: false, error: "Expected ',' or '}' in export specifier list" };
    }
    if (closedBraceEnd < 0) {
      return { ok: false, error: "Unterminated '{' in export declaration" };
    }

    const wsAfterBrace = skipJsWsAndComments(code, closedBraceEnd);
    if (wsAfterBrace.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
    const maybeFrom = readJsIdentifier(code, wsAfterBrace.idx);
    if (maybeFrom && maybeFrom.ident === 'from') {
      const wsSpec = skipJsWsAndComments(code, maybeFrom.end);
      if (wsSpec.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
      const spec = readJsStringLiteral(code, wsSpec.idx);
      if (!spec.ok) return spec;
      const attrs = consumeOptionalImportAttributes(code, spec.end);
      if (!attrs.ok) return attrs;
      let end = attrs.end;
      const semiWs = skipJsWsAndComments(code, end);
      if (!semiWs.unclosedComment && code[semiWs.idx] === ';') {
        end = semiWs.idx + 1;
      }
      return {
        ok: true,
        end,
        replacement: preserveNewlinesPadding(code.slice(exportStart, end), `void ${spec.raw};`),
      };
    }

    // Local `export { a, b as c }` without `from`: local parts cannot be string literals and must be valid JS identifiers
    for (const item of items) {
      if (item.localIsString) {
        return { ok: false, error: "String literal export name is not valid without 'from'" };
      }
    }
    let end = closedBraceEnd;
    const semiWs = skipJsWsAndComments(code, end);
    if (!semiWs.unclosedComment && code[semiWs.idx] === ';') {
      end = semiWs.idx + 1;
    }
    const exprCheck =
      items.length > 0 ? `void (${items.map((it) => it.localRaw).join(', ')});` : 'void 0;';
    return {
      ok: true,
      end,
      replacement: preserveNewlinesPadding(code.slice(exportStart, end), exprCheck),
    };
  }

  const nextKw = readJsIdentifier(code, cursor);
  if (!nextKw) {
    return { ok: false, error: "Unexpected token after 'export'" };
  }

  // 3. `export default ...`
  if (nextKw.ident === 'default') {
    if (state.sawDefaultExport) {
      return { ok: false, error: "Duplicate export of 'default' in module" };
    }
    state.sawDefaultExport = true;
    const wsDef = skipJsWsAndComments(code, nextKw.end);
    if (wsDef.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
    const defIdx = wsDef.idx;
    const defKw = readJsIdentifier(code, defIdx);

    // Check `export default [async] function[*]`
    if (defKw && (defKw.ident === 'function' || defKw.ident === 'async')) {
      let fnKwEnd = defKw.end;
      let isFuncDecl = defKw.ident === 'function';
      let asyncPrefix = '';
      if (defKw.ident === 'async') {
        const wsFn = skipJsWsAndComments(code, defKw.end);
        if (wsFn.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
        if (!wsFn.sawNewline) {
          const maybeFn = readJsIdentifier(code, wsFn.idx);
          if (maybeFn && maybeFn.ident === 'function') {
            isFuncDecl = true;
            fnKwEnd = maybeFn.end;
            asyncPrefix = 'async ';
          }
        }
      }
      if (isFuncDecl) {
        let afterFn = skipJsWsAndComments(code, fnKwEnd);
        if (afterFn.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
        let star = '';
        if (code[afterFn.idx] === '*') {
          star = '*';
          afterFn = skipJsWsAndComments(code, afterFn.idx + 1);
          if (afterFn.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
        }
        const maybeName = readJsIdentifier(code, afterFn.idx);
        if (maybeName) {
          return {
            ok: true,
            end: defIdx,
            replacement: preserveNewlinesPadding(code.slice(exportStart, defIdx), ''),
          };
        }
        // Anonymous `export default function() {}` -> inject synthetic declaration name
        return {
          ok: true,
          end: afterFn.idx,
          replacement: preserveNewlinesPadding(
            code.slice(exportStart, afterFn.idx),
            `${asyncPrefix}function${star} __hd_default_fn__ `
          ),
        };
      }
    }

    // Check `export default class`
    if (defKw && defKw.ident === 'class') {
      const wsCls = skipJsWsAndComments(code, defKw.end);
      if (wsCls.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
      const maybeName = readJsIdentifier(code, wsCls.idx);
      if (maybeName && maybeName.ident !== 'extends') {
        return {
          ok: true,
          end: defIdx,
          replacement: preserveNewlinesPadding(code.slice(exportStart, defIdx), ''),
        };
      }
      return {
        ok: true,
        end: wsCls.idx,
        replacement: preserveNewlinesPadding(
          code.slice(exportStart, wsCls.idx),
          'class __hd_default_cls__ '
        ),
      };
    }

    // `export default <AssignmentExpression>`
    return {
      ok: true,
      end: defIdx,
      replacement: preserveNewlinesPadding(
        code.slice(exportStart, defIdx),
        'var __hd_default_val__ = '
      ),
    };
  }

  // 4. `export const | let | var | function | class | async [no-newline] function`
  if (
    nextKw.ident === 'const' ||
    nextKw.ident === 'let' ||
    nextKw.ident === 'var' ||
    nextKw.ident === 'function' ||
    nextKw.ident === 'class'
  ) {
    return {
      ok: true,
      end: cursor,
      replacement: preserveNewlinesPadding(code.slice(exportStart, cursor), ''),
    };
  }

  if (nextKw.ident === 'async') {
    const wsFn = skipJsWsAndComments(code, nextKw.end);
    if (wsFn.unclosedComment) return { ok: false, error: 'Unterminated block comment' };
    const maybeFn = !wsFn.sawNewline ? readJsIdentifier(code, wsFn.idx) : null;
    if (maybeFn && maybeFn.ident === 'function') {
      return {
        ok: true,
        end: cursor,
        replacement: preserveNewlinesPadding(code.slice(exportStart, cursor), ''),
      };
    }
  }

  return { ok: false, error: `Unexpected token '${nextKw.ident}' after 'export'` };
}

function neutralizeAwaitForTopLevelReturnCheck(code: string): string {
  let out = '';
  let i = 0;
  const n = code.length;
  let prevToken = '';
  const tplBraceStack: number[] = [];
  let braceDepth = 0;

  const consumeTemplateBody = () => {
    while (i < n) {
      const ch = code[i];
      if (ch === '\\') {
        out += code.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '`') {
        out += '`';
        i += 1;
        prevToken = '`';
        return;
      }
      if (ch === '$' && code[i + 1] === '{') {
        out += '${';
        i += 2;
        braceDepth += 1;
        tplBraceStack.push(braceDepth);
        prevToken = '{';
        return;
      }
      out += ch;
      i += 1;
    }
  };

  while (i < n) {
    const ch = code[i];
    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < n && code[i] !== '\n' && code[i] !== '\r') i += 1;
      out += code.slice(start, i);
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      out += code.slice(start, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = i;
      const q = ch;
      i += 1;
      while (i < n) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += code.slice(start, i);
      prevToken = 'str';
      continue;
    }
    if (ch === '`') {
      out += '`';
      i += 1;
      consumeTemplateBody();
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      out += '{';
      i += 1;
      prevToken = '{';
      continue;
    }
    if (ch === '}') {
      if (tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === braceDepth) {
        tplBraceStack.pop();
        braceDepth -= 1;
        out += '}';
        i += 1;
        consumeTemplateBody();
        continue;
      }
      if (braceDepth > 0) braceDepth -= 1;
      out += '}';
      i += 1;
      prevToken = '}';
      continue;
    }
    if (ch === '/' && canTokenPrecedeRegex(prevToken)) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < n) {
        const rc = code[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '\n' || rc === '\r') break;
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          i += 1;
          while (i < n && /[A-Za-z]/.test(code[i])) i += 1;
          break;
        }
        i += 1;
      }
      out += code.slice(start, i);
      prevToken = '/re/';
      continue;
    }
    if (isJsIdentifierStartAt(code, i)) {
      const id = readJsIdentifier(code, i)!;
      const wsAfter = skipJsWsAndComments(code, id.end);
      const isObjKey = code[wsAfter.idx] === ':';
      if (id.ident === 'await' && prevToken !== '.' && prevToken !== '?.' && !isObjKey) {
        if (prevToken === 'for' && code[wsAfter.idx] === '(') {
          // `for await (...)` -> `for (...)`
          out += '     ';
          i = id.end;
          continue;
        }
        out += 'void ';
        i = id.end;
        prevToken = 'void';
        continue;
      }
      out += id.ident;
      i = id.end;
      prevToken = id.ident;
      continue;
    }
    if (ch === '?' && code[i + 1] === '.') {
      out += '?.';
      i += 2;
      prevToken = '?.';
      continue;
    }
    if (ch === '=' && code[i + 1] === '>') {
      out += '=>';
      i += 2;
      prevToken = '=>';
      continue;
    }
    out += ch;
    i += 1;
    prevToken = ch;
  }
  return out;
}

/**
 * Validates `<script type="module">` syntax without executing user code:
 * - Supports all standard ES module constructs: static `import` (side-effect, default, named,
 *   namespace, combined, import attributes), dynamic `import(...)`, `import.meta`, `export`
 *   (named, default, re-export `*` / `{ ... } from`), strict mode, and top-level `await` / `for await`.
 * - Rejects broken JS syntax, non-top-level `import`/`export` declarations, duplicate lexical
 *   bindings, duplicate `export default`, and illegal top-level `return` statements.
 * Returns `null` when valid, or a descriptive error message when invalid.
 */
export function validateModuleScriptSyntax(body: string): string | null {
  let out = '';
  let i = 0;
  const n = body.length;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let prevToken = '';
  const tplBraceStack: number[] = [];
  const exportState = { sawDefaultExport: false };

  const consumeTemplateBody = (): string | null => {
    while (i < n) {
      const ch = body[i];
      if (ch === '\\') {
        out += body.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '`') {
        out += '`';
        i += 1;
        prevToken = '`';
        return null;
      }
      if (ch === '$' && body[i + 1] === '{') {
        out += '${';
        i += 2;
        braceDepth += 1;
        tplBraceStack.push(braceDepth);
        prevToken = '{';
        return null;
      }
      out += ch;
      i += 1;
    }
    return 'Unterminated template literal';
  };

  while (i < n) {
    const ch = body[i];
    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && body[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < n && body[i] !== '\n' && body[i] !== '\r') i += 1;
      out += body.slice(start, i);
      continue;
    }
    if (ch === '/' && body[i + 1] === '*') {
      const start = i;
      i += 2;
      let closed = false;
      while (i < n) {
        if (body[i] === '*' && body[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return 'Invalid or unexpected token (unterminated comment)';
      out += body.slice(start, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const s = readJsStringLiteral(body, i);
      if (!s.ok) return s.error;
      out += s.raw;
      i = s.end;
      prevToken = 'str';
      continue;
    }
    if (ch === '`') {
      out += '`';
      i += 1;
      const tplErr = consumeTemplateBody();
      if (tplErr) return tplErr;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      out += '(';
      i += 1;
      prevToken = '(';
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      out += ')';
      i += 1;
      prevToken = ')';
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      out += '[';
      i += 1;
      prevToken = '[';
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      out += ']';
      i += 1;
      prevToken = ']';
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      out += '{';
      i += 1;
      prevToken = '{';
      continue;
    }
    if (ch === '}') {
      if (tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === braceDepth) {
        tplBraceStack.pop();
        braceDepth -= 1;
        out += '}';
        i += 1;
        const tplErr = consumeTemplateBody();
        if (tplErr) return tplErr;
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      out += '}';
      i += 1;
      prevToken = '}';
      continue;
    }
    if (ch === '/' && canTokenPrecedeRegex(prevToken)) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < n) {
        const rc = body[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '\n' || rc === '\r') break;
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          i += 1;
          while (i < n && /[A-Za-z]/.test(body[i])) i += 1;
          break;
        }
        i += 1;
      }
      out += body.slice(start, i);
      prevToken = '/re/';
      continue;
    }
    if (isJsIdentifierStartAt(body, i)) {
      const id = readJsIdentifier(body, i)!;
      if (id.ident === 'import' && prevToken !== '.' && prevToken !== '?.') {
        const wsNext = skipJsWsAndComments(body, id.end);
        if (wsNext.unclosedComment) return 'Unterminated block comment';
        if (body[wsNext.idx] === '(') {
          // Dynamic import(...) expression — valid at any nesting depth
          out += 'import';
          i = id.end;
          prevToken = 'import';
          continue;
        }
        if (body[wsNext.idx] === '.') {
          const wsProp = skipJsWsAndComments(body, wsNext.idx + 1);
          if (wsProp.unclosedComment) return 'Unterminated block comment';
          const metaId = readJsIdentifier(body, wsProp.idx);
          if (metaId && metaId.ident === 'meta') {
            out += preserveNewlinesPadding(
              body.slice(i, metaId.end),
              '(globalThis.__hd_import_meta)'
            );
            i = metaId.end;
            prevToken = ')';
            continue;
          }
          return "The only valid meta property for import is 'import.meta'";
        }
        if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) {
          return "Unexpected 'import' declaration outside top level of module";
        }
        const parsedImport = parseTopLevelImportDeclaration(body, i, id.end);
        if (!parsedImport.ok) return parsedImport.error;
        out += parsedImport.replacement;
        i = parsedImport.end;
        prevToken = ';';
        continue;
      }

      if (id.ident === 'export' && prevToken !== '.' && prevToken !== '?.') {
        if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) {
          return "Unexpected 'export' declaration outside top level of module";
        }
        const parsedExport = parseTopLevelExportDeclaration(body, i, id.end, exportState);
        if (!parsedExport.ok) return parsedExport.error;
        out += parsedExport.replacement;
        i = parsedExport.end;
        prevToken = ';';
        continue;
      }

      out += id.ident;
      i = id.end;
      prevToken = id.ident;
      continue;
    }
    if (ch === '?' && body[i + 1] === '.') {
      out += '?.';
      i += 2;
      prevToken = '?.';
      continue;
    }
    if (ch === '=' && body[i + 1] === '>') {
      out += '=>';
      i += 2;
      prevToken = '=>';
      continue;
    }
    out += ch;
    i += 1;
    prevToken = ch;
  }

  try {
    new AsyncFunctionConstructor(`"use strict";\n${out}`);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }

  if (/\breturn\b/.test(out)) {
    try {
      const syncCheck = neutralizeAwaitForTopLevelReturnCheck(out);
      new vm.Script(`"use strict";\n${syncCheck}`);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  return null;
}

// ============================================================================
// 2. Large (>48 KB) HTML Structure Index & Line-Paginated Reader
// ============================================================================

export interface HtmlLandmarkOutlineItem {
  line: number;
  tag: string;
  id?: string;
  dataOdId?: string;
  stateView?: string;
  navTarget?: string;
  classSummary?: string;
}

export interface HtmlScriptFunctionItem {
  name: string;
  line: number;
}

export interface HtmlScriptBlockOutlineItem {
  index: number;
  type: string;
  startLine: number;
  endLine: number;
  functions: HtmlScriptFunctionItem[];
}

export interface HtmlStructureIndex {
  totalChars: number;
  totalLines: number;
  styleBlocks: Array<{ startLine: number; endLine: number }>;
  domLandmarks: HtmlLandmarkOutlineItem[];
  scriptBlocks: HtmlScriptBlockOutlineItem[];
}

function buildLineStartOffsets(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToOneBasedLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

const LANDMARK_TAGS = new Set([
  'header',
  'nav',
  'main',
  'aside',
  'footer',
  'section',
  'article',
  'dialog',
  'form',
]);

/**
 * Builds a compact 1-indexed line map of `<style>` blocks, key DOM landmarks (`<header>`, `<main>`,
 * `[id]`, `[data-od-id]`, `[data-hidesign-state-view]`, `[data-nav-target]`), and inline `<script>`
 * function/handler definitions so the LLM retains full architectural visibility on >48 KB screens.
 */
export function summarizeHtmlStructureIndex(
  html: string,
  maxLandmarks = 45,
  maxFunctionsPerScript = 40
): HtmlStructureIndex {
  const lineStarts = buildLineStartOffsets(html);
  const styleBlocks: Array<{ startLine: number; endLine: number }> = [];
  const domLandmarks: HtmlLandmarkOutlineItem[] = [];
  const scriptBlocks: HtmlScriptBlockOutlineItem[] = [];

  const styleRe = /<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)/gi;
  let sm: RegExpExecArray | null;
  while ((sm = styleRe.exec(html)) !== null) {
    styleBlocks.push({
      startLine: offsetToOneBasedLine(lineStarts, sm.index),
      endLine: offsetToOneBasedLine(lineStarts, sm.index + Math.max(0, sm[0].length - 1)),
    });
  }

  const scriptRanges: Array<{ start: number; end: number }> = [];
  const scriptRe = /<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)(?:<\/script\s*>|$)/gi;
  let scm: RegExpExecArray | null;
  let scriptOrdinal = 0;
  while ((scm = scriptRe.exec(html)) !== null) {
    scriptOrdinal += 1;
    const attrs = scm[1] || '';
    const body = scm[2] || '';
    const blockStart = scm.index;
    const blockEnd = scm.index + scm[0].length;
    scriptRanges.push({ start: blockStart, end: blockEnd });
    if (/\bsrc\s*=/i.test(attrs)) continue;

    const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i);
    const scriptType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? 'classic')
      .trim()
      .toLowerCase();
    const openTagLen = scm[0].indexOf('>') + 1;
    const bodyStartOffset = blockStart + openTagLen;

    const functions: HtmlScriptFunctionItem[] = [];
    const seenFnKeys = new Set<string>();
    const fnPatterns = [
      /(?:^|[;\n\r{}])\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g,
      /(?:^|[;\n\r{}])\s*(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g,
      /(?:^|[;\n\r{}])\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^()\r\n]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g,
      /\bwindow\.(__HIDESIGN_[A-Z0-9_]+__|[A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:function|\()/g,
    ];
    for (const fnRe of fnPatterns) {
      let fm: RegExpExecArray | null;
      while ((fm = fnRe.exec(body)) !== null) {
        const fnName = fm[1];
        if (!fnName) continue;
        const nameIdxInMatch = fm[0].lastIndexOf(fnName);
        const absOffset = bodyStartOffset + fm.index + Math.max(0, nameIdxInMatch);
        const line = offsetToOneBasedLine(lineStarts, absOffset);
        const key = `${fnName}@${line}`;
        if (!seenFnKeys.has(key)) {
          seenFnKeys.add(key);
          functions.push({ name: fnName, line });
        }
      }
    }
    functions.sort((a, b) => a.line - b.line);

    scriptBlocks.push({
      index: scriptOrdinal,
      type: scriptType || 'classic',
      startLine: offsetToOneBasedLine(lineStarts, blockStart),
      endLine: offsetToOneBasedLine(lineStarts, Math.max(blockStart, blockEnd - 1)),
      functions: functions.slice(0, maxFunctionsPerScript),
    });
  }

  // Scan DOM landmarks outside <script>/<style>/comments
  const isInsideRange = (pos: number, ranges: Array<{ start: number; end: number }>): boolean => {
    for (const r of ranges) {
      if (pos >= r.start && pos < r.end) return true;
    }
    return false;
  };
  const ignoredRanges: Array<{ start: number; end: number }> = [...scriptRanges];
  styleRe.lastIndex = 0;
  while ((sm = styleRe.exec(html)) !== null) {
    ignoredRanges.push({ start: sm.index, end: sm.index + sm[0].length });
  }
  const commentRe = /<!--[\s\S]*?(?:-->|$)/g;
  let cm: RegExpExecArray | null;
  while ((cm = commentRe.exec(html)) !== null) {
    ignoredRanges.push({ start: cm.index, end: cm.index + cm[0].length });
  }

  const highPriorityLandmarks: HtmlLandmarkOutlineItem[] = [];
  const secondaryLandmarks: HtmlLandmarkOutlineItem[] = [];
  const PRIMARY_CHROME_TAGS = new Set(['header', 'nav', 'main', 'aside', 'footer', 'dialog', 'form']);
  let unlabelledSectionOrArticleCount = 0;

  const tagRe = /<([A-Za-z][A-Za-z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let tm: RegExpExecArray | null;
  while ((tm = tagRe.exec(html)) !== null) {
    if (isInsideRange(tm.index, ignoredRanges)) continue;
    const tag = tm[1].toLowerCase();
    const attrs = tm[2] || '';
    const idMatch = attrs.match(/\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i);
    const odIdMatch = attrs.match(/\bdata-od-id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i);
    const stateMatch = attrs.match(
      /\bdata-hidesign-state-view\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i
    );
    const navMatch = attrs.match(/\bdata-nav-target\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i);
    const classMatch = attrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i);

    const id = (idMatch?.[1] ?? idMatch?.[2] ?? idMatch?.[3] ?? '').trim() || undefined;
    const dataOdId = (odIdMatch?.[1] ?? odIdMatch?.[2] ?? odIdMatch?.[3] ?? '').trim() || undefined;
    const stateView =
      (stateMatch?.[1] ?? stateMatch?.[2] ?? stateMatch?.[3] ?? '').trim() || undefined;
    const navTarget = (navMatch?.[1] ?? navMatch?.[2] ?? navMatch?.[3] ?? '').trim() || undefined;

    if (!LANDMARK_TAGS.has(tag) && !id && !stateView && !navTarget && !dataOdId) {
      continue;
    }

    const isHighSignal = Boolean(
      PRIMARY_CHROME_TAGS.has(tag) || id || stateView || navTarget
    );

    if (!isHighSignal && (tag === 'article' || tag === 'section')) {
      unlabelledSectionOrArticleCount += 1;
      if (unlabelledSectionOrArticleCount > 4) {
        continue;
      }
    }

    const rawClasses = (classMatch?.[1] ?? classMatch?.[2] ?? classMatch?.[3] ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .join('.');
    const item: HtmlLandmarkOutlineItem = {
      line: offsetToOneBasedLine(lineStarts, tm.index),
      tag,
      ...(id ? { id } : {}),
      ...(dataOdId ? { dataOdId } : {}),
      ...(stateView ? { stateView } : {}),
      ...(navTarget ? { navTarget } : {}),
      ...(rawClasses ? { classSummary: rawClasses } : {}),
    };

    if (isHighSignal) {
      if (highPriorityLandmarks.length < maxLandmarks) {
        highPriorityLandmarks.push(item);
      }
    } else if (secondaryLandmarks.length < 16) {
      secondaryLandmarks.push(item);
    }
  }

  const remainingBudget = Math.max(0, maxLandmarks - highPriorityLandmarks.length);
  domLandmarks.push(...highPriorityLandmarks, ...secondaryLandmarks.slice(0, remainingBudget));
  domLandmarks.sort((a, b) => a.line - b.line);

  return {
    totalChars: html.length,
    totalLines: lineStarts.length,
    styleBlocks,
    domLandmarks,
    scriptBlocks,
  };
}

export function formatHtmlStructureOutlineText(index: HtmlStructureIndex): string {
  const parts: string[] = [];
  if (index.styleBlocks.length > 0) {
    parts.push(
      `  Styles: ${index.styleBlocks.map((s) => `lines ${s.startLine}–${s.endLine}`).join(', ')}`
    );
  }
  if (index.domLandmarks.length > 0) {
    const lmText = index.domLandmarks
      .map((lm) => {
        const badges = [
          lm.id ? `#${lm.id}` : '',
          lm.classSummary ? `.${lm.classSummary}` : '',
          lm.dataOdId ? `[data-od-id="${lm.dataOdId}"]` : '',
          lm.stateView ? `[state="${lm.stateView}"]` : '',
          lm.navTarget ? `[nav="${lm.navTarget}"]` : '',
        ]
          .filter(Boolean)
          .join('');
        return `L${lm.line}:<${lm.tag}${badges}>`;
      })
      .join(', ');
    parts.push(`  DOM Landmarks: ${lmText}`);
  }
  if (index.scriptBlocks.length > 0) {
    for (const sb of index.scriptBlocks) {
      const fnSummary =
        sb.functions.length > 0
          ? ` — functions: ${sb.functions.map((f) => `${f.name}(L${f.line})`).join(', ')}`
          : '';
      parts.push(
        `  Script #${sb.index} (${sb.type}, lines ${sb.startLine}–${sb.endLine})${fnSummary}`
      );
    }
  }
  return parts.join('\n');
}

export interface ReadHtmlSliceOptions {
  startLine?: number;
  endLine?: number;
  maxChars?: number;
  includeOutline?: boolean;
}

export interface ReadHtmlSliceResult {
  ok: boolean;
  error?: string;
  length: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  hasMoreAfter: boolean;
  nextStartLine?: number;
  html: string;
  outline?: HtmlStructureIndex;
  truncationHint?: string;
}

/**
 * Paginated 1-indexed line reader for prototype HTML files (default cap 48,000 chars per call).
 * - Full backward compatibility: when `startLine`/`endLine` are omitted and `content.length <= maxChars`,
 *   returns `html: content` verbatim.
 * - On `> maxChars` files (or when `includeOutline` is requested), attaches `outline` (DOM landmarks +
 *   `<script>` function line map) and `truncationHint` (`nextStartLine`) so the agent can paginate
 *   cleanly and apply surgical `patch_html` edits without truncating scripts past 48 KB.
 */
export function readHtmlSlice(
  content: string,
  opts?: ReadHtmlSliceOptions
): ReadHtmlSliceResult {
  const maxChars = Math.max(256, opts?.maxChars ?? 48_000);
  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;

  if (
    opts?.startLine !== undefined &&
    opts?.endLine !== undefined &&
    opts.endLine < opts.startLine
  ) {
    return {
      ok: false,
      error: `Invalid line range: endLine (${opts.endLine}) must be >= startLine (${opts.startLine}).`,
      length: content.length,
      totalLines,
      startLine: opts.startLine,
      endLine: opts.endLine,
      truncated: false,
      hasMoreAfter: false,
      html: '',
    };
  }

  const hasExplicitRange = opts?.startLine !== undefined || opts?.endLine !== undefined;
  const shouldAttachOutline = Boolean(opts?.includeOutline) || content.length > maxChars;
  const outline = shouldAttachOutline ? summarizeHtmlStructureIndex(content) : undefined;

  if (!hasExplicitRange && content.length <= maxChars) {
    return {
      ok: true,
      length: content.length,
      totalLines,
      startLine: 1,
      endLine: totalLines,
      truncated: false,
      hasMoreAfter: false,
      html: content,
      ...(outline ? { outline } : {}),
    };
  }

  const reqStart = Math.max(1, Math.floor(opts?.startLine ?? 1));
  const reqEnd = Math.min(totalLines, Math.floor(opts?.endLine ?? totalLines));

  if (reqStart > totalLines) {
    return {
      ok: true,
      length: content.length,
      totalLines,
      startLine: totalLines + 1,
      endLine: totalLines,
      truncated: false,
      hasMoreAfter: false,
      html: '',
      ...(outline ? { outline } : {}),
      truncationHint: `Requested startLine ${reqStart} exceeds totalLines (${totalLines}).`,
    };
  }

  const picked: string[] = [];
  let accChars = 0;
  let actualEnd = reqStart - 1;
  let singleLineClipped = false;

  for (let lineNo = reqStart; lineNo <= reqEnd; lineNo += 1) {
    const lineText = lines[lineNo - 1];
    const sepLen = picked.length > 0 ? 1 : 0;
    if (accChars + sepLen + lineText.length > maxChars) {
      if (picked.length === 0) {
        // Guard against a single >48KB minified line: clip that line and still advance cursor
        picked.push(lineText.slice(0, maxChars));
        actualEnd = lineNo;
        singleLineClipped = true;
      }
      break;
    }
    picked.push(lineText);
    accChars += sepLen + lineText.length;
    actualEnd = lineNo;
  }

  const htmlSlice = picked.join('\n');
  const stoppedBeforeRequestedEnd = actualEnd < reqEnd || singleLineClipped;
  const hasMoreAfter = actualEnd < totalLines;
  const nextStartLine = hasMoreAfter ? actualEnd + 1 : undefined;
  const truncated = stoppedBeforeRequestedEnd || (!hasExplicitRange && hasMoreAfter);

  const truncationHint = hasMoreAfter
    ? `Showing lines ${reqStart}–${actualEnd} of ${totalLines} (${htmlSlice.length} / ${content.length} chars). Call read_html with startLine=${actualEnd + 1}, endLine=${Math.min(totalLines, actualEnd + 450)} to inspect remaining lines, and use patch_html (never partial write_html) so lines ${actualEnd + 1}–${totalLines} are preserved.`
    : singleLineClipped
      ? `Line ${reqStart} exceeded ${maxChars} chars and was clipped to ${maxChars} chars.`
      : undefined;

  return {
    ok: true,
    length: content.length,
    totalLines,
    startLine: reqStart,
    endLine: actualEnd,
    truncated,
    hasMoreAfter,
    ...(nextStartLine !== undefined ? { nextStartLine } : {}),
    html: htmlSlice,
    ...(outline ? { outline } : {}),
    ...(truncationHint ? { truncationHint } : {}),
  };
}

export function formatCurrentHtmlForPrompt(
  filePath: string,
  currentHtml: string,
  maxChars = 48_000
): string {
  if (currentHtml.length <= maxChars) {
    return `Current HTML (${filePath}, ${currentHtml.length} chars):\n\`\`\`html\n${currentHtml}\n\`\`\``;
  }
  const sliced = readHtmlSlice(currentHtml, { maxChars, includeOutline: true });
  const outlineText = sliced.outline ? formatHtmlStructureOutlineText(sliced.outline) : '';
  return [
    `Current HTML (${filePath}, ${currentHtml.length} chars, ${sliced.totalLines} lines — TRUNCATED AT LINE ${sliced.endLine}):`,
    `\`\`\`html\n${sliced.html}\n\`\`\``,
    `[LARGE PAGE TRUNCATION NOTICE — LINES ${sliced.endLine + 1}–${sliced.totalLines} NOT SHOWN IN PREVIEW]`,
    outlineText ? `Full-Page Structure & <script> Line Index (${filePath}):\n${outlineText}` : '',
    `IMPORTANT FOR >48KB SCREENS: Call \`read_html({ filePath: "${filePath}", startLine: ${sliced.endLine + 1}, endLine: ${Math.min(sliced.totalLines, sliced.endLine + 450)} })\` before editing code after line ${sliced.endLine}, and ALWAYS use \`patch_html\` (supports whitespace-tolerant search/replace, \`dataOdId\`, CSS \`selector\`, and batch \`patches[]\`) instead of rewriting from a truncated preview.`,
  ]
    .filter(Boolean)
    .join('\n');
}

// ============================================================================
// 3. Tolerant Search/Replace, data-od-id / CSS Selector & Batch Atomic Patching
// ============================================================================

export type HtmlPatchMatchStrategy =
  | 'exact'
  | 'crlf-normalized'
  | 'line-trimmed'
  | 'whitespace-collapsed'
  | 'tag-whitespace-collapsed'
  | 'data-od-id'
  | 'css-selector';

export interface SearchReplacePatchResult {
  ok: boolean;
  html: string;
  matchStrategy?: HtmlPatchMatchStrategy;
  error?: string;
}

function buildCrlfNormalizedMap(source: string): {
  norm: string;
  toOrig: number[];
} {
  const chars: string[] = [];
  const toOrig: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '\r' && source[i + 1] === '\n') {
      continue;
    }
    toOrig.push(i);
    chars.push(source[i] === '\r' ? '\n' : source[i]);
  }
  toOrig.push(source.length);
  return { norm: chars.join(''), toOrig };
}

interface SourceLineRecord {
  trimmed: string;
  lineStart: number;
  lineContentEnd: number;
  lineFullEnd: number;
  firstNonWs: number;
  lastNonWsEnd: number;
}

function splitSourceLinesWithOffsets(source: string): SourceLineRecord[] {
  const records: SourceLineRecord[] = [];
  let i = 0;
  const n = source.length;
  while (i <= n) {
    const lineStart = i;
    while (i < n && source[i] !== '\n' && source[i] !== '\r') {
      i += 1;
    }
    const lineContentEnd = i;
    if (i < n) {
      if (source[i] === '\r' && source[i + 1] === '\n') i += 2;
      else i += 1;
    }
    const lineFullEnd = i;
    const rawLine = source.slice(lineStart, lineContentEnd);
    const leadMatch = rawLine.match(/^[ \t]*/);
    const trailMatch = rawLine.match(/[ \t]*$/);
    const leadLen = leadMatch ? leadMatch[0].length : 0;
    const trailLen = trailMatch ? trailMatch[0].length : 0;
    const trimmed = rawLine.slice(leadLen, Math.max(leadLen, rawLine.length - trailLen));
    records.push({
      trimmed,
      lineStart,
      lineContentEnd,
      lineFullEnd,
      firstNonWs: lineStart + leadLen,
      lastNonWsEnd: lineStart + Math.max(leadLen, rawLine.length - trailLen),
    });
    if (lineContentEnd === n && (n === 0 || (source[n - 1] !== '\n' && source[n - 1] !== '\r'))) {
      break;
    }
    if (lineFullEnd === n && (source[n - 1] === '\n' || source[n - 1] === '\r')) {
      records.push({
        trimmed: '',
        lineStart: n,
        lineContentEnd: n,
        lineFullEnd: n,
        firstNonWs: n,
        lastNonWsEnd: n,
      });
      break;
    }
  }
  return records;
}

function buildCollapsedWhitespaceMap(
  source: string,
  collapseTagAdjacentWs: boolean
): {
  norm: string;
  origStarts: number[];
  origEnds: number[];
} {
  const chars: string[] = [];
  const origStarts: number[] = [];
  const origEnds: number[] = [];
  let i = 0;
  const n = source.length;
  let inMarkupTag = false;
  let tagQuote: '"' | "'" | null = null;
  while (i < n) {
    if (/\s/.test(source[i])) {
      const wsStart = i;
      while (i < n && /\s/.test(source[i])) i += 1;
      const wsEnd = i;
      const prevCh = chars.length > 0 ? chars[chars.length - 1] : '';
      const nextCh = i < n ? source[i] : '';
      const isBeforeClosingTagBracket = inMarkupTag && !tagQuote && nextCh === '>';
      const isBetweenTags = !inMarkupTag && (prevCh === '>' || (nextCh === '<' && /[A-Za-z!/?]/.test(source[i + 1] || '')));
      if (collapseTagAdjacentWs && (isBeforeClosingTagBracket || isBetweenTags)) {
        continue;
      }
      chars.push(' ');
      origStarts.push(wsStart);
      origEnds.push(wsEnd);
    } else {
      const ch = source[i];
      if (!inMarkupTag && ch === '<' && /[A-Za-z!/?]/.test(source[i + 1] || '')) {
        inMarkupTag = true;
        tagQuote = null;
      } else if (inMarkupTag) {
        if (tagQuote) {
          if (ch === tagQuote) tagQuote = null;
        } else if (ch === '"' || ch === "'") {
          tagQuote = ch;
        } else if (ch === '>') {
          inMarkupTag = false;
        }
      }
      chars.push(ch);
      origStarts.push(i);
      origEnds.push(i + 1);
      i += 1;
    }
  }
  return { norm: chars.join(''), origStarts, origEnds };
}

function isWordBoundaryChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_$-]/.test(ch));
}

function findCollapsedUniqueSpan(
  source: string,
  search: string,
  collapseTagAdjacentWs: boolean
): { count: number; origStart: number; origEnd: number } {
  const srcMap = buildCollapsedWhitespaceMap(source, collapseTagAdjacentWs);
  const searchMap = buildCollapsedWhitespaceMap(search, collapseTagAdjacentWs);
  const needle = searchMap.norm.trim();
  if (!needle) {
    return { count: 0, origStart: -1, origEnd: -1 };
  }
  const startsWord = isWordBoundaryChar(needle[0]);
  const endsWord = isWordBoundaryChar(needle[needle.length - 1]);

  let count = 0;
  let matchPos = -1;
  let from = 0;
  while (from <= srcMap.norm.length - needle.length) {
    const idx = srcMap.norm.indexOf(needle, from);
    if (idx < 0) break;
    const beforeCh = idx > 0 ? srcMap.norm[idx - 1] : undefined;
    const afterCh =
      idx + needle.length < srcMap.norm.length ? srcMap.norm[idx + needle.length] : undefined;
    const boundaryOk =
      (!startsWord || !isWordBoundaryChar(beforeCh)) &&
      (!endsWord || !isWordBoundaryChar(afterCh));
    if (boundaryOk) {
      count += 1;
      matchPos = idx;
      if (count > 1) {
        return { count, origStart: -1, origEnd: -1 };
      }
    }
    from = idx + 1;
  }

  if (count !== 1 || matchPos < 0) {
    return { count, origStart: -1, origEnd: -1 };
  }
  return {
    count: 1,
    origStart: srcMap.origStarts[matchPos],
    origEnd: srcMap.origEnds[matchPos + needle.length - 1],
  };
}

/**
 * Multi-tier deterministic search/replace patcher:
 * 1. Exact byte match (`matchStrategy: 'exact'`).
 * 2. CRLF-normalized unique match (`matchStrategy: 'crlf-normalized'`).
 * 3. Line-trimmed indentation-tolerant unique match (`matchStrategy: 'line-trimmed'`).
 * 4. Collapsed-whitespace & tag-boundary whitespace unique match (`matchStrategy: 'whitespace-collapsed'` / `'tag-whitespace-collapsed'`).
 * All fuzzy fallback tiers strictly require a unique (`count === 1`) match and reject ambiguous multi-matches.
 */
export function applySearchReplacePatch(
  source: string,
  search: string,
  replace: string
): SearchReplacePatchResult {
  if (!search) {
    return { ok: false, html: source, error: 'Search snippet cannot be empty.' };
  }

  // Tier 1: Exact byte match (preserves existing single-occurrence replacement semantics)
  if (source.includes(search)) {
    return {
      ok: true,
      html: source.replace(search, () => replace),
      matchStrategy: 'exact',
    };
  }

  let sawAmbiguousFallback = false;

  // Tier 2: CRLF <-> LF normalized exact match
  if (source.includes('\r') || search.includes('\r')) {
    const { norm: normSource, toOrig } = buildCrlfNormalizedMap(source);
    const normSearch = search.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const firstIdx = normSource.indexOf(normSearch);
    if (firstIdx >= 0) {
      const secondIdx = normSource.indexOf(normSearch, firstIdx + 1);
      if (secondIdx < 0) {
        const origStart = toOrig[firstIdx];
        const origEnd = toOrig[firstIdx + normSearch.length];
        return {
          ok: true,
          html: `${source.slice(0, origStart)}${replace}${source.slice(origEnd)}`,
          matchStrategy: 'crlf-normalized',
        };
      }
      sawAmbiguousFallback = true;
    }
  }

  // Tier 3: Line-trimmed indentation-tolerant match (unique match required)
  const rawSearchLines = search.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let sStart = 0;
  let sEnd = rawSearchLines.length - 1;
  while (sStart <= sEnd && rawSearchLines[sStart].trim() === '') sStart += 1;
  while (sEnd >= sStart && rawSearchLines[sEnd].trim() === '') sEnd -= 1;

  if (sStart <= sEnd) {
    const needleLines = rawSearchLines.slice(sStart, sEnd + 1).map((l) => l.trim());
    const srcLines = splitSourceLinesWithOffsets(source);
    const matchedLineIndices: number[] = [];
    for (let i = 0; i <= srcLines.length - needleLines.length; i += 1) {
      let allMatch = true;
      for (let j = 0; j < needleLines.length; j += 1) {
        if (srcLines[i + j].trimmed !== needleLines[j]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        matchedLineIndices.push(i);
        if (matchedLineIndices.length > 1) break;
      }
    }
    if (matchedLineIndices.length === 1) {
      const startLineRec = srcLines[matchedLineIndices[0]];
      const endLineRec = srcLines[matchedLineIndices[0] + needleLines.length - 1];
      if (replace === '') {
        return {
          ok: true,
          html: `${source.slice(0, startLineRec.lineStart)}${source.slice(endLineRec.lineFullEnd)}`,
          matchStrategy: 'line-trimmed',
        };
      }
      // Preserve leading indentation of the first matched line when replacing trimmed span
      const trimmedReplace =
        needleLines.length === 1 ? replace.trim() : replace.replace(/^[ \t]*\r?\n|\r?\n[ \t]*$/g, '');
      const spanStart =
        needleLines.length === 1 ? startLineRec.firstNonWs : startLineRec.lineStart;
      const spanEnd =
        needleLines.length === 1 ? endLineRec.lastNonWsEnd : endLineRec.lineContentEnd;
      return {
        ok: true,
        html: `${source.slice(0, spanStart)}${trimmedReplace}${source.slice(spanEnd)}`,
        matchStrategy: 'line-trimmed',
      };
    }
    if (matchedLineIndices.length > 1) {
      sawAmbiguousFallback = true;
    }
  }

  // Tier 4a: Collapsed whitespace match across line breaks (unique match required)
  const collapsed = findCollapsedUniqueSpan(source, search, false);
  if (collapsed.count === 1) {
    return {
      ok: true,
      html: `${source.slice(0, collapsed.origStart)}${replace.trim()}${source.slice(collapsed.origEnd)}`,
      matchStrategy: 'whitespace-collapsed',
    };
  }
  if (collapsed.count > 1) {
    sawAmbiguousFallback = true;
  }

  // Tier 4b: Tag-boundary whitespace-normalized match (`<div>\n  <span>` <-> `<div><span>`)
  if (search.includes('<') && search.includes('>')) {
    const tagCollapsed = findCollapsedUniqueSpan(source, search, true);
    if (tagCollapsed.count === 1) {
      return {
        ok: true,
        html: `${source.slice(0, tagCollapsed.origStart)}${replace.trim()}${source.slice(tagCollapsed.origEnd)}`,
        matchStrategy: 'tag-whitespace-collapsed',
      };
    }
    if (tagCollapsed.count > 1) {
      sawAmbiguousFallback = true;
    }
  }

  return {
    ok: false,
    html: source,
    error: sawAmbiguousFallback
      ? 'Ambiguous search snippet matched multiple locations under whitespace normalization; include more surrounding context lines or target a unique dataOdId / CSS selector.'
      : 'Search snippet not found in target HTML (even after whitespace normalization); call read_html with startLine/endLine to inspect current markup or target by dataOdId / CSS selector.',
  };
}

// ============================================================================
// 4. HTML Element Span Parser + data-od-id / CSS Selector Replacement
// ============================================================================

interface HtmlElementSpanNode {
  index: number;
  tag: string;
  id: string;
  classes: Set<string>;
  attrs: Map<string, string>;
  parentIndex: number;
  childIndices: number[];
  openStart: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
  isVoid: boolean;
}

function parseTagAttributesMap(attrText: string): Map<string, string> {
  const map = new Map<string, string>();
  const attrRe = /(\s*)([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrText)) !== null) {
    if (m[0].length === 0) {
      attrRe.lastIndex += 1;
      continue;
    }
    const rawName = (m[2] || '').trim().toLowerCase();
    if (!rawName || rawName === '/') continue;
    let rawVal = m[3] ?? m[4] ?? m[5] ?? '';
    if (m[5] !== undefined && rawVal.endsWith('/') && m.index + m[0].length === attrText.length) {
      rawVal = rawVal.slice(0, -1);
    }
    map.set(rawName, decodeHtmlAttrEntities(rawVal));
  }
  return map;
}

function findTagCloseAngle(html: string, from: number): number {
  let i = from;
  let quote: '"' | "'" | null = null;
  while (i < html.length) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '>') return i;
    i += 1;
  }
  return -1;
}

function parseHtmlElementSpans(html: string): HtmlElementSpanNode[] {
  const nodes: HtmlElementSpanNode[] = [];
  const openStack: number[] = [];
  let i = 0;
  const n = html.length;

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;

    // HTML comment
    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      i = endComment >= 0 ? endComment + 3 : n;
      continue;
    }

    // DOCTYPE / CDATA / processing instruction
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      if (html.slice(lt, lt + 9).toUpperCase() === '<![CDATA[') {
        const endCdata = html.indexOf(']]>', lt + 9);
        i = endCdata >= 0 ? endCdata + 3 : n;
        continue;
      }
      const gt = findTagCloseAngle(html, lt + 2);
      i = gt >= 0 ? gt + 1 : n;
      continue;
    }

    // Closing tag `</tag>`
    if (html[lt + 1] === '/') {
      const closeMatch = html.slice(lt).match(/^<\/([A-Za-z][A-Za-z0-9:-]*)\s*>/);
      if (!closeMatch) {
        i = lt + 2;
        continue;
      }
      const closeTag = closeMatch[1].toLowerCase();
      const closeStart = lt;
      const closeEnd = lt + closeMatch[0].length;
      let matchStackPos = -1;
      for (let s = openStack.length - 1; s >= 0; s -= 1) {
        if (nodes[openStack[s]].tag === closeTag) {
          matchStackPos = s;
          break;
        }
      }
      if (matchStackPos >= 0) {
        while (openStack.length - 1 > matchStackPos) {
          const unclosedIdx = openStack.pop()!;
          nodes[unclosedIdx].closeStart = closeStart;
          nodes[unclosedIdx].closeEnd = closeStart;
        }
        const matchedNodeIdx = openStack.pop()!;
        nodes[matchedNodeIdx].closeStart = closeStart;
        nodes[matchedNodeIdx].closeEnd = closeEnd;
      }
      i = closeEnd;
      continue;
    }

    // Opening tag `<tag ...>`
    const tagMatch = html.slice(lt + 1).match(/^([A-Za-z][A-Za-z0-9:-]*)/);
    if (!tagMatch) {
      i = lt + 1;
      continue;
    }
    const tag = tagMatch[1].toLowerCase();
    const attrStart = lt + 1 + tagMatch[1].length;
    const gt = findTagCloseAngle(html, attrStart);
    if (gt < 0) break;

    const rawAttrSlice = html.slice(attrStart, gt);
    const explicitSelfClosing = /\/\s*$/.test(rawAttrSlice);
    const isVoid = explicitSelfClosing || HTML_VOID_TAGS.has(tag);
    const attrs = parseTagAttributesMap(rawAttrSlice);
    const id = attrs.get('id') || '';
    const classes = new Set((attrs.get('class') || '').split(/\s+/).filter(Boolean));
    const parentIndex = openStack.length > 0 ? openStack[openStack.length - 1] : -1;
    const openStart = lt;
    const openEnd = gt + 1;

    const nodeIndex = nodes.length;
    const node: HtmlElementSpanNode = {
      index: nodeIndex,
      tag,
      id,
      classes,
      attrs,
      parentIndex,
      childIndices: [],
      openStart,
      openEnd,
      closeStart: isVoid ? openEnd : n,
      closeEnd: isVoid ? openEnd : n,
      isVoid,
    };
    nodes.push(node);
    if (parentIndex >= 0) {
      nodes[parentIndex].childIndices.push(nodeIndex);
    }

    if (isVoid) {
      i = openEnd;
      continue;
    }

    if (HTML_RAW_TEXT_TAGS.has(tag)) {
      const closeRe = new RegExp(`<\\/${tag}\\s*>`, 'ig');
      closeRe.lastIndex = openEnd;
      const cm = closeRe.exec(html);
      if (cm) {
        node.closeStart = cm.index;
        node.closeEnd = cm.index + cm[0].length;
        i = node.closeEnd;
      } else {
        node.closeStart = n;
        node.closeEnd = n;
        i = n;
      }
      continue;
    }

    openStack.push(nodeIndex);
    i = openEnd;
  }

  return nodes;
}

interface CssAttrMatcher {
  name: string;
  op?: '=' | '^=' | '$=' | '*=' | '~=' | '|=';
  value?: string;
  caseInsensitive?: boolean;
}

interface CssPseudoMatcher {
  kind:
    | 'first-child'
    | 'last-child'
    | 'only-child'
    | 'first-of-type'
    | 'last-of-type'
    | 'nth-child'
    | 'nth-of-type';
  nth?: number;
}

interface CssCompoundSelector {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: CssAttrMatcher[];
  pseudos: CssPseudoMatcher[];
}

interface CssSelectorStep {
  combinator: 'root' | ' ' | '>' | '+' | '~';
  compound: CssCompoundSelector;
}

function parseSingleCompoundSelector(
  raw: string
): { ok: true; compound: CssCompoundSelector } | { ok: false; error: string } {
  let i = 0;
  const n = raw.length;
  const compound: CssCompoundSelector = {
    classes: [],
    attrs: [],
    pseudos: [],
  };

  if (i < n && (raw[i] === '*' || /[A-Za-z]/.test(raw[i]))) {
    if (raw[i] === '*') {
      compound.tag = '*';
      i += 1;
    } else {
      const start = i;
      while (i < n && /[A-Za-z0-9:-]/.test(raw[i])) i += 1;
      compound.tag = raw.slice(start, i).toLowerCase();
    }
  }

  while (i < n) {
    const ch = raw[i];
    if (ch === '#') {
      i += 1;
      const start = i;
      while (i < n && /[A-Za-z0-9_:-]/.test(raw[i])) i += 1;
      if (i === start) return { ok: false, error: `Invalid empty ID selector in "${raw}"` };
      compound.id = raw.slice(start, i);
      continue;
    }
    if (ch === '.') {
      i += 1;
      const start = i;
      while (i < n && /[A-Za-z0-9_:-]/.test(raw[i])) i += 1;
      if (i === start) return { ok: false, error: `Invalid empty class selector in "${raw}"` };
      compound.classes.push(raw.slice(start, i));
      continue;
    }
    if (ch === '[') {
      const endBracket = (() => {
        let p = i + 1;
        let q: '"' | "'" | null = null;
        while (p < n) {
          if (q) {
            if (raw[p] === '\\') {
              p += 2;
              continue;
            }
            if (raw[p] === q) q = null;
            p += 1;
            continue;
          }
          if (raw[p] === '"' || raw[p] === "'") {
            q = raw[p] as '"' | "'";
            p += 1;
            continue;
          }
          if (raw[p] === ']') return p;
          p += 1;
        }
        return -1;
      })();
      if (endBracket < 0) return { ok: false, error: `Unclosed '[' in CSS selector "${raw}"` };
      const inner = raw.slice(i + 1, endBracket).trim();
      const attrMatch = inner.match(
        /^([A-Za-z_][A-Za-z0-9_:-]*)\s*(?:(\^=|\$=|\*=|~=|!=|\|=|=)\s*(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\s\]]+))(?:\s+([iIsS]))?)?$/
      );
      if (!attrMatch || attrMatch[2] === '!=') {
        return { ok: false, error: `Unsupported attribute selector "[${inner}]"` };
      }
      const rawVal = attrMatch[3] ?? attrMatch[4] ?? attrMatch[5];
      compound.attrs.push({
        name: attrMatch[1].toLowerCase(),
        ...(attrMatch[2]
          ? {
              op: attrMatch[2] as CssAttrMatcher['op'],
              value: (rawVal ?? '').replace(/\\(["'\\])/g, '$1'),
              caseInsensitive: (attrMatch[6] || '').toLowerCase() === 'i',
            }
          : {}),
      });
      i = endBracket + 1;
      continue;
    }
    if (ch === ':') {
      i += 1;
      const start = i;
      while (i < n && /[A-Za-z-]/.test(raw[i])) i += 1;
      const pseudoName = raw.slice(start, i).toLowerCase();
      if (
        pseudoName === 'first-child' ||
        pseudoName === 'last-child' ||
        pseudoName === 'only-child' ||
        pseudoName === 'first-of-type' ||
        pseudoName === 'last-of-type'
      ) {
        compound.pseudos.push({ kind: pseudoName });
        continue;
      }
      if ((pseudoName === 'nth-child' || pseudoName === 'nth-of-type') && raw[i] === '(') {
        const closeParen = raw.indexOf(')', i + 1);
        if (closeParen < 0) return { ok: false, error: `Unclosed ':${pseudoName}(' in "${raw}"` };
        const argStr = raw.slice(i + 1, closeParen).trim();
        const nth = Number(argStr);
        if (!Number.isInteger(nth) || nth < 1) {
          return {
            ok: false,
            error: `Only positive integer indices are supported in :${pseudoName}(n), got "${argStr}"`,
          };
        }
        compound.pseudos.push({ kind: pseudoName, nth });
        i = closeParen + 1;
        continue;
      }
      return { ok: false, error: `Unsupported CSS pseudo-selector ":${pseudoName}" in "${raw}"` };
    }
    return { ok: false, error: `Unsupported token "${ch}" in CSS selector "${raw}"` };
  }

  if (
    !compound.tag &&
    !compound.id &&
    compound.classes.length === 0 &&
    compound.attrs.length === 0 &&
    compound.pseudos.length === 0
  ) {
    return { ok: false, error: 'Empty compound CSS selector' };
  }
  return { ok: true, compound };
}

function parseCssSelectorGroups(
  selectorText: string
): { ok: true; groups: CssSelectorStep[][] } | { ok: false; error: string } {
  const trimmed = selectorText.trim();
  if (!trimmed) {
    return { ok: false, error: 'CSS selector cannot be empty.' };
  }

  // Split top-level `,` outside `[...]` and `(...)`
  const rawGroups: string[] = [];
  let gStart = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === ',' && bracketDepth === 0 && parenDepth === 0) {
      rawGroups.push(trimmed.slice(gStart, i).trim());
      gStart = i + 1;
    }
  }
  rawGroups.push(trimmed.slice(gStart).trim());

  const groups: CssSelectorStep[][] = [];
  for (const groupStr of rawGroups) {
    if (!groupStr) return { ok: false, error: `Invalid empty selector group in "${selectorText}"` };
    const steps: CssSelectorStep[] = [];
    let i = 0;
    let nextComb: CssSelectorStep['combinator'] = 'root';

    while (i < groupStr.length) {
      while (i < groupStr.length && /\s/.test(groupStr[i])) i += 1;
      if (i >= groupStr.length) break;

      if (groupStr[i] === '>' || groupStr[i] === '+' || groupStr[i] === '~') {
        if (steps.length === 0) {
          return {
            ok: false,
            error: `Leading combinator "${groupStr[i]}" is not valid in selector "${selectorText}"`,
          };
        }
        nextComb = groupStr[i] as '>' | '+' | '~';
        i += 1;
        while (i < groupStr.length && /\s/.test(groupStr[i])) i += 1;
        if (i >= groupStr.length) {
          return {
            ok: false,
            error: `Trailing combinator "${nextComb}" in selector "${selectorText}"`,
          };
        }
      }

      // Read compound selector up to next top-level whitespace or combinator
      const compStart = i;
      let bDepth = 0;
      let pDepth = 0;
      let q: '"' | "'" | null = null;
      while (i < groupStr.length) {
        const ch = groupStr[i];
        if (q) {
          if (ch === '\\') {
            i += 2;
            continue;
          }
          if (ch === q) q = null;
          i += 1;
          continue;
        }
        if (ch === '"' || ch === "'") {
          q = ch;
          i += 1;
          continue;
        }
        if (ch === '[') bDepth += 1;
        else if (ch === ']') bDepth = Math.max(0, bDepth - 1);
        else if (ch === '(') pDepth += 1;
        else if (ch === ')') pDepth = Math.max(0, pDepth - 1);
        else if (
          bDepth === 0 &&
          pDepth === 0 &&
          (/\s/.test(ch) || ch === '>' || ch === '+' || ch === '~')
        ) {
          break;
        }
        i += 1;
      }
      const compStr = groupStr.slice(compStart, i);
      const parsedComp = parseSingleCompoundSelector(compStr);
      if (!parsedComp.ok) return parsedComp;
      steps.push({ combinator: nextComb, compound: parsedComp.compound });
      nextComb = ' ';
    }

    if (steps.length === 0) {
      return { ok: false, error: `Empty selector "${selectorText}"` };
    }
    groups.push(steps);
  }

  return { ok: true, groups };
}

function matchesCompoundSelector(
  node: HtmlElementSpanNode,
  compound: CssCompoundSelector,
  allNodes: HtmlElementSpanNode[]
): boolean {
  if (compound.tag && compound.tag !== '*' && node.tag !== compound.tag) {
    return false;
  }
  if (compound.id && node.id !== compound.id) {
    return false;
  }
  for (const cls of compound.classes) {
    if (!node.classes.has(cls)) return false;
  }
  for (const attr of compound.attrs) {
    if (!node.attrs.has(attr.name)) return false;
    if (!attr.op) continue;
    const rawActual = node.attrs.get(attr.name) ?? '';
    const actual = attr.caseInsensitive ? rawActual.toLowerCase() : rawActual;
    const expected = attr.caseInsensitive ? (attr.value ?? '').toLowerCase() : (attr.value ?? '');
    if (attr.op === '=' && actual !== expected) return false;
    if (attr.op === '^=' && (!expected || !actual.startsWith(expected))) return false;
    if (attr.op === '$=' && (!expected || !actual.endsWith(expected))) return false;
    if (attr.op === '*=' && (!expected || !actual.includes(expected))) return false;
    if (attr.op === '~=' && (!expected || !actual.split(/\s+/).includes(expected))) return false;
    if (attr.op === '|=' && actual !== expected && !actual.startsWith(`${expected}-`)) {
      return false;
    }
  }
  if (compound.pseudos.length > 0) {
    const siblings =
      node.parentIndex >= 0
        ? allNodes[node.parentIndex].childIndices
        : allNodes.filter((n) => n.parentIndex === -1).map((n) => n.index);
    const posInParent = siblings.indexOf(node.index);
    const sameTypeSiblings = siblings.filter((idx) => allNodes[idx].tag === node.tag);
    const posOfType = sameTypeSiblings.indexOf(node.index);
    for (const p of compound.pseudos) {
      if (p.kind === 'first-child' && posInParent !== 0) return false;
      if (p.kind === 'last-child' && posInParent !== siblings.length - 1) return false;
      if (p.kind === 'only-child' && siblings.length !== 1) return false;
      if (p.kind === 'first-of-type' && posOfType !== 0) return false;
      if (p.kind === 'last-of-type' && posOfType !== sameTypeSiblings.length - 1) return false;
      if (p.kind === 'nth-child' && posInParent + 1 !== p.nth) return false;
      if (p.kind === 'nth-of-type' && posOfType + 1 !== p.nth) return false;
    }
  }
  return true;
}

function matchesSelectorStepsAt(
  nodeIdx: number,
  stepIdx: number,
  steps: CssSelectorStep[],
  allNodes: HtmlElementSpanNode[]
): boolean {
  const node = allNodes[nodeIdx];
  const step = steps[stepIdx];
  if (!matchesCompoundSelector(node, step.compound, allNodes)) {
    return false;
  }
  if (stepIdx === 0) {
    return true;
  }
  const comb = step.combinator;
  if (comb === '>') {
    return (
      node.parentIndex >= 0 && matchesSelectorStepsAt(node.parentIndex, stepIdx - 1, steps, allNodes)
    );
  }
  if (comb === ' ') {
    let anc = node.parentIndex;
    while (anc >= 0) {
      if (matchesSelectorStepsAt(anc, stepIdx - 1, steps, allNodes)) return true;
      anc = allNodes[anc].parentIndex;
    }
    return false;
  }
  const siblings =
    node.parentIndex >= 0
      ? allNodes[node.parentIndex].childIndices
      : allNodes.filter((n) => n.parentIndex === -1).map((n) => n.index);
  const pos = siblings.indexOf(nodeIdx);
  if (comb === '+') {
    return pos > 0 && matchesSelectorStepsAt(siblings[pos - 1], stepIdx - 1, steps, allNodes);
  }
  if (comb === '~') {
    for (let s = pos - 1; s >= 0; s -= 1) {
      if (matchesSelectorStepsAt(siblings[s], stepIdx - 1, steps, allNodes)) return true;
    }
    return false;
  }
  return false;
}

export interface HtmlNodePatchOptions {
  dataOdId?: string;
  selector?: string;
  replace: string;
  replaceMode?: 'outer' | 'inner';
}

/**
 * Surgically replaces a single uniquely matched HTML element targeted by `data-od-id` or CSS `selector`
 * (`replaceMode: 'outer'` replaces `outerHTML`; `replaceMode: 'inner'` replaces `innerHTML`).
 */
export function applyHtmlNodePatch(
  source: string,
  opts: HtmlNodePatchOptions
): SearchReplacePatchResult {
  const replaceMode = opts.replaceMode || 'outer';
  const targetOdId = (opts.dataOdId || '').trim();
  const targetSelector = (opts.selector || '').trim();

  if (!targetOdId && !targetSelector) {
    return {
      ok: false,
      html: source,
      error: 'Node patch requires either dataOdId or selector.',
    };
  }

  const nodes = parseHtmlElementSpans(source);

  if (targetOdId) {
    const matched = nodes.filter((n) => n.attrs.get('data-od-id') === targetOdId);
    if (matched.length === 0) {
      return {
        ok: false,
        html: source,
        error: `No element found with data-od-id="${targetOdId}".`,
      };
    }
    if (matched.length > 1) {
      return {
        ok: false,
        html: source,
        error: `Found ${matched.length} elements sharing data-od-id="${targetOdId}" (must be unique); use a more specific CSS selector or search snippet.`,
      };
    }
    const target = matched[0];
    if (replaceMode === 'inner') {
      if (target.isVoid) {
        return {
          ok: false,
          html: source,
          error: `Cannot use replaceMode="inner" on void/self-closing element <${target.tag}>.`,
        };
      }
      return {
        ok: true,
        html: `${source.slice(0, target.openEnd)}${opts.replace}${source.slice(target.closeStart)}`,
        matchStrategy: 'data-od-id',
      };
    }
    return {
      ok: true,
      html: `${source.slice(0, target.openStart)}${opts.replace}${source.slice(target.closeEnd)}`,
      matchStrategy: 'data-od-id',
    };
  }

  const parsedSel = parseCssSelectorGroups(targetSelector);
  if (!parsedSel.ok) {
    return { ok: false, html: source, error: parsedSel.error };
  }

  const matchedIndices = new Set<number>();
  for (let idx = 0; idx < nodes.length; idx += 1) {
    for (const steps of parsedSel.groups) {
      if (matchesSelectorStepsAt(idx, steps.length - 1, steps, nodes)) {
        matchedIndices.add(idx);
        break;
      }
    }
  }

  if (matchedIndices.size === 0) {
    return {
      ok: false,
      html: source,
      error: `No element matched CSS selector "${targetSelector}".`,
    };
  }
  if (matchedIndices.size > 1) {
    return {
      ok: false,
      html: source,
      error: `CSS selector "${targetSelector}" matched ${matchedIndices.size} elements (must match uniquely); refine the selector or target by dataOdId.`,
    };
  }

  const target = nodes[Array.from(matchedIndices)[0]];
  if (replaceMode === 'inner') {
    if (target.isVoid) {
      return {
        ok: false,
        html: source,
        error: `Cannot use replaceMode="inner" on void/self-closing element <${target.tag}>.`,
      };
    }
    return {
      ok: true,
      html: `${source.slice(0, target.openEnd)}${opts.replace}${source.slice(target.closeStart)}`,
      matchStrategy: 'css-selector',
    };
  }
  return {
    ok: true,
    html: `${source.slice(0, target.openStart)}${opts.replace}${source.slice(target.closeEnd)}`,
    matchStrategy: 'css-selector',
  };
}

export interface HtmlPatchOperationItem {
  search?: string;
  replace?: string;
  dataOdId?: string;
  selector?: string;
  replaceMode?: 'outer' | 'inner';
}

export interface BatchHtmlPatchResult {
  ok: boolean;
  html: string;
  appliedCount: number;
  strategies: HtmlPatchMatchStrategy[];
  failedPatchIndex?: number;
  error?: string;
}

/**
 * Atomically applies one or more `patch_html` operations sequentially against `source`.
 * If any operation fails to match or is ambiguous, aborts immediately and returns the unmodified `source`.
 */
export function applyHtmlPatchOperations(
  source: string,
  operations: HtmlPatchOperationItem[]
): BatchHtmlPatchResult {
  if (!Array.isArray(operations) || operations.length === 0) {
    return {
      ok: false,
      html: source,
      appliedCount: 0,
      strategies: [],
      error:
        'patch_html requires search+replace, dataOdId+replace, selector+replace, or a non-empty patches[] array.',
    };
  }

  let working = source;
  const strategies: HtmlPatchMatchStrategy[] = [];

  for (let idx = 0; idx < operations.length; idx += 1) {
    const op = operations[idx];
    if (typeof op.replace !== 'string') {
      return {
        ok: false,
        html: source,
        appliedCount: 0,
        strategies: [],
        failedPatchIndex: idx,
        error: `Patch #${idx + 1} is missing required string "replace".`,
      };
    }

    const hasOdId = Boolean(op.dataOdId && op.dataOdId.trim());
    const hasSelector = Boolean(op.selector && op.selector.trim());
    const hasSearch = typeof op.search === 'string' && op.search.length > 0;

    let res: SearchReplacePatchResult;
    if (hasOdId || hasSelector) {
      res = applyHtmlNodePatch(working, {
        dataOdId: op.dataOdId,
        selector: op.selector,
        replace: op.replace,
        replaceMode: op.replaceMode,
      });
    } else if (hasSearch) {
      res = applySearchReplacePatch(working, op.search!, op.replace);
    } else {
      return {
        ok: false,
        html: source,
        appliedCount: 0,
        strategies: [],
        failedPatchIndex: idx,
        error: `Patch #${idx + 1} must specify "search", "dataOdId", or "selector".`,
      };
    }

    if (!res.ok) {
      const prefix = operations.length > 1 ? `Patch #${idx + 1} failed: ` : '';
      return {
        ok: false,
        html: source,
        appliedCount: 0,
        strategies: [],
        failedPatchIndex: idx,
        error: `${prefix}${res.error || 'Target snippet or element not found.'}`,
      };
    }

    working = res.html;
    if (res.matchStrategy) {
      strategies.push(res.matchStrategy);
    }
  }

  return {
    ok: true,
    html: working,
    appliedCount: operations.length,
    strategies,
  };
}
