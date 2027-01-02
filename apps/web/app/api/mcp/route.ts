import { NextResponse } from 'next/server';
import {
  checkRateLimit,
  executeSearchResourcesTool,
  loadAssetCatalog,
  loadDesignSystemBundle,
  pruneStaleProjectResourceLocks,
} from '@hidesign/agent-core';
import {
  authenticatePersonalAccessToken,
  createWorkspaceResource,
  extractPatFromRequestHeaders,
  getCasBlobBuffer,
  getProjectById,
  isProjectTrashed,
  listProjects,
  listWorkspaceBrandAssets,
  listWorkspaceBrandKits,
  listWorkspaceResources,
  ResourceActionError,
  updateProjectAtomic,
  updateWorkspaceResource,
  type AuthenticatedPatResult,
} from '@hidesign/db';
import { stampSourceIds } from '@hidesign/open-design-kit/edit-mode';
import {
  analyzePrototypeFlowGraph,
  buildSnapshotResourceLock,
  buildW3cDtcgTokensDocument,
  detectLicenseGuardWarnings,
  ensureEnglishExactCatalogLoaded,
  ensureSnapshotBeforeOverwrite,
  getArtifactVersionKey,
  hasWorkspacePermission,
  inferResourceFileExtension,
  normalizeProjectScreens,
  normalizeResourceLicenseType,
  normalizeScreenFilePath,
  rehydrateBrandAssetUrisInHtml,
  resolveActiveBranchName,
  resolveEntryScreenFilePath,
  resolveParentVersionId,
  resolveRequestUiLocale,
  resolveWorkspaceResourceByUri,
  summarizeResourceTechSpecs,
  tokenizeHtmlColorsAgainstTokensCss,
  translateUiText,
  WORKSPACE_RESOURCE_KINDS,
  type ArtifactVersionRecord,
  type DesignSystemLinkedResources,
  type ProjectRecord,
  type ResourceLicenseType,
  type UiLocale,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import { localizeRequestError } from '../../../src/lib/authz';
import {
  publishCollabCommentUpdate,
  publishCollabProjectUpdate,
  publishWorkspaceResourcesUpdated,
} from '../../../src/lib/collabHub';
import {
  buildEngineeringAssetExportPlan,
  loadResolvedProjectResourceClosure,
} from '../../../src/lib/resourceExportCompiler';
import {
  API_BODY_LIMIT_IMPORT_BYTES,
  readJsonBodyWithLimit,
} from '../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

const MCP_PROTOCOL_VERSION = '2025-03-26';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-HiDesign-PAT, X-HiDesign-Locale, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
  'Cache-Control': 'no-store',
};

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

function rpcOk(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

function extractDomOutline(stampedHtml: string): Array<{
  odId: string;
  tagName: string;
  id?: string;
  className?: string;
  navTarget?: string;
  stateView?: string;
  textPreview?: string;
}> {
  const cleaned = stampedHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, '');
  const outline: Array<{
    odId: string;
    tagName: string;
    id?: string;
    className?: string;
    navTarget?: string;
    stateView?: string;
    textPreview?: string;
  }> = [];
  const tagRe = /<([a-zA-Z][a-zA-Z0-9:-]*)(\s(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(cleaned)) !== null && outline.length < 250) {
    const tagName = m[1].toLowerCase();
    const attrs = m[2] || '';
    const attrMap = new Map<string, string>();
    const attrScanRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrScanRe.exec(attrs)) !== null) {
      attrMap.set(am[1]!.toLowerCase(), (am[2] ?? am[3] ?? am[4] ?? '').trim());
    }
    const odId = attrMap.get('data-od-id');
    if (!odId) continue;
    const readAttr = (name: string): string | undefined => attrMap.get(name.toLowerCase()) || undefined;
    const afterIdx = tagRe.lastIndex;
    const nextTagIdx = cleaned.indexOf('<', afterIdx);
    const rawDirectText =
      nextTagIdx > afterIdx
        ? cleaned.slice(afterIdx, nextTagIdx).replace(/\s+/g, ' ').trim().slice(0, 80)
        : '';
    outline.push({
      odId,
      tagName,
      ...(readAttr('id') ? { id: readAttr('id') } : {}),
      ...(readAttr('class') ? { className: readAttr('class') } : {}),
      ...(readAttr('data-nav-target') ? { navTarget: readAttr('data-nav-target') } : {}),
      ...(readAttr('data-state-view') ? { stateView: readAttr('data-state-view') } : {}),
      ...(rawDirectText ? { textPreview: rawDirectText } : {}),
    });
  }
  return outline;
}

function splitMcpCssDeclarations(rawStyle: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let parenDepth = 0;
  for (let i = 0; i < rawStyle.length; i += 1) {
    const ch = rawStyle[i]!;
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
    if (ch === '/' && rawStyle[i + 1] === '*') {
      const endComment = rawStyle.indexOf('*/', i + 2);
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

function isDangerousUriValue(rawVal: string): boolean {
  const decoded = rawVal
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) =>
      String.fromCodePoint(Math.min(0x10ffff, parseInt(hex, 16) || 0))
    )
    .replace(/&#([0-9]+);?/g, (_m, dec: string) =>
      String.fromCodePoint(Math.min(0x10ffff, parseInt(dec, 10) || 0))
    )
    .replace(/&colon;/gi, ':')
    .replace(/&tab;|&newline;/gi, '')
    .replace(/[\0-\x20]+/g, '')
    .toLowerCase();
  return (
    decoded.startsWith('javascript:') ||
    decoded.startsWith('vbscript:') ||
    decoded.startsWith('data:text/html')
  );
}

/**
 * Pure-Node server-safe element patcher by `data-od-id` supporting `set-text`, `set-style`,
 * `set-attribute`, `remove-attribute`, and `insert-html` (`before` | `after` | `inside`)
 * without requiring browser `DOMParser`.
 */
function applyServerElementPatchByOdId(
  rawHtml: string,
  input: {
    odId: string;
    text?: string;
    styles?: Record<string, string>;
    attributes?: Record<string, string | null>;
    insertHtml?: { position: 'before' | 'after' | 'inside'; html: string };
  }
): { ok: true; html: string } | { ok: false; error: string } {
  const stamped = stampSourceIds(rawHtml);
  const targetOdId = (input.odId || '').trim();
  if (!targetOdId) {
    return { ok: false, error: 'Missing target data-od-id' };
  }

  const readParsedAttr = (rawAttrs: string, targetNameLower: string): string | null => {
    const attrScanRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrScanRe.exec(rawAttrs)) !== null) {
      if (am[1]!.toLowerCase() === targetNameLower) {
        return am[2] ?? am[3] ?? am[4] ?? '';
      }
    }
    return null;
  };

  const openTokenRe =
    /<!--[\s\S]*?-->|<script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/script\s*>|<style\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/style\s*>|<([a-zA-Z][a-zA-Z0-9:-]*)(\s(?:[^>"']|"[^"]*"|'[^']*')*)?\s*(\/?)>/gi;
  let openMatch: {
    full: string;
    tagName: string;
    attrPart: string;
    selfClose: string;
    index: number;
  } | null = null;
  let tm: RegExpExecArray | null;
  while ((tm = openTokenRe.exec(stamped)) !== null) {
    if (!tm[1]) continue;
    const attrs = tm[2] || '';
    if ((readParsedAttr(attrs, 'data-od-id') || '').trim() === targetOdId) {
      openMatch = {
        full: tm[0],
        tagName: tm[1],
        attrPart: attrs,
        selfClose: tm[3] || '',
        index: tm.index,
      };
      break;
    }
  }
  if (!openMatch) {
    return { ok: false, error: `Element data-od-id="${targetOdId}" not found in screen HTML` };
  }

  const fullOpenTag = openMatch.full;
  const tagName = openMatch.tagName;
  const tagLower = tagName.toLowerCase();
  let attrPart = openMatch.attrPart;
  const selfClose = openMatch.selfClose;
  const openStart = openMatch.index;
  const openEnd = openStart + fullOpenTag.length;

  const voidTags = new Set([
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
    'source',
    'track',
    'wbr',
  ]);
  const isVoid = selfClose === '/' || voidTags.has(tagLower);

  // Locate matching closing tag if non-void (quote-, comment/script/style-, and HTML5 optional-end-tag-aware)
  let closeStart = openEnd;
  let closeEnd = openEnd;
  let synthesizedCloseTag = '';
  let implicitInnerClosers = '';
  if (!isVoid) {
    const optionalEndTags = new Set([
      'p',
      'li',
      'dt',
      'dd',
      'option',
      'thead',
      'tbody',
      'tfoot',
      'tr',
      'td',
      'th',
    ]);
    const pAutoCloseOpenTags = new Set([
      'address',
      'article',
      'aside',
      'blockquote',
      'details',
      'div',
      'dl',
      'fieldset',
      'figcaption',
      'figure',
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
    const tagScanRe =
      /<!--[\s\S]*?-->|<script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/script\s*>|<style\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/style\s*>|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)\b(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?\s*(\/?)>/gi;
    tagScanRe.lastIndex = openEnd;
    const stack: string[] = [tagLower];
    let foundClose = false;
    let sm: RegExpExecArray | null;
    while ((sm = tagScanRe.exec(stamped)) !== null) {
      if (!sm[2]) continue;
      const isClosing = sm[1] === '/';
      const scannedLower = sm[2].toLowerCase();
      const isSelf = sm[3] === '/' || voidTags.has(scannedLower);

      if (!isClosing) {
        const topOpen = stack[stack.length - 1]!;
        if (
          optionalEndTags.has(topOpen) &&
          (scannedLower === topOpen ||
            (topOpen === 'p' && pAutoCloseOpenTags.has(scannedLower)))
        ) {
          if (stack.length === 1) {
            closeStart = sm.index;
            closeEnd = sm.index;
            synthesizedCloseTag = `</${tagName}>`;
            foundClose = true;
            break;
          }
          stack.pop();
        }
        if (!isSelf) {
          stack.push(scannedLower);
        }
        continue;
      }

      if (scannedLower === stack[stack.length - 1]) {
        stack.pop();
        if (stack.length === 0) {
          closeStart = sm.index;
          closeEnd = sm.index + sm[0].length;
          foundClose = true;
          break;
        }
      } else if (stack.length === 1 && optionalEndTags.has(tagLower)) {
        // Parent/ancestor closed before an optional-end tag (e.g. `<p>OldText</div>`)
        closeStart = sm.index;
        closeEnd = sm.index;
        synthesizedCloseTag = `</${tagName}>`;
        foundClose = true;
        break;
      } else {
        const innerMatchIdx = stack.lastIndexOf(scannedLower);
        if (innerMatchIdx === 0) {
          if (stack.length > 1) {
            implicitInnerClosers = stack
              .slice(1)
              .filter((t) => optionalEndTags.has(t))
              .reverse()
              .map((t) => `</${t}>`)
              .join('');
          }
          closeStart = sm.index;
          closeEnd = sm.index + sm[0].length;
          foundClose = true;
          break;
        }
        if (innerMatchIdx > 0) {
          stack.length = innerMatchIdx;
        }
      }
    }
    if (!foundClose) {
      return {
        ok: false,
        error: `Malformed HTML: unclosed <${tagLower}> element for data-od-id="${targetOdId}"`,
      };
    }
  }

  const setOrRemoveAttr = (attrsStr: string, attrName: string, val: string | null): string => {
    const targetLower = attrName.toLowerCase();
    const stripped = attrsStr.replace(
      /(\s+)([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g,
      (fullAttr, _ws: string, existingName: string) =>
        existingName.toLowerCase() === targetLower ? '' : fullAttr
    );
    if (val === null) return stripped;
    const safeVal = String(val).replace(/"/g, '&quot;');
    return `${stripped} ${attrName}="${safeVal}"`;
  };

  if (input.styles && typeof input.styles === 'object') {
    const curStyleRaw = readParsedAttr(attrPart, 'style') ?? '';
    const styleMap = new Map<string, string>();
    for (const seg of splitMcpCssDeclarations(curStyleRaw)) {
      const colonIdx = seg.indexOf(':');
      if (colonIdx > 0) {
        const k = seg.slice(0, colonIdx).trim();
        const v = seg.slice(colonIdx + 1).trim();
        if (k && v) styleMap.set(k, v);
      }
    }
    for (const [rawKey, rawVal] of Object.entries(input.styles)) {
      const kebab = rawKey.startsWith('--')
        ? rawKey
        : rawKey.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
      const trimmedVal = String(rawVal ?? '').trim();
      if (!trimmedVal) styleMap.delete(kebab);
      else styleMap.set(kebab, trimmedVal);
    }
    const nextStyle = Array.from(styleMap.entries())
      .map(([k, v]) => `${k}: ${v}`)
      .join('; ');
    attrPart = setOrRemoveAttr(attrPart, 'style', nextStyle || null);
  }

  if (input.attributes && typeof input.attributes === 'object') {
    const uriAttrs = new Set(['href', 'xlink:href', 'src', 'action', 'formaction']);
    for (const [attrName, attrVal] of Object.entries(input.attributes)) {
      const cleanName = attrName.trim();
      const lowerName = cleanName.toLowerCase();
      if (
        !cleanName ||
        /^on[a-z]/i.test(cleanName) ||
        lowerName === 'data-od-id' ||
        lowerName === 'srcdoc'
      ) {
        continue;
      }
      if (
        attrVal !== null &&
        attrVal !== undefined &&
        uriAttrs.has(lowerName) &&
        isDangerousUriValue(String(attrVal))
      ) {
        continue;
      }
      attrPart = setOrRemoveAttr(
        attrPart,
        cleanName,
        attrVal === null || attrVal === undefined ? null : String(attrVal)
      );
    }
  }

  const rebuiltOpenTag = `<${tagName}${attrPart}${selfClose ? ' /' : ''}>`;
  let innerContent = !isVoid ? stamped.slice(openEnd, closeStart) : '';
  const closeTagStr = !isVoid ? synthesizedCloseTag || stamped.slice(closeStart, closeEnd) : '';

  if (typeof input.text === 'string') {
    if (isVoid) {
      return { ok: false, error: `Void element <${tagLower}> cannot contain text content` };
    }
    const escapedText = input.text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    innerContent = escapedText;
  }

  let prefix = stamped.slice(0, openStart);
  let suffix = stamped.slice(closeEnd);

  if (input.insertHtml && typeof input.insertHtml.html === 'string') {
    const cleanInsert = input.insertHtml.html
      .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
      .replace(/<\/?script\b[^>]*\/?>/gi, '')
      .replace(/<iframe\b[\s\S]*?<\/iframe\s*>/gi, '')
      .replace(/<\/?iframe\b[^>]*\/?>/gi, '')
      .replace(/<object\b[\s\S]*?<\/object\s*>/gi, '')
      .replace(/<\/?object\b[^>]*\/?>/gi, '')
      .replace(/<embed\b[^>]*\/?>/gi, '')
      .replace(
        /(\s+|\/|["'])(?:on[a-z0-9_-]+|srcdoc)\s*=\s*(?:"[^"]*"|'[^']*'|(?:[^\s/>]|\/(?!\s*>))+)/gi,
        (_m, lead: string) => (lead === '"' || lead === "'" ? lead : ' ')
      )
      .replace(
        /(\s+|\/|["'])((?:xlink:)?href|src|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|((?:[^\s/>]|\/(?!\s*>))+))/gi,
        (fullAttr, lead: string, _name: string, dq?: string, sq?: string, uq?: string) => {
          const val = dq ?? sq ?? uq ?? '';
          if (isDangerousUriValue(val)) {
            return lead === '"' || lead === "'" ? lead : ' ';
          }
          return fullAttr;
        }
      )
      .trim();
    if (cleanInsert) {
      if (input.insertHtml.position === 'before') {
        prefix = `${prefix}${cleanInsert}\n`;
      } else if (input.insertHtml.position === 'after') {
        suffix = `\n${cleanInsert}${suffix}`;
      } else if (input.insertHtml.position === 'inside') {
        if (isVoid) {
          return { ok: false, error: `Void element <${tagLower}> does not support inside insertion` };
        }
        const closedInner = typeof input.text === 'string' ? innerContent : `${innerContent}${implicitInnerClosers}`;
        innerContent = `${closedInner}\n${cleanInsert}`;
      }
    }
  }

  const mergedHtml = stampSourceIds(
    isVoid
      ? `${prefix}${rebuiltOpenTag}${suffix}`
      : `${prefix}${rebuiltOpenTag}${innerContent}${closeTagStr}${suffix}`
  );
  return { ok: true, html: mergedHtml };
}

const MCP_TOOLS = [
  {
    name: 'list_projects',
    description:
      'List all active (non-trashed) HiDesign projects in the authenticated workspace with lifecycle status, screens, and open feedback counts.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_project_handoff',
    description:
      'Read complete product & frontend handoff specification for a project: brief, active direction, screens, navigation flow graph, broken links, unresolved canvas comments, and open design critiques.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'HiDesign project ID' },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_design_tokens',
    description:
      'Read the active Design System tokens.css, DESIGN.md specification, and W3C DTCG 2025.10 (.tokens.json) document for a project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'HiDesign project ID' },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_screen_dom',
    description:
      'Read the live HTML source (stamped with stable data-od-id locators) and DOM element outline for a specific prototype screen.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'HiDesign project ID' },
        filePath: {
          type: 'string',
          description: 'Screen HTML file path (e.g. "index.html", defaults to entry screen)',
        },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_screen_html',
    description:
      'Write updated HTML source back to a prototype screen (requires PAT "write" scope). Automatically creates a pre-overwrite Version Tree backup and live-syncs connected browser studios.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'HiDesign project ID' },
        filePath: { type: 'string', description: 'Target screen HTML file path (e.g. "index.html")' },
        html: { type: 'string', description: 'Complete HTML5 document source for the screen' },
        title: { type: 'string', description: 'Optional display title if creating a new screen' },
        summary: { type: 'string', description: 'Optional version snapshot commit summary' },
      },
      required: ['projectId', 'filePath', 'html'],
      additionalProperties: false,
    },
  },
  {
    name: 'patch_screen_element',
    description:
      'Patch a specific DOM element by its data-od-id locator (text, inline styles, attributes, or insertHtml) without rewriting the full file (requires PAT "write" scope).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'HiDesign project ID' },
        filePath: { type: 'string', description: 'Target screen HTML file path (defaults to entry screen)' },
        odId: { type: 'string', description: 'Target element data-od-id attribute value' },
        text: { type: 'string', description: 'Optional replacement inner text' },
        styles: {
          type: 'object',
          description: 'Optional CSS style properties to set or clear (empty string removes)',
          additionalProperties: { type: 'string' },
        },
        attributes: {
          type: 'object',
          description: 'Optional HTML attributes to set or remove (null removes)',
          additionalProperties: { type: ['string', 'null'] },
        },
        insertHtml: {
          type: 'object',
          properties: {
            position: { type: 'string', enum: ['before', 'after', 'inside'] },
            html: { type: 'string' },
          },
          required: ['position', 'html'],
        },
        summary: { type: 'string', description: 'Optional version snapshot summary' },
      },
      required: ['projectId', 'odId'],
      additionalProperties: false,
    },
  },
  {
    name: 'resolve_review_feedback',
    description:
      'Mark canvas review comments and/or design review critique items as resolved after addressing them in code (requires PAT "write" scope).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'HiDesign project ID' },
        commentIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Canvas comment IDs to mark resolved',
        },
        critiqueIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Design critique item IDs to mark resolved',
        },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_project_resources',
    description:
      'Read the Minimal Reference Closure Asset BOM for a project (exact fonts, dual-polarity SVG logos, SVG icon packs, images/spritesheets, datasets, components, recommended public/assets/* & src/data/* paths, and license warnings), or pass includeWorkspaceCatalog=true (or omit projectId) to search all unmounted Workspace Design Resources and Brand Kits by keyword/category/polarity.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'HiDesign project ID (omit or combine with includeWorkspaceCatalog=true to search the entire workspace resource library)',
        },
        includeWorkspaceCatalog: {
          type: 'boolean',
          description: 'Set true to also search and return all available Workspace Design Resources and Brand Kits',
        },
        query: {
          type: 'string',
          description: 'Optional keyword matching resource name, res:// URI, font family, dataset columns, or glossary terms',
        },
        kind: {
          type: 'string',
          enum: [...WORKSPACE_RESOURCE_KINDS],
          description: 'Optional resource category filter',
        },
        officialLocked: {
          type: 'boolean',
          description: 'Optional filter for official locked brand assets',
        },
        polarity: {
          type: 'string',
          enum: ['light', 'dark', 'dual'],
          description: 'Pass "dual" to filter vector logos with paired light/dark variants',
        },
        limit: {
          type: 'number',
          description: 'Maximum workspace catalog items to return (1-40, default 20)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'pull_resource_asset',
    description:
      'Pull a workspace or project design resource directly into your engineering IDE workspace: returns sanitized <svg> markup for vectors/icons, UTF-8 JSON/HTML/Markdown for datasets/components/skills, or Base64 bytes + recommended public/assets/* path for .woff2 fonts, images, and audio.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: {
          type: 'string',
          description: 'Resource URI (e.g. "res://font/brand-sans", "res://vector/brand-logo", "res://icon/shop/cart", "res://dataset/products") or resource ID',
        },
        projectId: {
          type: 'string',
          description: 'Optional project ID to include project-scoped temporary L1 assets and honor active resourceLock',
        },
        variant: {
          type: 'string',
          enum: ['light', 'dark'],
          description: 'Optional variant ("dark" pulls the paired dark-background SVG logo variant if available)',
        },
      },
      required: ['uri'],
      additionalProperties: false,
    },
  },
  {
    name: 'push_workspace_component',
    description:
      'Push a production HTML/CSS/JS UI component (auto-tokenized to CSS variables), sanitized SVG logo (with optional darkVariantSvg), SVG icon-pack sprite, or structured text design resource (dataset JSON/CSV, glossary, skill, checklist, motion Canvas/Lottie, template, or stencil) from your codebase into the HiDesign Workspace Resource Library (requires PAT "write" scope).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Human-readable component or design resource name' },
        slugHint: { type: 'string', description: 'Optional canonical kebab-case slug (updates existing resource of same kind+slug+scope if present)' },
        kind: {
          type: 'string',
          enum: [
            'component',
            'vector',
            'icon-pack',
            'dataset',
            'glossary',
            'skill',
            'checklist',
            'motion',
            'template',
            'stencil',
          ],
          description: 'Resource kind to publish (defaults to "component")',
        },
        content: {
          type: 'string',
          description: 'Component HTML/CSS/JS, SVG markup, JSON/CSV dataset, Markdown glossary/skill/checklist, Lottie/Canvas motion, or template/stencil payload',
        },
        format: {
          type: 'string',
          enum: ['json', 'csv', 'markdown', 'svg', 'html', 'javascript'],
          description: 'Optional format hint (e.g. "csv" vs "json" for dataset)',
        },
        darkVariantSvg: {
          type: 'string',
          description: 'Optional paired dark-background SVG markup when kind is "vector"',
        },
        designSystemSlug: {
          type: 'string',
          description: 'Optional design system slug to tokenize hardcoded hex colors against when kind is "component"',
        },
        autoTokenizeColors: {
          type: 'boolean',
          description: 'Automatically map matching hex colors to var(--bg/--surface/--fg/--accent) tokens (default true)',
        },
        scope: {
          type: 'string',
          enum: ['workspace', 'project'],
          description: 'Resource scope: "workspace" (default L2 shared) or "project" (L1 project-scoped when projectId is set)',
        },
        projectId: {
          type: 'string',
          description: 'Optional project ID when scope="project" or when bindToProject=true',
        },
        bindToProject: {
          type: 'boolean',
          description: 'When true and projectId is provided, binds the pushed resource onto that project and pins its SHA-256 in resourceLock',
        },
        officialLocked: {
          type: 'boolean',
          description: 'Optional official brand lock flag (workspace owner/admin only)',
        },
        licenseType: {
          type: 'string',
          enum: ['open-commercial', 'enterprise-licensed', 'internal-demo'],
        },
      },
      required: ['name', 'content'],
      additionalProperties: false,
    },
  },
];

function assertWriteAuthorized(
  auth: AuthenticatedPatResult,
  locale: UiLocale
): string | null {
  if (!auth.scopes.includes('write')) {
    return locale === 'en'
      ? 'This Personal Access Token only has "read" scope. Create a token with "write" scope to modify projects.'
      : '当前个人访问令牌仅具备只读（read）权限，请使用包含写入（write）权限的令牌执行修改。';
  }
  if (
    !hasWorkspacePermission(auth.user.role, 'project:write', {
      isWorkspaceOwner: auth.user.isWorkspaceOwner,
    })
  ) {
    return locale === 'en'
      ? 'Your workspace role is read-only (Viewer) and cannot modify projects.'
      : '您的空间角色为只读（查看者），无权修改项目内容。';
  }
  return null;
}

function buildScreenUpdateWithBackupState(opts: {
  existing: ProjectRecord;
  filePath: string;
  nextHtml: string;
  title?: string;
  summaryLabel: string;
  auth: AuthenticatedPatResult;
  locale: UiLocale;
  workspaceResources?: readonly WorkspaceResourceRecord[];
  workspaceBrandKits?: readonly WorkspaceBrandKitRecord[];
  designSystemLinkedResources?: DesignSystemLinkedResources;
}): ProjectRecord {
  const normalized: ProjectRecord = normalizeProjectScreens(opts.existing);
  const safeFp = normalizeScreenFilePath(opts.filePath) || 'index.html';
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const actorInfo = {
    userId: opts.auth.user.id,
    userName: opts.auth.user.name,
    role: opts.auth.user.role,
  };
  const versionCreatorFields = {
    createdByUserId: opts.auth.user.id,
    createdByName: opts.auth.user.name,
    createdByRole: opts.auth.user.role,
  };

  const prevVerLen = (normalized.versions || []).length;
  const backedUpVersions =
    safeFp in normalized.files
      ? ensureSnapshotBeforeOverwrite(
          normalized,
          { kind: 'prototype_html', filePath: safeFp },
          nowIso,
          actorInfo,
          opts.locale
        )
      : [...(normalized.versions || [])];

  const poolResources = opts.workspaceResources || [];
  const poolBrandKits = opts.workspaceBrandKits || [];
  if (backedUpVersions.length > prevVerLen && poolResources.length > 0) {
    const backupSnap = backedUpVersions[backedUpVersions.length - 1];
    if (backupSnap && !backupSnap.resourceLock) {
      const backupLock = buildSnapshotResourceLock(
        backupSnap.content,
        poolResources,
        normalized.resourceLock
      );
      if (backupLock) backupSnap.resourceLock = backupLock;
    }
  }

  const newSnapLock =
    poolResources.length > 0
      ? buildSnapshotResourceLock(opts.nextHtml, poolResources, normalized.resourceLock)
      : undefined;

  const verId = `ver-mcp-${now}-${Math.random().toString(36).slice(2, 6)}`;
  const branchName = resolveActiveBranchName(normalized, 'prototype_html', safeFp, 'main');
  const tempForParent: ProjectRecord = {
    ...normalized,
    versions: backedUpVersions,
  };
  const newSnap: ArtifactVersionRecord = {
    id: verId,
    projectId: normalized.id,
    parentVersionId: resolveParentVersionId(tempForParent, 'prototype_html', safeFp),
    branchName,
    stage: 'prototype',
    kind: 'prototype_html',
    filePath: safeFp,
    label: opts.summaryLabel,
    content: opts.nextHtml,
    ...(newSnapLock ? { resourceLock: newSnapLock } : {}),
    createdAt: nowIso,
    ...versionCreatorFields,
  };

  const nextFiles = {
    ...normalized.files,
    [safeFp]: opts.nextHtml,
  };
  const hasScreenSpec = normalized.productGraph.screens.some((s) => s.filePath === safeFp);
  const nextScreens = hasScreenSpec
    ? normalized.productGraph.screens
    : [
        ...normalized.productGraph.screens,
        {
          id: `scr-mcp-${now.toString(36)}`,
          code: String(normalized.productGraph.screens.length + 1).padStart(2, '0'),
          title: (opts.title || safeFp.replace(/\.html$/i, '') || 'Screen').trim(),
          filePath: safeFp,
          route: `/${safeFp.replace(/\.html$/i, '')}`,
          purpose: '',
        },
      ];

  const mergedProject = normalizeProjectScreens({
    ...normalized,
    files: nextFiles,
    ...(newSnapLock
      ? {
          resourceLock: {
            ...(normalized.resourceLock || {}),
            ...newSnapLock,
          },
        }
      : {}),
    productGraph: {
      ...normalized.productGraph,
      screens: nextScreens,
    },
    versions: [...backedUpVersions, newSnap],
    activeVersionByKey: {
      ...(normalized.activeVersionByKey || {}),
      [getArtifactVersionKey('prototype_html', safeFp)]: verId,
    },
  });

  if (poolResources.length > 0 || poolBrandKits.length > 0) {
    pruneStaleProjectResourceLocks(
      mergedProject,
      poolResources,
      poolBrandKits,
      opts.designSystemLinkedResources
    );
  }

  return mergedProject;
}

function extractLinkedResourcesFromDsBundle(ds: {
  isCustom?: boolean;
  manifestJson?: string;
}): DesignSystemLinkedResources | undefined {
  if (!ds.isCustom || !ds.manifestJson) return undefined;
  try {
    const parsed = JSON.parse(ds.manifestJson) as {
      linkedResources?: DesignSystemLinkedResources;
    };
    return parsed.linkedResources;
  } catch {
    return undefined;
  }
}

async function persistScreenUpdateAtomic(opts: {
  projectId: string;
  filePath: string;
  nextHtml: string;
  title?: string;
  summaryLabel: string;
  auth: AuthenticatedPatResult;
  locale: UiLocale;
}): Promise<ProjectRecord | null> {
  const [workspaceResources, workspaceBrandKits, assetCatalog] = await Promise.all([
    listWorkspaceResources({
      workspaceId: opts.auth.user.workspaceId,
      projectId: opts.projectId,
    }).catch(() => [] as WorkspaceResourceRecord[]),
    listWorkspaceBrandKits(opts.auth.user.workspaceId).catch(
      () => [] as WorkspaceBrandKitRecord[]
    ),
    loadAssetCatalog(opts.auth.user.workspaceId).catch(() => null),
  ]);

  let trashedRejected = false;
  const saved = await updateProjectAtomic(
    opts.projectId,
    opts.auth.user.workspaceId,
    (existing) => {
      if (isProjectTrashed(existing)) {
        trashedRejected = true;
        return existing;
      }
      const activeDsLinkedResources = assetCatalog?.designSystems.find(
        (d) => d.slug === existing.productGraph.designSystemSlug
      )?.linkedResources;
      return buildScreenUpdateWithBackupState({
        existing,
        filePath: opts.filePath,
        nextHtml: opts.nextHtml,
        title: opts.title,
        summaryLabel: opts.summaryLabel,
        auth: opts.auth,
        locale: opts.locale,
        workspaceResources,
        workspaceBrandKits,
        designSystemLinkedResources: activeDsLinkedResources,
      });
    }
  );
  if (!saved || trashedRejected) return null;

  publishCollabProjectUpdate({
    workspaceId: saved.workspaceId || opts.auth.user.workspaceId,
    projectId: saved.id,
    senderUserId: opts.auth.user.id,
    senderUserName: opts.auth.user.name,
    updatedAt: saved.updatedAt,
    changedKeys: ['files', 'productGraph', 'resourceLock', 'versions', 'activeVersionByKey'],
    project: saved,
  });

  return saved;
}

async function handleMcpRpcRequest(
  rpc: JsonRpcRequest,
  auth: AuthenticatedPatResult,
  locale: UiLocale
): Promise<JsonRpcResponse | null> {
  const isNotification = rpc.id === undefined;
  const id = rpc.id ?? null;
  const method = typeof rpc.method === 'string' ? rpc.method.trim() : '';

  if (rpc.jsonrpc !== '2.0' || !method) {
    return rpcError(id, -32600, 'Invalid JSON-RPC 2.0 request');
  }

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return isNotification ? null : rpcOk(id, {});
  }

  if (method === 'ping') {
    return rpcOk(id, {});
  }

  if (method === 'initialize') {
    return rpcOk(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
      },
      serverInfo: {
        name: 'hidesign-mcp-handoff',
        version: '0.3.1',
      },
      instructions:
        'HiDesign Live MCP Handoff Server. Use list_projects, get_project_handoff, get_design_tokens, and get_screen_dom to inspect specs/tokens/DOM; use update_screen_html, patch_screen_element, and resolve_review_feedback to sync updates back to HiDesign.',
    });
  }

  if (method === 'resources/list') {
    const projects = await listProjects(auth.user.workspaceId);
    const resources = [
      {
        uri: 'hidesign://projects',
        name: 'Workspace Projects',
        mimeType: 'application/json',
        description: 'All active projects in the authenticated HiDesign workspace',
      },
      {
        uri: 'hidesign://resources',
        name: 'Workspace Design Resource Library & Brand Kits',
        mimeType: 'application/json',
        description: 'All shared workspace fonts, dual-polarity SVG logos, icon packs, components, datasets, glossaries, skills, checklists, and Brand Kits',
      },
      ...projects.slice(0, 40).flatMap((p) => [
        {
          uri: `hidesign://project/${p.id}/handoff`,
          name: `${p.name} — Handoff Spec`,
          mimeType: 'application/json',
          description: `Product brief, screens, flow graph, and open comments/critiques for ${p.name}`,
        },
        {
          uri: `hidesign://project/${p.id}/tokens`,
          name: `${p.name} — Design Tokens (W3C DTCG)`,
          mimeType: 'application/design-tokens+json',
          description: `W3C DTCG 2025.10 tokens for ${p.name}`,
        },
        {
          uri: `hidesign://project/${p.id}/resources`,
          name: `${p.name} — Design Resource Closure (Asset BOM)`,
          mimeType: 'application/json',
          description: `Minimal-closure fonts, dual-polarity vectors, icons, datasets, and license metadata for ${p.name}`,
        },
      ]),
    ];
    return rpcOk(id, { resources });
  }

  if (method === 'resources/read') {
    const uri = typeof rpc.params?.uri === 'string' ? rpc.params.uri.trim() : '';
    if (uri === 'hidesign://projects') {
      const projects = await listProjects(auth.user.workspaceId);
      const summary = projects.map((p) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        lifecycleStatus: p.lifecycleStatus || 'draft',
        designSystemSlug: p.productGraph.designSystemSlug,
        screenCount: p.productGraph.screens.length,
        updatedAt: p.updatedAt,
      }));
      return rpcOk(id, {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(summary, null, 2),
          },
        ],
      });
    }

    if (uri === 'hidesign://resources') {
      const [allResources, brandKits] = await Promise.all([
        listWorkspaceResources({ workspaceId: auth.user.workspaceId }),
        listWorkspaceBrandKits(auth.user.workspaceId),
      ]);
      const catalogPayload = {
        workspaceId: auth.user.workspaceId,
        brandKits: brandKits
          .filter((k) => !k.deprecated)
          .map((k) => ({
            id: k.id,
            slug: k.slug,
            name: k.name,
            designSystemSlug: k.designSystemSlug || null,
            officialLocked: Boolean(k.officialLocked),
            isDefault: Boolean(k.isDefault),
            resourceUris: k.resourceUris,
          })),
        resources: allResources
          .filter((r) => !r.deprecated && !r.projectId)
          .map((r) => ({
            id: r.id,
            kind: r.kind,
            name: r.name,
            slug: r.slug,
            uri: r.uri,
            sha256: r.sha256,
            officialLocked: Boolean(r.officialLocked),
            licenseType: r.licenseType,
            specs: summarizeResourceTechSpecs(r, locale),
          })),
      };
      return rpcOk(id, {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(catalogPayload, null, 2),
          },
        ],
      });
    }

    const projMatch = /^hidesign:\/\/project\/([^/]+)\/(handoff|tokens|resources|screen\/(.+))$/.exec(uri);
    if (!projMatch) {
      return rpcError(id, -32602, `Unknown resource URI: ${uri}`);
    }
    const [, projId, subKind, screenFp] = projMatch;
    const rawProj = await getProjectById(projId, auth.user.workspaceId);
    if (!rawProj) {
      return rpcError(id, -32004, `Project not found: ${projId}`);
    }
    const proj = normalizeProjectScreens(rawProj);

    if (subKind === 'tokens') {
      const ds = await loadDesignSystemBundle(proj.productGraph.designSystemSlug, proj.workspaceId);
      const dtcg = buildW3cDtcgTokensDocument({
        tokensCss: ds.tokensCss,
        designSystemSlug: proj.productGraph.designSystemSlug,
        tweaks: proj.productGraph.tweaks,
      });
      return rpcOk(id, {
        contents: [
          {
            uri,
            mimeType: 'application/design-tokens+json',
            text: JSON.stringify(dtcg, null, 2),
          },
        ],
      });
    }

    if (subKind === 'resources') {
      const ds = await loadDesignSystemBundle(proj.productGraph.designSystemSlug, proj.workspaceId);
      const closure = await loadResolvedProjectResourceClosure(proj, {
        tokensCss: ds.tokensCss,
        designSystemLinkedResources: extractLinkedResourcesFromDsBundle(ds),
      });
      const plan = buildEngineeringAssetExportPlan(proj.files, closure);
      return rpcOk(id, {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                projectId: proj.id,
                referencedUris: closure.referencedUris,
                engineeringFontFaceCss: plan.engineeringFontFaceCss,
                licenseWarnings: detectLicenseGuardWarnings(closure.closureResources),
                resources: closure.closureResources.map((r) => ({
                  id: r.id,
                  kind: r.kind,
                  name: r.name,
                  uri: r.uri,
                  sha256: closure.effectiveLock[r.uri] || r.sha256,
                  mimeType: r.mimeType,
                  byteSize: r.byteSize,
                  licenseType: r.licenseType,
                  specs: summarizeResourceTechSpecs(r, locale),
                })),
              },
              null,
              2
            ),
          },
        ],
      });
    }

    if (subKind === 'handoff') {
      const flow = analyzePrototypeFlowGraph(proj);
      const payload = {
        id: proj.id,
        name: proj.name,
        brief: proj.productGraph.brief,
        designSystemSlug: proj.productGraph.designSystemSlug,
        screens: proj.productGraph.screens,
        flowGraph: flow,
        openComments: (proj.comments || []).filter((c) => c.status === 'open'),
        openCritiques: (proj.critiques || []).filter((c) => !c.resolved),
      };
      return rpcOk(id, {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      });
    }

    const decodedScreenFp = (() => {
      if (!screenFp) return '';
      try {
        return decodeURIComponent(screenFp);
      } catch {
        return screenFp;
      }
    })();
    const targetFp = decodedScreenFp
      ? normalizeScreenFilePath(decodedScreenFp) || decodedScreenFp
      : resolveEntryScreenFilePath(proj);
    const html = proj.files[targetFp];
    if (html === undefined) {
      return rpcError(id, -32004, `Screen not found: ${targetFp}`);
    }
    return rpcOk(id, {
      contents: [
        {
          uri,
          mimeType: 'text/html',
          text: stampSourceIds(html),
        },
      ],
    });
  }

  if (method === 'tools/list') {
    return rpcOk(id, { tools: MCP_TOOLS });
  }

  if (method === 'tools/call') {
    const toolName = typeof rpc.params?.name === 'string' ? rpc.params.name.trim() : '';
    const args =
      rpc.params?.arguments && typeof rpc.params.arguments === 'object'
        ? (rpc.params.arguments as Record<string, unknown>)
        : {};

    const toolReply = (payload: unknown, isError = false) =>
      rpcOk(id, {
        content: [
          {
            type: 'text',
            text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
          },
        ],
        ...(isError ? { isError: true } : {}),
      });

    if (toolName === 'list_projects') {
      const projects = await listProjects(auth.user.workspaceId);
      return toolReply({
        workspaceId: auth.user.workspaceId,
        workspaceName: auth.user.workspaceName,
        projects: projects.map((p) => {
          const norm = normalizeProjectScreens(p);
          return {
            id: norm.id,
            name: norm.name,
            slug: norm.slug,
            lifecycleStatus: norm.lifecycleStatus || 'draft',
            folder: norm.folder || null,
            tags: norm.tags || [],
            activeStage: norm.activeStage,
            designSystemSlug: norm.productGraph.designSystemSlug,
            entryFilePath: resolveEntryScreenFilePath(norm),
            screens: norm.productGraph.screens.map((s) => ({
              code: s.code,
              title: s.title,
              filePath: s.filePath,
              route: s.route,
            })),
            openCommentCount: (norm.comments || []).filter((c) => c.status === 'open').length,
            openCritiqueCount: (norm.critiques || []).filter((c) => !c.resolved).length,
            updatedAt: norm.updatedAt,
          };
        }),
      });
    }

    if (toolName === 'get_project_handoff') {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      if (!projectId) return rpcError(id, -32602, 'Missing required argument: projectId');
      const rawProj = await getProjectById(projectId, auth.user.workspaceId);
      if (!rawProj) return toolReply(`Project not found: ${projectId}`, true);
      const proj = normalizeProjectScreens(rawProj);
      const activeDirection = (proj.productGraph.tensionCards || []).find(
        (t) => t.id === proj.productGraph.activeTensionId
      );
      const flow = analyzePrototypeFlowGraph(proj);
      return toolReply({
        protocol: 'hidesign-handoff/v2-live-mcp',
        project: {
          id: proj.id,
          name: proj.name,
          slug: proj.slug,
          lifecycleStatus: proj.lifecycleStatus || 'draft',
          folder: proj.folder || null,
          tags: proj.tags || [],
          brief: proj.productGraph.brief,
          activeDirection: activeDirection || null,
          designSystemSlug: proj.productGraph.designSystemSlug,
          tweaks: proj.productGraph.tweaks,
          entryFilePath: resolveEntryScreenFilePath(proj),
        },
        screens: proj.productGraph.screens,
        navigationFlow: {
          edges: flow.edges,
          brokenLinkCount: flow.brokenLinkCount,
        },
        openComments: (proj.comments || [])
          .filter((c) => c.status === 'open')
          .map((c) => ({
            id: c.id,
            filePath: c.filePath,
            elementId: c.elementId,
            elementLabel: c.elementLabel,
            author: c.author,
            body: c.body,
            createdAt: c.createdAt,
          })),
        openCritiques: (proj.critiques || [])
          .filter((c) => !c.resolved)
          .map((c) => ({
            id: c.id,
            stage: c.stage || 'prototype',
            filePath: c.filePath,
            severity: c.severity,
            personaName: c.personaName,
            personaRole: c.personaRole,
            title: c.title,
            comment: c.comment,
            fixPrompt: c.fixPrompt,
          })),
      });
    }

    if (toolName === 'get_design_tokens') {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      if (!projectId) return rpcError(id, -32602, 'Missing required argument: projectId');
      const rawProj = await getProjectById(projectId, auth.user.workspaceId);
      if (!rawProj) return toolReply(`Project not found: ${projectId}`, true);
      const proj = normalizeProjectScreens(rawProj);
      const [ds, brandAssets] = await Promise.all([
        loadDesignSystemBundle(proj.productGraph.designSystemSlug, proj.workspaceId),
        listWorkspaceBrandAssets(proj.workspaceId).catch(() => []),
      ]);
      const dsLinkedResources = extractLinkedResourcesFromDsBundle(ds);
      const closure = await loadResolvedProjectResourceClosure(proj, {
        tokensCss: ds.tokensCss,
        designSystemLinkedResources: dsLinkedResources,
      });
      const engPlan = buildEngineeringAssetExportPlan(proj.files, closure);
      const dtcg = buildW3cDtcgTokensDocument({
        tokensCss: ds.tokensCss,
        designSystemSlug: proj.productGraph.designSystemSlug,
        tweaks: proj.productGraph.tweaks,
      });
      return toolReply({
        designSystemSlug: proj.productGraph.designSystemSlug,
        isCustom: ds.isCustom,
        ...(dsLinkedResources ? { linkedResources: dsLinkedResources } : {}),
        brandKitId: proj.productGraph.brandKitId || null,
        boundResourceUris: proj.productGraph.boundResourceUris || [],
        tokensCss: ds.tokensCss,
        ...(engPlan.engineeringFontFaceCss
          ? { engineeringFontFaceCss: engPlan.engineeringFontFaceCss }
          : {}),
        designMd: ds.designMd,
        dtcgTokens: dtcg,
        workspaceFonts: closure.closureFonts.map((f) => ({
          id: f.id,
          name: f.name,
          uri: f.uri,
          sha256: closure.effectiveLock[f.uri] || f.sha256,
          ...(f.metaJson.kind === 'font'
            ? {
                fontFamily: f.metaJson.fontFamily,
                fontWeight: f.metaJson.fontWeight,
                preventSyntheticBold: Boolean(f.metaJson.preventSyntheticBold),
              }
            : {}),
        })),
        brandAssets: brandAssets.map((a) => ({
          id: a.id,
          kind: a.kind,
          name: a.name,
          slug: a.slug,
          mimeType: a.mimeType,
          byteSize: a.byteSize,
          ...(a.kind !== 'font' ? { uri: `brand-asset://${a.id}` } : {}),
          ...(a.fontFamily
            ? {
                fontFamily: a.fontFamily,
                fontWeight: a.fontWeight || '400',
                fontStyle: a.fontStyle || 'normal',
              }
            : {}),
        })),
      });
    }

    if (toolName === 'get_screen_dom') {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      if (!projectId) return rpcError(id, -32602, 'Missing required argument: projectId');
      const rawProj = await getProjectById(projectId, auth.user.workspaceId);
      if (!rawProj) return toolReply(`Project not found: ${projectId}`, true);
      const proj = normalizeProjectScreens(rawProj);
      const requestedFp =
        typeof args.filePath === 'string' && args.filePath.trim()
          ? normalizeScreenFilePath(args.filePath.trim()) || args.filePath.trim()
          : resolveEntryScreenFilePath(proj);
      const rawHtml = proj.files[requestedFp];
      if (rawHtml === undefined) {
        return toolReply(
          `Screen "${requestedFp}" not found. Available screens: ${Object.keys(proj.files).join(', ')}`,
          true
        );
      }
      const stampedHtml = stampSourceIds(rawHtml);
      return toolReply({
        projectId: proj.id,
        filePath: requestedFp,
        stampedHtml,
        domOutline: extractDomOutline(stampedHtml),
      });
    }

    if (toolName === 'update_screen_html') {
      const deniedMsg = assertWriteAuthorized(auth, locale);
      if (deniedMsg) return rpcError(id, -32003, deniedMsg);

      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      const rawFp = typeof args.filePath === 'string' ? args.filePath.trim() : '';
      const nextHtml = typeof args.html === 'string' ? args.html : '';
      if (!projectId || !rawFp || !nextHtml.trim()) {
        return rpcError(id, -32602, 'projectId, filePath, and non-empty html are required');
      }
      const safeFp = normalizeScreenFilePath(rawFp) || 'index.html';
      const brandAssets = nextHtml.includes('brand-asset://')
        ? await listWorkspaceBrandAssets(auth.user.workspaceId).catch(() => [])
        : [];
      const stampedNext = stampSourceIds(rehydrateBrandAssetUrisInHtml(nextHtml, brandAssets));
      const customSummary =
        typeof args.summary === 'string' && args.summary.trim()
          ? args.summary.trim().slice(0, 120)
          : locale === 'en'
            ? `MCP remote sync (${safeFp})`
            : `MCP 远程写回 (${safeFp})`;

      const saved = await persistScreenUpdateAtomic({
        projectId,
        filePath: safeFp,
        nextHtml: stampedNext,
        title: typeof args.title === 'string' ? args.title : undefined,
        summaryLabel: customSummary,
        auth,
        locale,
      });
      if (!saved) return toolReply(`Project not found: ${projectId}`, true);

      return toolReply({
        ok: true,
        projectId: saved.id,
        filePath: safeFp,
        updatedAt: saved.updatedAt,
        versionCount: saved.versions.length,
      });
    }

    if (toolName === 'patch_screen_element') {
      const deniedMsg = assertWriteAuthorized(auth, locale);
      if (deniedMsg) return rpcError(id, -32003, deniedMsg);

      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      const odId = typeof args.odId === 'string' ? args.odId.trim() : '';
      if (!projectId || !odId) {
        return rpcError(id, -32602, 'projectId and odId are required');
      }

      const summaryLabel =
        typeof args.summary === 'string' && args.summary.trim()
          ? args.summary.trim().slice(0, 120)
          : locale === 'en'
            ? `MCP element patch (${odId})`
            : `MCP 节点修补 (${odId})`;

      const needsBrandRehydrate =
        (args.attributes &&
          typeof args.attributes === 'object' &&
          JSON.stringify(args.attributes).includes('brand-asset://')) ||
        (args.insertHtml &&
          typeof args.insertHtml === 'object' &&
          typeof (args.insertHtml as any).html === 'string' &&
          String((args.insertHtml as any).html).includes('brand-asset://'));
      const [brandAssets, workspaceResources, workspaceBrandKits, assetCatalogForPatch] =
        await Promise.all([
          needsBrandRehydrate
            ? listWorkspaceBrandAssets(auth.user.workspaceId).catch(() => [])
            : Promise.resolve([]),
          listWorkspaceResources({
            workspaceId: auth.user.workspaceId,
            projectId,
          }).catch(() => [] as WorkspaceResourceRecord[]),
          listWorkspaceBrandKits(auth.user.workspaceId).catch(
            () => [] as WorkspaceBrandKitRecord[]
          ),
          loadAssetCatalog(auth.user.workspaceId).catch(() => null),
        ]);

      let trashedRejected = false;
      let patchError: string | null = null;
      let resolvedTargetFp = 'index.html';

      const saved = await updateProjectAtomic(
        projectId,
        auth.user.workspaceId,
        (existing) => {
          if (isProjectTrashed(existing)) {
            trashedRejected = true;
            return existing;
          }
          const proj = normalizeProjectScreens(existing);
          const targetFp =
            typeof args.filePath === 'string' && args.filePath.trim()
              ? normalizeScreenFilePath(args.filePath.trim()) || args.filePath.trim()
              : resolveEntryScreenFilePath(proj);
          resolvedTargetFp = targetFp;
          const curHtml = proj.files[targetFp];
          if (curHtml === undefined) {
            patchError = `Screen "${targetFp}" not found`;
            return existing;
          }
          const patched = applyServerElementPatchByOdId(curHtml, {
            odId,
            text: typeof args.text === 'string' ? args.text : undefined,
            styles:
              args.styles && typeof args.styles === 'object'
                ? (args.styles as Record<string, string>)
                : undefined,
            attributes:
              args.attributes && typeof args.attributes === 'object'
                ? (args.attributes as Record<string, string | null>)
                : undefined,
            insertHtml:
              args.insertHtml &&
              typeof args.insertHtml === 'object' &&
              typeof (args.insertHtml as any).html === 'string'
                ? {
                    position:
                      (args.insertHtml as any).position === 'before' ||
                      (args.insertHtml as any).position === 'inside'
                        ? (args.insertHtml as any).position
                        : 'after',
                    html: (args.insertHtml as any).html,
                  }
                : undefined,
          });
          if (!patched.ok) {
            patchError = patched.error;
            return existing;
          }
          const resolvedPatchedHtml = needsBrandRehydrate
            ? rehydrateBrandAssetUrisInHtml(patched.html, brandAssets)
            : patched.html;
          const activeDsLinkedForPatch = assetCatalogForPatch?.designSystems.find(
            (d) => d.slug === proj.productGraph.designSystemSlug
          )?.linkedResources;
          return buildScreenUpdateWithBackupState({
            existing: proj,
            filePath: targetFp,
            nextHtml: resolvedPatchedHtml,
            summaryLabel,
            auth,
            locale,
            workspaceResources,
            workspaceBrandKits,
            designSystemLinkedResources: activeDsLinkedForPatch,
          });
        }
      );

      if (!saved || trashedRejected) {
        return toolReply(`Project not found: ${projectId}`, true);
      }
      if (patchError) {
        return toolReply(patchError, true);
      }

      publishCollabProjectUpdate({
        workspaceId: saved.workspaceId || auth.user.workspaceId,
        projectId: saved.id,
        senderUserId: auth.user.id,
        senderUserName: auth.user.name,
        updatedAt: saved.updatedAt,
        changedKeys: ['files', 'productGraph', 'resourceLock', 'versions', 'activeVersionByKey'],
        project: saved,
      });

      return toolReply({
        ok: true,
        projectId: saved.id,
        filePath: resolvedTargetFp,
        odId,
        updatedAt: saved.updatedAt,
      });
    }

    if (toolName === 'resolve_review_feedback') {
      const deniedMsg = assertWriteAuthorized(auth, locale);
      if (deniedMsg) return rpcError(id, -32003, deniedMsg);

      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      if (!projectId) return rpcError(id, -32602, 'Missing required argument: projectId');

      const commentIdSet = new Set(
        Array.isArray(args.commentIds)
          ? args.commentIds.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
          : []
      );
      const critiqueIdSet = new Set(
        Array.isArray(args.critiqueIds)
          ? args.critiqueIds.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
          : []
      );

      let trashedRejected = false;
      let resolvedComments = 0;
      let resolvedCritiques = 0;

      const saved = await updateProjectAtomic(
        projectId,
        auth.user.workspaceId,
        (existing) => {
          if (isProjectTrashed(existing)) {
            trashedRejected = true;
            return existing;
          }
          resolvedComments = 0;
          resolvedCritiques = 0;
          const nextComments = (existing.comments || []).map((c) => {
            if (commentIdSet.has(c.id) && c.status !== 'resolved_by_agent') {
              resolvedComments += 1;
              return { ...c, status: 'resolved_by_agent' as const };
            }
            return c;
          });
          const nextCritiques = (existing.critiques || []).map((cr) => {
            if (critiqueIdSet.has(cr.id) && !cr.resolved) {
              resolvedCritiques += 1;
              return { ...cr, resolved: true };
            }
            return cr;
          });
          if (resolvedComments === 0 && resolvedCritiques === 0) {
            return existing;
          }
          return {
            ...existing,
            comments: nextComments,
            critiques: nextCritiques,
          };
        }
      );

      if (!saved || trashedRejected) {
        return toolReply(`Project not found: ${projectId}`, true);
      }

      if (resolvedComments > 0) {
        publishCollabCommentUpdate({
          workspaceId: saved.workspaceId || auth.user.workspaceId,
          projectId: saved.id,
          senderUserId: auth.user.id,
          senderUserName: auth.user.name,
          comments: saved.comments,
          updatedAt: saved.updatedAt,
        });
      }
      if (resolvedCritiques > 0 || resolvedComments > 0) {
        publishCollabProjectUpdate({
          workspaceId: saved.workspaceId || auth.user.workspaceId,
          projectId: saved.id,
          senderUserId: auth.user.id,
          senderUserName: auth.user.name,
          updatedAt: saved.updatedAt,
          changedKeys: [
            ...(resolvedComments > 0 ? ['comments'] : []),
            ...(resolvedCritiques > 0 ? ['critiques'] : []),
          ],
          project: saved,
        });
      }

      return toolReply({
        ok: true,
        projectId: saved.id,
        resolvedComments,
        resolvedCritiques,
      });
    }

    if (toolName === 'list_project_resources') {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      const hasSearchParams = Boolean(
        args.includeWorkspaceCatalog === true ||
          (typeof args.query === 'string' && args.query.trim()) ||
          (typeof args.kind === 'string' && args.kind.trim()) ||
          typeof args.officialLocked === 'boolean' ||
          typeof args.polarity === 'string'
      );

      if (!projectId) {
        const [allResources, brandKits] = await Promise.all([
          listWorkspaceResources({ workspaceId: auth.user.workspaceId }),
          listWorkspaceBrandKits(auth.user.workspaceId),
        ]);
        const found = executeSearchResourcesTool({
          args: {
            query: typeof args.query === 'string' ? args.query : undefined,
            kind: typeof args.kind === 'string' ? args.kind : undefined,
            officialLocked:
              typeof args.officialLocked === 'boolean' ? args.officialLocked : undefined,
            polarity:
              args.polarity === 'light' || args.polarity === 'dark' || args.polarity === 'dual'
                ? args.polarity
                : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          },
          resources: allResources,
          brandKits,
          locale,
        });
        return toolReply(found);
      }

      const rawProj = await getProjectById(projectId, auth.user.workspaceId);
      if (!rawProj) return toolReply(`Project not found: ${projectId}`, true);
      const proj = normalizeProjectScreens(rawProj);
      const ds = await loadDesignSystemBundle(proj.productGraph.designSystemSlug, proj.workspaceId);
      const closure = await loadResolvedProjectResourceClosure(proj, {
        tokensCss: ds.tokensCss,
        designSystemLinkedResources: extractLinkedResourcesFromDsBundle(ds),
      });
      const plan = buildEngineeringAssetExportPlan(proj.files, closure);
      const warnings = detectLicenseGuardWarnings(closure.closureResources);

      let workspaceCatalog: ReturnType<typeof executeSearchResourcesTool> | undefined;
      if (hasSearchParams) {
        const [allResources, brandKits] = await Promise.all([
          listWorkspaceResources({
            workspaceId: auth.user.workspaceId,
            projectId: proj.id,
          }),
          listWorkspaceBrandKits(auth.user.workspaceId),
        ]);
        workspaceCatalog = executeSearchResourcesTool({
          args: {
            query: typeof args.query === 'string' ? args.query : undefined,
            kind: typeof args.kind === 'string' ? args.kind : undefined,
            officialLocked:
              typeof args.officialLocked === 'boolean' ? args.officialLocked : undefined,
            polarity:
              args.polarity === 'light' || args.polarity === 'dark' || args.polarity === 'dual'
                ? args.polarity
                : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
          },
          project: proj,
          resources: allResources,
          brandKits,
          locale,
        });
      }

      return toolReply({
        projectId: proj.id,
        projectName: proj.name,
        referencedUris: closure.referencedUris,
        engineeringFontFaceCss: plan.engineeringFontFaceCss,
        assetFiles: plan.assetZipEntries.map((e) => e.name),
        licenseWarnings: warnings.map((w) => ({
          id: w.id,
          name: w.name,
          uri: w.uri,
          kind: w.kind,
          licenseType: w.licenseType,
          licenseNote: w.licenseNote || null,
        })),
        resources: closure.closureResources.map((r) => {
          const lockedSha = closure.effectiveLock[r.uri] || r.sha256;
          const ext = inferResourceFileExtension(r.mimeType, r.kind);
          const recommendedRepoPath =
            r.kind === 'font'
              ? `public/assets/fonts/${r.slug}${ext}`
              : r.kind === 'dataset'
                ? `src/data/${r.slug}.json`
                : r.kind === 'icon-pack'
                  ? `public/assets/icons/${r.slug}/`
                  : `public/assets/media/${r.slug}${ext}`;
          return {
            id: r.id,
            kind: r.kind,
            name: r.name,
            slug: r.slug,
            uri: r.uri,
            sha256: lockedSha,
            hasDarkVariant: Boolean(r.darkVariantSha256),
            mimeType: r.mimeType,
            byteSize: r.byteSize,
            licenseType: r.licenseType,
            officialLocked: r.officialLocked,
            specs: summarizeResourceTechSpecs(r, locale),
            recommendedRepoPath,
          };
        }),
        ...(workspaceCatalog ? { workspaceCatalog } : {}),
      });
    }

    if (toolName === 'pull_resource_asset') {
      const rawUri = typeof args.uri === 'string' ? args.uri.trim() : '';
      if (!rawUri) return rpcError(id, -32602, 'Missing required argument: uri');
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : undefined;
      const wantDark = args.variant === 'dark';

      let projectLock: Record<string, string> | undefined;
      if (projectId) {
        const proj = await getProjectById(projectId, auth.user.workspaceId);
        if (proj?.resourceLock) projectLock = proj.resourceLock;
      }

      const allResources = await listWorkspaceResources({
        workspaceId: auth.user.workspaceId,
        projectId,
      });
      const byId = allResources.find((r) => r.id === rawUri || r.slug === rawUri);
      const hit = byId
        ? { resource: byId }
        : resolveWorkspaceResourceByUri(rawUri, allResources);
      if (!hit) {
        return toolReply(`Resource not found: ${rawUri}`, true);
      }

      const res = hit.resource;
      if (hit.iconName && hit.iconSvg) {
        return toolReply({
          ok: true,
          uri: rawUri,
          kind: 'icon',
          packUri: res.uri,
          iconName: hit.iconName,
          mimeType: 'image/svg+xml',
          encoding: 'utf8',
          recommendedRepoPath: `public/assets/icons/${res.slug}/${hit.iconName}.svg`,
          textContent: hit.iconSvg,
        });
      }

      const targetSha =
        wantDark && res.darkVariantSha256
          ? res.darkVariantSha256
          : projectLock?.[res.uri] || res.sha256;
      const blob = await getCasBlobBuffer(targetSha);
      if (!blob) {
        return toolReply(`CAS binary blob missing for ${res.uri} (${targetSha})`, true);
      }

      const mime =
        wantDark && res.darkVariantMimeType ? res.darkVariantMimeType : blob.mimeType || res.mimeType;
      const ext = inferResourceFileExtension(mime, res.kind);
      const suffix = wantDark && res.darkVariantSha256 ? '-dark' : '';
      const recommendedRepoPath =
        res.kind === 'font'
          ? `public/assets/fonts/${res.slug}${ext}`
          : res.kind === 'dataset'
            ? `src/data/${res.slug}${ext || '.json'}`
            : `public/assets/media/${res.slug}${suffix}${ext}`;

      const isText = /^(?:image\/svg\+xml|application\/(?:json|javascript)|text\/)/i.test(mime);
      return toolReply({
        ok: true,
        id: res.id,
        uri: res.uri,
        kind: res.kind,
        name: res.name,
        variant: wantDark && res.darkVariantSha256 ? 'dark' : 'light',
        sha256: targetSha,
        mimeType: mime,
        byteSize: blob.buffer.byteLength,
        licenseType: res.licenseType,
        recommendedRepoPath,
        encoding: isText ? 'utf8' : 'base64',
        ...(isText
          ? { textContent: blob.buffer.toString('utf8') }
          : { base64: blob.buffer.toString('base64') }),
      });
    }

    if (toolName === 'push_workspace_component') {
      if (!auth.scopes.includes('write')) {
        return rpcError(
          id,
          -32003,
          locale === 'en'
            ? 'PAT requires "write" scope to push workspace design resources.'
            : '当前个人访问令牌需要具备写入（write）权限方可推送设计资源。'
        );
      }

      const scope: 'workspace' | 'project' =
        args.scope === 'project' ? 'project' : 'workspace';
      const targetProjectId =
        typeof args.projectId === 'string' && args.projectId.trim()
          ? args.projectId.trim()
          : undefined;
      if (scope === 'project' && !targetProjectId) {
        return rpcError(id, -32602, 'projectId is required when scope is "project"');
      }
      if (targetProjectId) {
        const targetProj = await getProjectById(targetProjectId, auth.user.workspaceId);
        if (!targetProj || isProjectTrashed(targetProj)) {
          return rpcError(id, -32004, `Project "${targetProjectId}" not found in workspace`);
        }
      }

      const requiredPerm = scope === 'project' ? 'project:write' : 'design_system:write';
      if (
        !hasWorkspacePermission(auth.user.role, requiredPerm, {
          isWorkspaceOwner: auth.user.isWorkspaceOwner,
        })
      ) {
        return rpcError(
          id,
          -32003,
          locale === 'en'
            ? 'Your workspace role does not have permission to write workspace resources.'
            : '您的空间角色无权写入空间资源库。'
        );
      }

      const name = typeof args.name === 'string' ? args.name.trim() : '';
      const rawContent = typeof args.content === 'string' ? args.content : '';
      if (!name || !rawContent.trim()) {
        return rpcError(id, -32602, 'name and non-empty content are required');
      }

      const allowedMcpPushKinds = new Set([
        'component',
        'vector',
        'icon-pack',
        'dataset',
        'glossary',
        'skill',
        'checklist',
        'motion',
        'template',
        'stencil',
      ] as const);
      type McpPushKind =
        | 'component'
        | 'vector'
        | 'icon-pack'
        | 'dataset'
        | 'glossary'
        | 'skill'
        | 'checklist'
        | 'motion'
        | 'template'
        | 'stencil';
      const rawKindArg =
        typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim() : 'component';
      if (!allowedMcpPushKinds.has(rawKindArg as McpPushKind)) {
        return rpcError(
          id,
          -32602,
          `Unsupported kind "${rawKindArg}". Allowed kinds: ${Array.from(allowedMcpPushKinds).join(', ')}`
        );
      }
      const kind = rawKindArg as McpPushKind;

      const slugHint =
        typeof args.slugHint === 'string' && args.slugHint.trim()
          ? args.slugHint.trim()
          : undefined;
      const darkVariantSvg =
        kind === 'vector' && typeof args.darkVariantSvg === 'string' && args.darkVariantSvg.trim()
          ? args.darkVariantSvg.trim()
          : undefined;
      const licenseType: ResourceLicenseType = normalizeResourceLicenseType(
        args.licenseType || 'enterprise-licensed'
      );

      let finalContent = rawContent;
      let tokenizedTokens: string[] = [];
      if (kind === 'component' && args.autoTokenizeColors !== false) {
        const dsSlug =
          typeof args.designSystemSlug === 'string' && args.designSystemSlug.trim()
            ? args.designSystemSlug.trim()
            : 'minimal';
        const dsBundle = await loadDesignSystemBundle(dsSlug, auth.user.workspaceId).catch(
          () => null
        );
        if (dsBundle?.tokensCss) {
          const tok = tokenizeHtmlColorsAgainstTokensCss(rawContent, dsBundle.tokensCss);
          finalContent = tok.tokenizedHtml;
          tokenizedTokens = tok.consumedTokens;
        }
      }

      try {
        const scopedProjectId = scope === 'project' ? targetProjectId || null : null;
        const existingResources = await listWorkspaceResources({
          workspaceId: auth.user.workspaceId,
          projectId: scopedProjectId,
          kind,
        });
        const cleanSlugHint = slugHint
          ? slugHint
              .trim()
              .replace(/^res:\/\/[a-z0-9-]+\//i, '')
              .trim()
          : undefined;
        const cleanSlugLookup = cleanSlugHint
          ? cleanSlugHint
              .toLowerCase()
              .replace(/\.[a-z0-9]{2,14}$/i, '')
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-+|-+$/g, '')
              .slice(0, 40)
          : '';
        const existingMatch = cleanSlugLookup
          ? existingResources.find(
              (r) => (r.projectId || null) === scopedProjectId && r.slug === cleanSlugLookup
            )
          : undefined;

        const actor = {
          userId: auth.user.id,
          userName: auth.user.name,
          role: auth.user.role,
          isWorkspaceOwner: auth.user.isWorkspaceOwner,
        };

        const formatArg = typeof args.format === 'string' ? args.format.trim().toLowerCase() : '';
        const mimeTypeHint =
          formatArg === 'csv'
            ? 'text/csv'
            : formatArg === 'json'
              ? 'application/json'
              : formatArg === 'markdown'
                ? 'text/markdown'
                : formatArg === 'svg'
                  ? 'image/svg+xml'
                  : formatArg === 'html'
                    ? 'text/html'
                    : formatArg === 'javascript'
                      ? 'application/javascript'
                      : kind === 'component'
                        ? 'text/html'
                        : kind === 'vector'
                          ? 'image/svg+xml'
                          : undefined;
        const officialLockedArg =
          typeof args.officialLocked === 'boolean' ? args.officialLocked : undefined;

        const savedRes = existingMatch
          ? await updateWorkspaceResource({
              id: existingMatch.id,
              workspaceId: auth.user.workspaceId,
              name,
              textContent: finalContent,
              ...(mimeTypeHint ? { mimeTypeHint } : {}),
              ...(darkVariantSvg
                ? { darkVariantBuffer: Buffer.from(darkVariantSvg, 'utf8') }
                : {}),
              ...(officialLockedArg !== undefined ? { officialLocked: officialLockedArg } : {}),
              licenseType,
              actor,
            })
          : await createWorkspaceResource({
              workspaceId: auth.user.workspaceId,
              projectId: scopedProjectId,
              kind,
              name,
              slugHint: cleanSlugHint,
              textContent: finalContent,
              ...(mimeTypeHint ? { mimeTypeHint } : {}),
              ...(darkVariantSvg
                ? { darkVariantBuffer: Buffer.from(darkVariantSvg, 'utf8') }
                : {}),
              ...(officialLockedArg !== undefined ? { officialLocked: officialLockedArg } : {}),
              licenseType,
              actor,
            });

        let boundToProjectId: string | undefined;
        if (args.bindToProject === true && targetProjectId) {
          if (
            hasWorkspacePermission(auth.user.role, 'project:write', {
              isWorkspaceOwner: auth.user.isWorkspaceOwner,
            })
          ) {
            const updatedProj = await updateProjectAtomic(
              targetProjectId,
              auth.user.workspaceId,
              (latest) => {
                const bound = new Set<string>(latest.productGraph.boundResourceUris || []);
                bound.add(savedRes.uri);
                return {
                  ...latest,
                  productGraph: {
                    ...latest.productGraph,
                    boundResourceUris: Array.from(bound),
                  },
                  resourceLock: {
                    ...(latest.resourceLock || {}),
                    [savedRes.uri]: savedRes.sha256,
                  },
                  updatedAt: new Date().toISOString(),
                };
              }
            );
            if (updatedProj) {
              boundToProjectId = updatedProj.id;
              publishCollabProjectUpdate({
                workspaceId: auth.user.workspaceId,
                projectId: updatedProj.id,
                senderUserId: auth.user.id,
                senderUserName: auth.user.name,
                updatedAt: updatedProj.updatedAt,
                changedKeys: ['productGraph', 'resourceLock'],
                project: updatedProj,
              });
            }
          }
        }

        publishWorkspaceResourcesUpdated(auth.user.workspaceId, {
          action: existingMatch ? 'mcp_resource_updated' : 'mcp_resource_created',
          resourceId: savedRes.id,
          senderUserId: auth.user.id,
        });

        return toolReply({
          ok: true,
          action: existingMatch ? 'updated' : 'created',
          resource: {
            id: savedRes.id,
            kind: savedRes.kind,
            name: savedRes.name,
            slug: savedRes.slug,
            uri: savedRes.uri,
            scope: savedRes.projectId ? 'project' : 'workspace',
            version: savedRes.version,
            sha256: savedRes.sha256,
            officialLocked: Boolean(savedRes.officialLocked),
            licenseType: savedRes.licenseType,
            metaJson: savedRes.metaJson,
          },
          ...(boundToProjectId ? { boundToProjectId } : {}),
          ...(tokenizedTokens.length > 0 ? { autoTokenizedCssVars: tokenizedTokens } : {}),
        });
      } catch (err) {
        const rawErrMsg =
          err instanceof ResourceActionError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err);
        if (locale === 'en') {
          await ensureEnglishExactCatalogLoaded().catch(() => undefined);
          return toolReply(translateUiText(rawErrMsg, 'en'), true);
        }
        return toolReply(rawErrMsg, true);
      }
    }

    return rpcError(id, -32601, `Unknown MCP tool: ${toolName}`);
  }

  return rpcError(id, -32601, `Method not found: ${method}`);
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(request: Request) {
  const rawPat = extractPatFromRequestHeaders(request.headers);
  if (!rawPat) {
    return NextResponse.json(
      {
        error: localizeRequestError(
          request,
          '缺少有效的个人访问令牌（Authorization: Bearer hd_pat_...）'
        ),
        protocol: 'mcp-streamable-http',
        protocolVersion: MCP_PROTOCOL_VERSION,
      },
      {
        status: 401,
        headers: {
          ...CORS_HEADERS,
          'WWW-Authenticate': 'Bearer realm="HiDesign MCP Handoff"',
        },
      }
    );
  }
  const authed = await authenticatePersonalAccessToken(rawPat);
  if (!authed) {
    return NextResponse.json(
      {
        error: localizeRequestError(request, '个人访问令牌无效、已过期或已被撤销'),
      },
      {
        status: 401,
        headers: {
          ...CORS_HEADERS,
          'WWW-Authenticate': 'Bearer realm="HiDesign MCP Handoff", error="invalid_token"',
        },
      }
    );
  }

  // MCP 2025-03-26 Streamable HTTP specification: when a client probes GET with
  // `Accept: text/event-stream` (and without `application/json`) to open an optional
  // standalone server-push SSE stream, stateless servers MUST return 405 Method Not Allowed
  // (rather than 200 application/json, which causes StreamableHTTPClientTransport to throw).
  const acceptHeader = (request.headers.get('accept') || '').toLowerCase();
  if (acceptHeader.includes('text/event-stream') && !acceptHeader.includes('application/json')) {
    return new Response(null, {
      status: 405,
      headers: {
        ...CORS_HEADERS,
        Allow: 'POST, DELETE, OPTIONS',
      },
    });
  }

  return NextResponse.json(
    {
      ok: true,
      protocol: 'mcp-streamable-http',
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: {
        name: 'hidesign-mcp-handoff',
        version: '0.3.1',
      },
      workspace: {
        id: authed.user.workspaceId,
        name: authed.user.workspaceName,
        role: authed.user.role,
      },
      scopes: authed.scopes,
      tools: MCP_TOOLS.map((t) => t.name),
    },
    { headers: CORS_HEADERS }
  );
}

export async function DELETE(request: Request) {
  const rawPat = extractPatFromRequestHeaders(request.headers);
  if (!rawPat) {
    return NextResponse.json(
      {
        error: localizeRequestError(
          request,
          '缺少有效的个人访问令牌（Authorization: Bearer hd_pat_...）'
        ),
      },
      {
        status: 401,
        headers: {
          ...CORS_HEADERS,
          'WWW-Authenticate': 'Bearer realm="HiDesign MCP Handoff"',
        },
      }
    );
  }
  const authed = await authenticatePersonalAccessToken(rawPat);
  if (!authed) {
    return NextResponse.json(
      {
        error: localizeRequestError(request, '个人访问令牌无效、已过期或已被撤销'),
      },
      {
        status: 401,
        headers: {
          ...CORS_HEADERS,
          'WWW-Authenticate': 'Bearer realm="HiDesign MCP Handoff", error="invalid_token"',
        },
      }
    );
  }
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST(request: Request) {
  const locale = resolveRequestUiLocale(request.headers);
  const rawPat = extractPatFromRequestHeaders(request.headers);
  if (!rawPat) {
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32001,
          message: localizeRequestError(
            request,
            '缺少有效的个人访问令牌（Authorization: Bearer hd_pat_...）'
          ),
        },
      },
      {
        status: 401,
        headers: {
          ...CORS_HEADERS,
          'WWW-Authenticate': 'Bearer realm="HiDesign MCP Handoff"',
        },
      }
    );
  }

  const authed = await authenticatePersonalAccessToken(rawPat);
  if (!authed) {
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32001,
          message: localizeRequestError(request, '个人访问令牌无效、已过期或已被撤销'),
        },
      },
      {
        status: 401,
        headers: {
          ...CORS_HEADERS,
          'WWW-Authenticate': 'Bearer realm="HiDesign MCP Handoff", error="invalid_token"',
        },
      }
    );
  }

  const rl = await checkRateLimit(`mcp-rpc:${authed.pat.id}`, 180, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      rpcError(
        null,
        -32029,
        localizeRequestError(request, 'MCP 请求过于频繁，请稍后重试')
      ),
      { status: 429, headers: CORS_HEADERS }
    );
  }

  const parsed = await readJsonBodyWithLimit<JsonRpcRequest | JsonRpcRequest[]>(request, {
    maxBytes: API_BODY_LIMIT_IMPORT_BYTES,
    requireObject: false,
    invalidBodyError: '无效的 MCP JSON-RPC 请求体',
  });
  if (!parsed.ok) {
    if (parsed.status === 413) {
      const body413 = await parsed.response.json().catch(() => ({
        error: localizeRequestError(request, '请求体超出大小限制'),
        code: 'PAYLOAD_TOO_LARGE',
      }));
      return NextResponse.json(body413, { status: 413, headers: CORS_HEADERS });
    }
    return NextResponse.json(
      rpcError(null, -32700, localizeRequestError(request, '无效的 MCP JSON-RPC 请求体')),
      { status: 400, headers: CORS_HEADERS }
    );
  }

  const payload = parsed.data;
  if (!payload || typeof payload !== 'object') {
    return NextResponse.json(rpcError(null, -32600, 'Invalid JSON-RPC 2.0 request'), {
      status: 400,
      headers: CORS_HEADERS,
    });
  }
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return NextResponse.json(rpcError(null, -32600, 'Empty JSON-RPC batch'), {
        status: 400,
        headers: CORS_HEADERS,
      });
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of payload.slice(0, 32)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        responses.push(rpcError(null, -32600, 'Invalid JSON-RPC 2.0 request'));
        continue;
      }
      const res = await handleMcpRpcRequest(item, authed, locale);
      if (res) responses.push(res);
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: CORS_HEADERS });
    }
    return NextResponse.json(responses, { headers: CORS_HEADERS });
  }

  const singleRes = await handleMcpRpcRequest(payload, authed, locale);
  if (!singleRes) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }
  return NextResponse.json(singleRes, { headers: CORS_HEADERS });
}
