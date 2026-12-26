import { lintPrototypeAntiSlop, type AntiSlopFinding } from './antiSlopLint';
import {
  formatCollaboratorDisplayName,
  localizeSystemVersionLabel,
  translateUiText,
  type UiLocale,
} from './i18nRuntime';
import type {
  ArtifactVersionRecord,
  PrototypeViewState,
  ScreenSpec,
  StageMode,
} from './index';
import {
  detectHtmlDeclarativeViewStates,
  extractHtmlNavTargets,
  extractHtmlTitle,
} from './prototypeScreens';
import { sanitizeExcalidrawSceneJson } from './sketchSanitizer';
import {
  analyzeSketchItemsDiff,
  computeSketchContentRev,
  extractNormalizedSketchItemsRaw,
  formatSingleSketchItemLine,
  isRawSketchSkeleton,
  SKETCH_KIND_LABELS,
  type NormalizedSketchItem,
  type SketchModifiedItem,
  type SketchSemanticDiff,
} from './sketchSemantic';
import {
  areSketchScenesEquivalent,
  getArtifactVersionKey,
  isCustomVersionBranch,
  listCustomVersionBranches,
  RESERVED_AUTO_BRANCHES,
} from './stageWorkflow';

export {
  SKETCH_KIND_LABELS,
  type NormalizedSketchItem,
  type SketchModifiedItem,
  type SketchSemanticDiff,
};

/* ============================================================================
   1. Real LCS / Hunk Line Diff Engine (replaces naive index-by-index loop)
   ============================================================================ */

export interface DiffLine {
  kind: 'same' | 'add' | 'del';
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
  skippedBefore: number;
}

export interface LineDiffResult {
  identical: boolean;
  addedCount: number;
  removedCount: number;
  unchangedCount: number;
  lines: DiffLine[];
  hunks: DiffHunk[];
}

export interface LineDiffOptions {
  contextLines?: number;
  maxMatrixCells?: number;
}

function splitNormalizedLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

function buildHunks(lines: DiffLine[], contextLines: number): DiffHunk[] {
  const changeIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].kind !== 'same') changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(lines.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const hunks: DiffHunk[] = [];
  let prevEnd = -1;
  for (const range of ranges) {
    const slice = lines.slice(range.start, range.end + 1);
    const firstOld = slice.find((l) => l.oldLine !== null)?.oldLine ?? 1;
    const firstNew = slice.find((l) => l.newLine !== null)?.newLine ?? 1;
    const oldCount = slice.filter((l) => l.kind !== 'add').length;
    const newCount = slice.filter((l) => l.kind !== 'del').length;
    hunks.push({
      oldStart: firstOld,
      oldCount,
      newStart: firstNew,
      newCount,
      lines: slice,
      skippedBefore: range.start - (prevEnd + 1),
    });
    prevEnd = range.end;
  }
  return hunks;
}

/**
 * Exact flat-table DP LCS for a slice whose cell count fits within `maxMatrixCells`.
 */
function diffSliceDpLcs(
  midA: string[],
  midB: string[],
  oldBase: number,
  newBase: number
): DiffLine[] {
  const m = midA.length;
  const n = midB.length;
  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);

  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (midA[i] === midB[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
      } else {
        const down = dp[nextRowOffset + j];
        const right = dp[rowOffset + j + 1];
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      lines.push({
        kind: 'same',
        text: midA[i],
        oldLine: oldBase + i,
        newLine: newBase + j,
      });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      lines.push({
        kind: 'del',
        text: midA[i],
        oldLine: oldBase + i,
        newLine: null,
      });
      i += 1;
    } else {
      lines.push({
        kind: 'add',
        text: midB[j],
        oldLine: null,
        newLine: newBase + j,
      });
      j += 1;
    }
  }
  while (i < m) {
    lines.push({ kind: 'del', text: midA[i], oldLine: oldBase + i, newLine: null });
    i += 1;
  }
  while (j < n) {
    lines.push({ kind: 'add', text: midB[j], oldLine: null, newLine: newBase + j });
    j += 1;
  }
  return lines;
}

/**
 * Finds the Longest Increasing Subsequence of unique lines present once in both `a` and `b`
 * (Patience diff anchor selection, O(N log N)).
 */
function findPatienceUniqueAnchors(
  a: string[],
  b: string[]
): Array<{ ai: number; bj: number }> {
  const countA = new Map<string, number>();
  const indexA = new Map<string, number>();
  for (let i = 0; i < a.length; i += 1) {
    const line = a[i];
    const c = (countA.get(line) || 0) + 1;
    countA.set(line, c);
    if (c === 1) indexA.set(line, i);
  }

  const countB = new Map<string, number>();
  const indexB = new Map<string, number>();
  for (let j = 0; j < b.length; j += 1) {
    const line = b[j];
    const c = (countB.get(line) || 0) + 1;
    countB.set(line, c);
    if (c === 1) indexB.set(line, j);
  }

  const candidates: Array<{ ai: number; bj: number }> = [];
  for (let i = 0; i < a.length; i += 1) {
    const line = a[i];
    if (countA.get(line) === 1 && countB.get(line) === 1) {
      candidates.push({ ai: i, bj: indexB.get(line)! });
    }
  }
  if (candidates.length === 0) return [];

  // O(K log K) LIS by bj
  const tails: number[] = [];
  const prevIdx = new Int32Array(candidates.length).fill(-1);

  for (let k = 0; k < candidates.length; k += 1) {
    const targetBj = candidates[k].bj;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (candidates[tails[mid]].bj < targetBj) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) prevIdx[k] = tails[lo - 1];
    tails[lo] = k;
  }

  const lis: Array<{ ai: number; bj: number }> = [];
  let cur = tails[tails.length - 1];
  while (cur !== -1) {
    lis.push(candidates[cur]);
    cur = prevIdx[cur];
  }
  lis.reverse();
  return lis;
}

/**
 * Linear O(N) anchor-based fallback for massive repeated-line regions with zero unique anchors.
 */
function diffLargeSliceLinear(
  a: string[],
  b: string[],
  oldBase: number,
  newBase: number
): DiffLine[] {
  const positionsInB = new Map<string, number[]>();
  for (let j = 0; j < b.length; j += 1) {
    const arr = positionsInB.get(b[j]);
    if (arr) {
      if (arr.length < 64) arr.push(j);
    } else {
      positionsInB.set(b[j], [j]);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;

  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i], oldLine: oldBase + i, newLine: newBase + j });
      i += 1;
      j += 1;
      continue;
    }

    let bestAi = -1;
    let bestBj = -1;
    let bestCost = Infinity;
    const maxLook = Math.min(a.length, i + 64);
    for (let ai = i; ai < maxLook; ai += 1) {
      const candList = positionsInB.get(a[ai]);
      if (!candList) continue;
      for (const bj of candList) {
        if (bj < j) continue;
        const cost = ai - i + (bj - j);
        if (cost < bestCost) {
          bestCost = cost;
          bestAi = ai;
          bestBj = bj;
        }
        break;
      }
      if (bestCost <= 2) break;
    }

    if (bestAi >= 0 && bestBj >= 0 && bestCost <= 512) {
      while (i < bestAi) {
        out.push({ kind: 'del', text: a[i], oldLine: oldBase + i, newLine: null });
        i += 1;
      }
      while (j < bestBj) {
        out.push({ kind: 'add', text: b[j], oldLine: null, newLine: newBase + j });
        j += 1;
      }
    } else {
      out.push({ kind: 'del', text: a[i], oldLine: oldBase + i, newLine: null });
      out.push({ kind: 'add', text: b[j], oldLine: null, newLine: newBase + j });
      i += 1;
      j += 1;
    }
  }

  while (i < a.length) {
    out.push({ kind: 'del', text: a[i], oldLine: oldBase + i, newLine: null });
    i += 1;
  }
  while (j < b.length) {
    out.push({ kind: 'add', text: b[j], oldLine: null, newLine: newBase + j });
    j += 1;
  }
  return out;
}

function diffRegion(
  a: string[],
  b: string[],
  oldBase: number,
  newBase: number,
  maxMatrixCells: number,
  depth = 0
): DiffLine[] {
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const lines: DiffLine[] = [];
  for (let i = 0; i < prefix; i += 1) {
    lines.push({ kind: 'same', text: a[i], oldLine: oldBase + i, newLine: newBase + i });
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  if (midA.length === 0) {
    for (let j = 0; j < midB.length; j += 1) {
      lines.push({ kind: 'add', text: midB[j], oldLine: null, newLine: newBase + prefix + j });
    }
  } else if (midB.length === 0) {
    for (let i = 0; i < midA.length; i += 1) {
      lines.push({ kind: 'del', text: midA[i], oldLine: oldBase + prefix + i, newLine: null });
    }
  } else if (midA.length * midB.length <= maxMatrixCells) {
    lines.push(...diffSliceDpLcs(midA, midB, oldBase + prefix, newBase + prefix));
  } else {
    const anchors = depth < 6 ? findPatienceUniqueAnchors(midA, midB) : [];
    if (anchors.length > 0) {
      let curA = 0;
      let curB = 0;
      for (const anc of anchors) {
        if (anc.ai > curA || anc.bj > curB) {
          lines.push(
            ...diffRegion(
              midA.slice(curA, anc.ai),
              midB.slice(curB, anc.bj),
              oldBase + prefix + curA,
              newBase + prefix + curB,
              maxMatrixCells,
              depth + 1
            )
          );
        }
        lines.push({
          kind: 'same',
          text: midA[anc.ai],
          oldLine: oldBase + prefix + anc.ai,
          newLine: newBase + prefix + anc.bj,
        });
        curA = anc.ai + 1;
        curB = anc.bj + 1;
      }
      if (curA < midA.length || curB < midB.length) {
        lines.push(
          ...diffRegion(
            midA.slice(curA),
            midB.slice(curB),
            oldBase + prefix + curA,
            newBase + prefix + curB,
            maxMatrixCells,
            depth + 1
          )
        );
      }
    } else {
      lines.push(...diffLargeSliceLinear(midA, midB, oldBase + prefix, newBase + prefix));
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const oldIdx = a.length - suffix + k;
    const newIdx = b.length - suffix + k;
    lines.push({
      kind: 'same',
      text: a[oldIdx],
      oldLine: oldBase + oldIdx,
      newLine: newBase + newIdx,
    });
  }
  return lines;
}

export function computeLineDiff(
  before: string,
  after: string,
  options?: LineDiffOptions
): LineDiffResult {
  const contextLines = options?.contextLines ?? 3;
  const maxMatrixCells = options?.maxMatrixCells ?? 2_500_000;

  const a = splitNormalizedLines(before);
  const b = splitNormalizedLines(after);

  if (before === after) {
    const sameLines: DiffLine[] = a.map((text, idx) => ({
      kind: 'same',
      text,
      oldLine: idx + 1,
      newLine: idx + 1,
    }));
    return {
      identical: true,
      addedCount: 0,
      removedCount: 0,
      unchangedCount: sameLines.length,
      lines: sameLines,
      hunks: [],
    };
  }

  const lines = diffRegion(a, b, 1, 1, maxMatrixCells);

  let addedCount = 0;
  let removedCount = 0;
  let unchangedCount = 0;
  for (const l of lines) {
    if (l.kind === 'add') addedCount += 1;
    else if (l.kind === 'del') removedCount += 1;
    else unchangedCount += 1;
  }

  return {
    identical: addedCount === 0 && removedCount === 0,
    addedCount,
    removedCount,
    unchangedCount,
    lines,
    hunks: buildHunks(lines, contextLines),
  };
}

/* ----------------------------------------------------------------------------
   Intra-line Word/Token Diff (for paired del/add modified lines in CodeDiffView)
   ---------------------------------------------------------------------------- */

export interface InlineDiffSegment {
  text: string;
  changed: boolean;
}

export interface InlineLineDiff {
  before: InlineDiffSegment[];
  after: InlineDiffSegment[];
}

function tokenizeInlineLine(line: string): string[] {
  if (!line) return [];
  // Safari-safe tokenizer (no ES2018 lookbehind): hex colors, words/CSS identifiers, whitespace, CJK chars, punctuation
  const matches = line.match(/#[0-9a-fA-F]{3,8}|[a-zA-Z0-9_-]+|\s+|[\u4e00-\u9fff]|./g);
  return matches || [line];
}

function mergeInlineSegments(raw: InlineDiffSegment[]): InlineDiffSegment[] {
  const out: InlineDiffSegment[] = [];
  for (const seg of raw) {
    if (!seg.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.changed === seg.changed) {
      prev.text += seg.text;
    } else {
      out.push({ text: seg.text, changed: seg.changed });
    }
  }
  return out;
}

/**
 * Computes subtle intra-line token diff segments for a paired `(beforeLine, afterLine)` modification.
 * Returns `null` when lines are identical, empty, or too dissimilar (<20% shared non-whitespace chars)
 * so unrelated replacements avoid visual noise.
 */
export function computeInlineTokenDiff(
  beforeLine: string,
  afterLine: string
): InlineLineDiff | null {
  if (!beforeLine || !afterLine || beforeLine === afterLine) return null;

  const tokA = tokenizeInlineLine(beforeLine);
  const tokB = tokenizeInlineLine(afterLine);
  if (tokA.length === 0 || tokB.length === 0) return null;

  let prefix = 0;
  const minLen = Math.min(tokA.length, tokB.length);
  while (prefix < minLen && tokA[prefix] === tokB[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    tokA[tokA.length - 1 - suffix] === tokB[tokB.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midA = tokA.slice(prefix, tokA.length - suffix);
  const midB = tokB.slice(prefix, tokB.length - suffix);

  const beforeSegs: InlineDiffSegment[] = [];
  const afterSegs: InlineDiffSegment[] = [];

  for (let i = 0; i < prefix; i += 1) {
    beforeSegs.push({ text: tokA[i], changed: false });
    afterSegs.push({ text: tokB[i], changed: false });
  }

  if (midA.length === 0) {
    for (const t of midB) afterSegs.push({ text: t, changed: true });
  } else if (midB.length === 0) {
    for (const t of midA) beforeSegs.push({ text: t, changed: true });
  } else if (midA.length * midB.length <= 25_000) {
    const m = midA.length;
    const n = midB.length;
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOff = i * stride;
      const nextOff = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[rowOff + j] = dp[nextOff + j + 1] + 1;
        } else {
          const down = dp[nextOff + j];
          const right = dp[rowOff + j + 1];
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        beforeSegs.push({ text: midA[i], changed: false });
        afterSegs.push({ text: midB[j], changed: false });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        beforeSegs.push({ text: midA[i], changed: true });
        i += 1;
      } else {
        afterSegs.push({ text: midB[j], changed: true });
        j += 1;
      }
    }
    while (i < m) {
      beforeSegs.push({ text: midA[i], changed: true });
      i += 1;
    }
    while (j < n) {
      afterSegs.push({ text: midB[j], changed: true });
      j += 1;
    }
  } else {
    // Huge minified line fallback: mark only the differing middle span
    beforeSegs.push({ text: midA.join(''), changed: true });
    afterSegs.push({ text: midB.join(''), changed: true });
  }

  for (let k = 0; k < suffix; k += 1) {
    const t = tokA[tokA.length - suffix + k];
    beforeSegs.push({ text: t, changed: false });
    afterSegs.push({ text: t, changed: false });
  }

  const mergedBefore = mergeInlineSegments(beforeSegs);
  const mergedAfter = mergeInlineSegments(afterSegs);

  // Skip noisy inline highlights when two paired lines share <20% non-whitespace characters
  const countNonWs = (segs: InlineDiffSegment[], changed: boolean) =>
    segs
      .filter((s) => s.changed === changed)
      .reduce((sum, s) => sum + s.text.replace(/\s+/g, '').length, 0);
  const unchangedChars = countNonWs(mergedBefore, false);
  const totalBeforeNonWs = unchangedChars + countNonWs(mergedBefore, true);
  const totalAfterNonWs = countNonWs(mergedAfter, false) + countNonWs(mergedAfter, true);
  const maxNonWs = Math.max(totalBeforeNonWs, totalAfterNonWs, 1);
  if (unchangedChars / maxNonWs < 0.2) return null;

  return { before: mergedBefore, after: mergedAfter };
}

/* ============================================================================
   2. Prototype HTML Semantic Visual Diff (Tokens, Colors, Copy, Structure, Craft)
   ============================================================================ */

export interface CssVarEntry {
  name: string;
  value: string;
  isColor: boolean;
}

export interface CssVarChange {
  name: string;
  before: string;
  after: string;
  isColor: boolean;
}

export type CopyRole = '标题' | '按钮' | '导航' | '表单' | '正文';

export interface CopyEntry {
  role: CopyRole;
  text: string;
}

export interface CopyModification {
  role: CopyRole;
  before: string;
  after: string;
}

export interface PrototypeStructureMetrics {
  bytesBefore: number;
  bytesAfter: number;
  bytesDelta: number;
  linesBefore: number;
  linesAfter: number;
  sectionsBefore: number;
  sectionsAfter: number;
  buttonsBefore: number;
  buttonsAfter: number;
  inputsBefore: number;
  inputsAfter: number;
  svgsBefore: number;
  svgsAfter: number;
  mediaQueriesBefore: number;
  mediaQueriesAfter: number;
  cssRulesBefore: number;
  cssRulesAfter: number;
  scriptChanged: boolean;
}

export interface CraftRuleUpdate {
  id: string;
  severity: AntiSlopFinding['severity'];
  title: string;
  beforeMessage: string;
  afterMessage: string;
  beforeCount: number;
  afterCount: number;
  beforeMetric?: number;
  afterMetric?: number;
}

export interface PrototypeCraftDelta {
  beforeP0: number;
  afterP0: number;
  beforeP1: number;
  afterP1: number;
  fixed: AntiSlopFinding[];
  introduced: AntiSlopFinding[];
  updated: CraftRuleUpdate[];
}

export interface PrototypeViewStatesDiff {
  before: PrototypeViewState[];
  after: PrototypeViewState[];
  added: PrototypeViewState[];
  removed: PrototypeViewState[];
  hasJsHookBefore: boolean;
  hasJsHookAfter: boolean;
}

export interface PrototypeNavLinksDiff {
  before: string[];
  after: string[];
  added: string[];
  removed: string[];
}

export interface PrototypeSemanticDiff {
  identical: boolean;
  tokens: {
    changed: CssVarChange[];
    added: CssVarEntry[];
    removed: CssVarEntry[];
    totalChanges: number;
  };
  palette: {
    added: string[];
    removed: string[];
    totalAdded: number;
    totalRemoved: number;
  };
  copy: {
    modified: CopyModification[];
    added: CopyEntry[];
    removed: CopyEntry[];
    modifiedCount: number;
    addedCount: number;
    removedCount: number;
    totalChanges: number;
  };
  structure: PrototypeStructureMetrics;
  craft: PrototypeCraftDelta;
  viewStates: PrototypeViewStatesDiff;
  navLinks: PrototypeNavLinksDiff;
  summaryHighlights: string[];
}

function isCssColorLiteral(value: string): boolean {
  const v = value.trim();
  return (
    /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v) ||
    /^rgba?\(\s*[\d.,%\s/]+\)$/i.test(v) ||
    /^hsla?\(\s*[\d.,%\s/degturnrad]+\)$/i.test(v)
  );
}

function normalizeHexColor(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(lower)) {
    return `#${lower[1]}${lower[1]}${lower[2]}${lower[2]}${lower[3]}${lower[3]}`;
  }
  return lower;
}

function extractStylesheetText(html: string): string {
  if (!html) return '';
  const blocks: string[] = [];
  const re = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    blocks.push(m[1]);
  }
  return blocks.join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
}

interface DirectEditDiffOp {
  id: string;
  tag?: string;
  beforeText?: string;
  beforeSegments?: Record<string, string>;
  text?: string;
  textSegments?: Record<string, string>;
  styles?: Record<string, string>;
  attrs?: Record<string, string>;
  outerHtml?: string;
  removed?: boolean;
}

function parseDirectEditOpsForDiff(html: string): DirectEditDiffOp[] {
  if (!html || !html.includes('__OD_DIRECT_EDIT_OPS__')) return [];
  const match = html.match(
    /\/\*__OD_OPS_START__\*\/\s*var __OD_DIRECT_EDIT_OPS__\s*=\s*(\[[\s\S]*?\]);\s*\/\*__OD_OPS_END__\*\//
  );
  if (!match?.[1]) return [];
  try {
    const parsed = JSON.parse(match[1]);
    return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item.id === 'string') : [];
  } catch {
    return [];
  }
}

function extractInlineStyleDeclarations(html: string): string {
  if (!html) return '';
  const stripped = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  const parts: string[] = [];
  const re = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const decl = (m[1] ?? m[2] ?? '').trim();
    if (decl) parts.push(decl);
  }
  for (const op of parseDirectEditOpsForDiff(html)) {
    if (op.id.startsWith('od-dyn:') && op.styles) {
      for (const [k, v] of Object.entries(op.styles)) {
        if (v && v.trim()) parts.push(`${k}: ${v.trim()}`);
      }
    }
  }
  return parts.join('; ');
}

function collectCssVarsFromBody(body: string, target: Map<string, string>, overwrite: boolean) {
  const re = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+)(?:;|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const name = m[1].trim();
    const val = m[2].replace(/\s+/g, ' ').trim();
    if (name && val && (overwrite || !target.has(name))) {
      target.set(name, val);
    }
  }
}

function extractCssVariables(css: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!css) return map;

  // Pass 1: Extract top-level :root blocks (ignoring @media/theme overrides so dark-mode blocks don't clobber base tokens)
  let depth = 0;
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '{') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (depth === 0) {
      const rest = css.slice(i);
      const rootMatch = rest.match(/^:root\s*\{/);
      if (rootMatch) {
        const bodyStart = i + rootMatch[0].length;
        let bodyEnd = bodyStart;
        let innerDepth = 1;
        while (bodyEnd < css.length && innerDepth > 0) {
          if (css[bodyEnd] === '{') innerDepth += 1;
          else if (css[bodyEnd] === '}') innerDepth -= 1;
          bodyEnd += 1;
        }
        const rootBody = css.slice(bodyStart, Math.max(bodyStart, bodyEnd - 1));
        collectCssVarsFromBody(rootBody, map, true);
        i = bodyEnd;
        continue;
      }
    }
    i += 1;
  }

  // Pass 2: Pick up any custom properties declared outside top-level :root without clobbering :root base values
  const allBlocksRe = /\{([^{}]*)\}/g;
  let bm: RegExpExecArray | null;
  while ((bm = allBlocksRe.exec(css)) !== null) {
    collectCssVarsFromBody(bm[1], map, false);
  }
  return map;
}

function extractPaletteColors(css: string, inlineStyles = ''): Set<string> {
  const out = new Set<string>();
  const combined = inlineStyles ? `${css}\n${inlineStyles}` : css;
  // Strip ID selectors (#foo) by only matching hex colors after CSS property delimiters (`:`, `,`, `(`, whitespace inside decl)
  const declRe = /:\s*([^;{}]+)/g;
  let dm: RegExpExecArray | null;
  while ((dm = declRe.exec(combined)) !== null) {
    const val = dm[1];
    const hexRe = /#(?:[0-9a-f]{6}|[0-9a-f]{3})\b/gi;
    let hm: RegExpExecArray | null;
    while ((hm = hexRe.exec(val)) !== null) {
      out.add(normalizeHexColor(hm[0]));
    }
  }
  return out;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&middot;/gi, '·')
    .replace(/&mdash;/gi, '—')
    .replace(/&rarr;/gi, '→')
    .replace(/&larr;/gi, '←');
}

function tagToCopyRole(tag: string): CopyRole {
  const t = tag.toLowerCase();
  if (t === 'h1' || t === 'h2' || t === 'h3' || t === 'h4' || t === 'title') return '标题';
  if (t === 'button') return '按钮';
  if (t === 'a') return '导航';
  if (t === 'label') return '表单';
  return '正文';
}

function extractVisibleCopy(html: string): CopyEntry[] {
  if (!html) return [];
  const cleaned = html
    .replace(/<!--[\s\S]*?<\/?-->|<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ');

  const entries: CopyEntry[] = [];
  const seen = new Set<string>();

  const tagRe = /<(title|h1|h2|h3|h4|button|a|label|th|p|li|figcaption|summary)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(cleaned)) !== null && entries.length < 180) {
    const role = tagToCopyRole(m[1]);
    const stripped = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    if (stripped.length < 2 || stripped.length > 220) continue;
    if (/^[\s·•\-—/|·,.;:!?()[\]{}]+$/.test(stripped)) continue;
    const key = `${role}::${stripped}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ role, text: stripped });
  }

  // Also capture input placeholders
  const placeholderRe = /<(?:input|textarea)\b[^>]*\bplaceholder\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi;
  while ((m = placeholderRe.exec(cleaned)) !== null && entries.length < 200) {
    const txt = decodeHtmlEntities((m[1] || m[2] || '').trim());
    if (txt.length < 2) continue;
    const key = `表单::${txt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ role: '表单', text: txt });
  }

  return entries;
}

function extractScriptsText(html: string): string {
  if (!html) return '';
  const parts: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (/\bdata-od-direct-edits\b/i.test(m[1] || '')) continue;
    parts.push(m[2].trim());
  }
  return parts.join('\n');
}

function countTagMatches(html: string, re: RegExp): number {
  const m = html.match(re);
  return m ? m.length : 0;
}

export function analyzePrototypeDiff(
  beforeHtml: string,
  afterHtml: string
): PrototypeSemanticDiff {
  const aHtml = beforeHtml || '';
  const bHtml = afterHtml || '';
  const identical = aHtml === bHtml;

  const cssA = extractStylesheetText(aHtml);
  const cssB = extractStylesheetText(bHtml);
  const varsA = extractCssVariables(cssA);
  const varsB = extractCssVariables(cssB);

  const tokenChanged: CssVarChange[] = [];
  const tokenAdded: CssVarEntry[] = [];
  const tokenRemoved: CssVarEntry[] = [];

  for (const [name, valA] of varsA.entries()) {
    const valB = varsB.get(name);
    if (valB === undefined) {
      tokenRemoved.push({ name, value: valA, isColor: isCssColorLiteral(valA) });
    } else if (valA !== valB) {
      tokenChanged.push({
        name,
        before: valA,
        after: valB,
        isColor: isCssColorLiteral(valA) || isCssColorLiteral(valB),
      });
    }
  }
  for (const [name, valB] of varsB.entries()) {
    if (!varsA.has(name)) {
      tokenAdded.push({ name, value: valB, isColor: isCssColorLiteral(valB) });
    }
  }

  const colorsA = extractPaletteColors(cssA, extractInlineStyleDeclarations(aHtml));
  const colorsB = extractPaletteColors(cssB, extractInlineStyleDeclarations(bHtml));
  const allPaletteAdded = Array.from(colorsB).filter((c) => !colorsA.has(c));
  const allPaletteRemoved = Array.from(colorsA).filter((c) => !colorsB.has(c));
  const paletteAdded = allPaletteAdded.slice(0, 16);
  const paletteRemoved = allPaletteRemoved.slice(0, 16);

  // Visible copy diff via LCS on static role::text lines
  const copyA = extractVisibleCopy(aHtml);
  const copyB = extractVisibleCopy(bHtml);
  const copyDiff = computeLineDiff(
    copyA.map((c) => `${c.role}\t${c.text}`).join('\n'),
    copyB.map((c) => `${c.role}\t${c.text}`).join('\n')
  );

  const rawDels: CopyEntry[] = [];
  const rawAdds: CopyEntry[] = [];
  const modified: CopyModification[] = [];
  const added: CopyEntry[] = [];
  const removed: CopyEntry[] = [];

  const flushRun = () => {
    const usedAdd = new Set<number>();
    for (const del of rawDels) {
      const matchIdx = rawAdds.findIndex((add, idx) => !usedAdd.has(idx) && add.role === del.role);
      if (matchIdx >= 0) {
        usedAdd.add(matchIdx);
        modified.push({ role: del.role, before: del.text, after: rawAdds[matchIdx].text });
      } else {
        removed.push(del);
      }
    }
    rawAdds.forEach((add, idx) => {
      if (!usedAdd.has(idx)) added.push(add);
    });
    rawDels.length = 0;
    rawAdds.length = 0;
  };

  for (const line of copyDiff.lines) {
    if (line.kind === 'same') {
      flushRun();
      continue;
    }
    const tabIdx = line.text.indexOf('\t');
    if (tabIdx < 0) continue;
    const role = line.text.slice(0, tabIdx) as CopyRole;
    const text = line.text.slice(tabIdx + 1);
    if (!text) continue;
    if (line.kind === 'del') rawDels.push({ role, text });
    else rawAdds.push({ role, text });
  }
  flushRun();

  // Merge exact element-keyed copy deltas from persisted dynamic subtree direct edits (`od-dyn:...`)
  const opsA = new Map(
    parseDirectEditOpsForDiff(aHtml)
      .filter((op) => op.id.startsWith('od-dyn:'))
      .map((op) => [op.id, op] as const)
  );
  const opsB = new Map(
    parseDirectEditOpsForDiff(bHtml)
      .filter((op) => op.id.startsWith('od-dyn:'))
      .map((op) => [op.id, op] as const)
  );
  const normalizeDynCopy = (val: string | undefined): string | undefined => {
    if (typeof val !== 'string') return undefined;
    const trimmed = val.replace(/\s+/g, ' ').trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
  const recordElementCopyDelta = (
    role: CopyRole,
    rawBefore: string | undefined,
    rawAfter: string | undefined
  ) => {
    const normA = normalizeDynCopy(rawBefore);
    const normB = normalizeDynCopy(rawAfter);
    if (normA === normB) return;
    if (normA && normB) {
      modified.push({ role, before: normA, after: normB });
    } else if (normA && !normB) {
      removed.push({ role, text: normA });
    } else if (!normA && normB) {
      added.push({ role, text: normB });
    }
  };
  const allDynIds = Array.from(new Set<string>([...opsA.keys(), ...opsB.keys()])).sort();
  for (const dynId of allDynIds) {
    const oa = opsA.get(dynId);
    const ob = opsB.get(dynId);
    const role = tagToCopyRole(ob?.tag || oa?.tag || 'span');
    const hasSegmentPayload = Boolean(
      (oa?.textSegments && Object.keys(oa.textSegments).length > 0) ||
        (ob?.textSegments && Object.keys(ob.textSegments).length > 0)
    );
    if (!hasSegmentPayload) {
      const baseText = oa?.beforeText ?? ob?.beforeText;
      const effTextA = oa?.removed ? undefined : (oa?.text !== undefined ? oa.text : baseText);
      const effTextB = ob?.removed ? undefined : (ob?.text !== undefined ? ob.text : baseText);
      recordElementCopyDelta(role, effTextA, effTextB);
    }

    const segKeys = Array.from(
      new Set<string>([
        ...Object.keys(oa?.textSegments || {}),
        ...Object.keys(ob?.textSegments || {}),
      ])
    ).sort((x, y) => Number(x) - Number(y));
    for (const sk of segKeys) {
      const baseSeg = oa?.beforeSegments?.[sk] ?? ob?.beforeSegments?.[sk];
      const effSegA = oa?.removed
        ? undefined
        : oa?.textSegments?.[sk] !== undefined
          ? oa.textSegments[sk]
          : baseSeg;
      const effSegB = ob?.removed
        ? undefined
        : ob?.textSegments?.[sk] !== undefined
          ? ob.textSegments[sk]
          : baseSeg;
      recordElementCopyDelta(role, effSegA, effSegB);
    }
  }

  const totalCopyChanges = modified.length + added.length + removed.length;

  // Structure & interactive counts
  const noScriptA = aHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const noScriptB = bHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const structure: PrototypeStructureMetrics = {
    bytesBefore: aHtml.length,
    bytesAfter: bHtml.length,
    bytesDelta: bHtml.length - aHtml.length,
    linesBefore: aHtml ? aHtml.split('\n').length : 0,
    linesAfter: bHtml ? bHtml.split('\n').length : 0,
    sectionsBefore: countTagMatches(noScriptA, /<(?:section|article|main|aside|header|footer|nav)\b/gi),
    sectionsAfter: countTagMatches(noScriptB, /<(?:section|article|main|aside|header|footer|nav)\b/gi),
    buttonsBefore: countTagMatches(noScriptA, /<button\b/gi),
    buttonsAfter: countTagMatches(noScriptB, /<button\b/gi),
    inputsBefore: countTagMatches(noScriptA, /<(?:input|textarea|select)\b/gi),
    inputsAfter: countTagMatches(noScriptB, /<(?:input|textarea|select)\b/gi),
    svgsBefore: countTagMatches(noScriptA, /<svg\b/gi),
    svgsAfter: countTagMatches(noScriptB, /<svg\b/gi),
    mediaQueriesBefore: countTagMatches(cssA, /@media\b/gi),
    mediaQueriesAfter: countTagMatches(cssB, /@media\b/gi),
    cssRulesBefore: countTagMatches(cssA, /\{/g),
    cssRulesAfter: countTagMatches(cssB, /\{/g),
    scriptChanged: extractScriptsText(aHtml) !== extractScriptsText(bHtml),
  };

  // Anti-slop craft audit delta (deduplicated strictly by rule `id` so updated metrics
  // never falsely show up as both "fixed" and "introduced" for the same rule)
  const findingsA = aHtml.trim() ? lintPrototypeAntiSlop(aHtml) : [];
  const findingsB = bHtml.trim() ? lintPrototypeAntiSlop(bHtml) : [];

  const groupFindingsByRuleId = (list: AntiSlopFinding[]) => {
    const map = new Map<string, AntiSlopFinding[]>();
    for (const f of list) {
      const arr = map.get(f.id);
      if (arr) arr.push(f);
      else map.set(f.id, [f]);
    }
    return map;
  };

  const mapA = groupFindingsByRuleId(findingsA);
  const mapB = groupFindingsByRuleId(findingsB);
  const fixed: AntiSlopFinding[] = [];
  const introduced: AntiSlopFinding[] = [];
  const updated: CraftRuleUpdate[] = [];

  for (const [id, listA] of mapA.entries()) {
    const listB = mapB.get(id);
    if (!listB) {
      fixed.push(listA[0]);
      continue;
    }
    const firstA = listA[0];
    const firstB = listB[0];
    const countChanged = listA.length !== listB.length;
    const messageChanged =
      listA.map((x) => x.message).join('\n') !== listB.map((x) => x.message).join('\n');
    if (countChanged || messageChanged) {
      // Extract primary numeric delta (supporting integers, decimals like 1.05 -> 1.1, and negatives like -0.04 -> -0.02)
      let beforeMetric: number | undefined;
      let afterMetric: number | undefined;
      const numRe = /-?\d+(?:\.\d+)?/g;
      if (firstA.message.replace(numRe, '#') === firstB.message.replace(numRe, '#')) {
        const numsA = firstA.message.match(numRe) || [];
        const numsB = firstB.message.match(numRe) || [];
        for (let k = 0; k < Math.min(numsA.length, numsB.length); k += 1) {
          if (numsA[k] !== numsB[k]) {
            beforeMetric = Number(numsA[k]);
            afterMetric = Number(numsB[k]);
            break;
          }
        }
      }
      updated.push({
        id,
        severity: firstB.severity,
        title: firstB.title,
        beforeMessage: firstA.message,
        afterMessage: firstB.message,
        beforeCount: listA.length,
        afterCount: listB.length,
        beforeMetric,
        afterMetric,
      });
    }
  }

  for (const [id, listB] of mapB.entries()) {
    if (!mapA.has(id)) {
      introduced.push(listB[0]);
    }
  }

  const craft: PrototypeCraftDelta = {
    beforeP0: findingsA.filter((f) => f.severity === 'P0').length,
    afterP0: findingsB.filter((f) => f.severity === 'P0').length,
    beforeP1: findingsA.filter((f) => f.severity === 'P1').length,
    afterP1: findingsB.filter((f) => f.severity === 'P1').length,
    fixed,
    introduced,
    updated,
  };

  const stateInfoA = detectHtmlDeclarativeViewStates(aHtml);
  const stateInfoB = detectHtmlDeclarativeViewStates(bHtml);
  const stateSetA = new Set(stateInfoA.states);
  const stateSetB = new Set(stateInfoB.states);
  const viewStates: PrototypeViewStatesDiff = {
    before: stateInfoA.states,
    after: stateInfoB.states,
    added: stateInfoB.states.filter((s) => !stateSetA.has(s)),
    removed: stateInfoA.states.filter((s) => !stateSetB.has(s)),
    hasJsHookBefore: stateInfoA.hasJsHook,
    hasJsHookAfter: stateInfoB.hasJsHook,
  };

  const navTargetsA = extractHtmlNavTargets(aHtml);
  const navTargetsB = extractHtmlNavTargets(bHtml);
  const navSetA = new Set(navTargetsA);
  const navSetB = new Set(navTargetsB);
  const navLinks: PrototypeNavLinksDiff = {
    before: navTargetsA,
    after: navTargetsB,
    added: navTargetsB.filter((fp) => !navSetA.has(fp)),
    removed: navTargetsA.filter((fp) => !navSetB.has(fp)),
  };

  const totalTokenChanges = tokenChanged.length + tokenAdded.length + tokenRemoved.length;
  const totalPaletteAdded = allPaletteAdded.length;
  const totalPaletteRemoved = allPaletteRemoved.length;

  const summaryHighlights: string[] = [];
  if (identical) {
    summaryHighlights.push('两个版本内容完全一致');
  } else {
    if (viewStates.added.length > 0 || viewStates.removed.length > 0) {
      const parts: string[] = [];
      if (viewStates.added.length > 0) parts.push(`+${viewStates.added.length}`);
      if (viewStates.removed.length > 0) parts.push(`-${viewStates.removed.length}`);
      summaryHighlights.push(`原生业务态 ${parts.join('/')}`);
    } else if (viewStates.hasJsHookBefore !== viewStates.hasJsHookAfter) {
      summaryHighlights.push(viewStates.hasJsHookAfter ? '+ JS 业务态钩子' : '- JS 业务态钩子');
    }
    if (navLinks.added.length > 0 || navLinks.removed.length > 0) {
      const parts: string[] = [];
      if (navLinks.added.length > 0) parts.push(`+${navLinks.added.length}`);
      if (navLinks.removed.length > 0) parts.push(`-${navLinks.removed.length}`);
      summaryHighlights.push(`跨页跳转 ${parts.join('/')}`);
    }
    if (totalTokenChanges > 0) summaryHighlights.push(`设计变量 ${totalTokenChanges} 处调整`);
    const paletteTotal = totalPaletteAdded + totalPaletteRemoved;
    if (paletteTotal > 0) summaryHighlights.push(`色板变化 ${paletteTotal} 色`);
    if (totalCopyChanges > 0) summaryHighlights.push(`页面文案 ${totalCopyChanges} 处变更`);
    const btnDelta = structure.buttonsAfter - structure.buttonsBefore;
    if (btnDelta !== 0) {
      summaryHighlights.push(`交互按钮 ${btnDelta > 0 ? `+${btnDelta}` : btnDelta}`);
    }
    const mqDelta = structure.mediaQueriesAfter - structure.mediaQueriesBefore;
    if (mqDelta !== 0) {
      summaryHighlights.push(`响应式断点 ${mqDelta > 0 ? `+${mqDelta}` : mqDelta}`);
    }
    if (craft.beforeP0 !== craft.afterP0) {
      summaryHighlights.push(`质感 P0: ${craft.beforeP0} → ${craft.afterP0}`);
    }
    if (structure.scriptChanged && summaryHighlights.length < 4) {
      summaryHighlights.push('交互脚本逻辑已更新');
    }
    if (summaryHighlights.length === 0) {
      const cssDelta = structure.cssRulesAfter - structure.cssRulesBefore;
      summaryHighlights.push(
        cssDelta !== 0
          ? `样式规则 ${cssDelta > 0 ? `+${cssDelta}` : cssDelta}`
          : '样式与布局细节微调'
      );
    }
  }

  return {
    identical,
    tokens: {
      changed: tokenChanged.slice(0, 40),
      added: tokenAdded.slice(0, 24),
      removed: tokenRemoved.slice(0, 24),
      totalChanges: totalTokenChanges,
    },
    palette: {
      added: paletteAdded,
      removed: paletteRemoved,
      totalAdded: totalPaletteAdded,
      totalRemoved: totalPaletteRemoved,
    },
    copy: {
      modified: modified.slice(0, 30),
      added: added.slice(0, 30),
      removed: removed.slice(0, 30),
      modifiedCount: modified.length,
      addedCount: added.length,
      removedCount: removed.length,
      totalChanges: totalCopyChanges,
    },
    structure,
    craft,
    viewStates,
    navLinks,
    summaryHighlights: summaryHighlights.slice(0, 4),
  };
}

function normalizeStaticVisualHtmlSignature(html: string): string {
  if (!html || !html.trim()) return '';
  const stylesheetText = extractStylesheetText(html);
  const stylesReferenceDataNavTarget = /\[\s*data-nav-target\s*[=~|^$*\]]/i.test(stylesheetText);
  const stylesReferenceHref = /\[\s*href\s*[=~|^$*\]]/i.test(stylesheetText);
  let stripped = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/\s+on[a-zA-Z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/g, '');
  if (!stylesReferenceDataNavTarget) {
    stripped = stripped.replace(/\s+data-nav-target\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  }
  if (!stylesReferenceHref) {
    stripped = stripped.replace(
      /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
      (full, dq?: string, sq?: string) => {
        const val = (dq ?? sq ?? '').trim();
        if (!val || /^(?:https?:|mailto:|tel:)/i.test(val)) {
          return full;
        }
        return ' href=""';
      }
    );
  }
  const dynOpsSig = JSON.stringify(
    parseDirectEditOpsForDiff(html)
      .filter((op) => op.id.startsWith('od-dyn:'))
      .map((op) => ({
        id: op.id,
        text: op.text,
        textSegments: op.textSegments,
        styles: op.styles,
        attrs: op.attrs,
        outerHtml: op.outerHtml,
        removed: op.removed,
      }))
  );
  const baseSig = stripped.replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim();
  return dynOpsSig === '[]' ? baseSig : `${baseSig}<!--od-dyn:${dynOpsSig}-->`;
}

/**
 * Returns `true` when two non-empty prototype HTML snapshots render identical static visuals
 * (identical CSS rules, tokens, inline styles, DOM hierarchy, classes, SVGs, and visible copy),
 * differing only in `<script>` logic, HTML comments, inline `on*` handlers, or cross-page nav targets.
 */
export function arePrototypeStaticVisualsEquivalent(
  beforeHtml: string,
  afterHtml: string
): boolean {
  const a = (beforeHtml || '').trim();
  const b = (afterHtml || '').trim();
  if (!a || !b) return false;
  if (a === b) return true;
  return normalizeStaticVisualHtmlSignature(a) === normalizeStaticVisualHtmlSignature(b);
}

/**
 * Builds a concise human-readable 1-line delta summary comparing `current` against `predecessor`
 * (e.g. `较上一版：调整 3 处文案 · 2 处配色` or `较上一版：更新了交互跳转逻辑`).
 */
export function summarizeVersionDeltaConcise(
  current: ArtifactVersionRecord | null | undefined,
  predecessor: ArtifactVersionRecord | null | undefined,
  locale: UiLocale = 'zh'
): string | null {
  if (!current || !predecessor) return null;
  if (current.contentOmitted || predecessor.contentOmitted) return null;
  const isEn = locale === 'en';

  if (current.kind === 'excalidraw_scene' && predecessor.kind === 'excalidraw_scene') {
    const diff = analyzeSketchDiff(predecessor.content, current.content);
    if (diff.identical) {
      return isEn ? 'vs prev: Identical wireframe' : '较上一版：画布结构一致';
    }
    const parts: string[] = [];
    if (diff.added.length > 0) {
      parts.push(
        isEn
          ? `+${diff.added.length} ${diff.added.length === 1 ? 'element' : 'elements'}`
          : `新增 ${diff.added.length} 处元素`
      );
    }
    if (diff.modified.length > 0) {
      parts.push(
        isEn
          ? `${diff.modified.length} ${diff.modified.length === 1 ? 'element' : 'elements'} edited`
          : `调整 ${diff.modified.length} 处元素`
      );
    }
    if (diff.removed.length > 0) {
      parts.push(
        isEn
          ? `-${diff.removed.length} ${diff.removed.length === 1 ? 'element' : 'elements'}`
          : `移除 ${diff.removed.length} 处元素`
      );
    }
    return isEn
      ? `vs prev: ${parts.slice(0, 2).join(' · ') || 'Wireframe layout refined'}`
      : `较上一版：${parts.slice(0, 2).join(' · ') || '微调线框布局'}`;
  }

  if (current.kind === 'excalidraw_scene' || predecessor.kind === 'excalidraw_scene') {
    return null;
  }

  const beforeHtml = predecessor.content || '';
  const afterHtml = current.content || '';
  if (beforeHtml === afterHtml) {
    return isEn ? 'vs prev: Identical content' : '较上一版：内容完全一致';
  }

  const diff = analyzePrototypeDiff(beforeHtml, afterHtml);
  const staticVisualsEqual = arePrototypeStaticVisualsEquivalent(beforeHtml, afterHtml);

  if (staticVisualsEqual) {
    const navDelta = diff.navLinks.added.length + diff.navLinks.removed.length;
    if (navDelta > 0) {
      return isEn ? 'vs prev: Updated navigation logic' : '较上一版：更新了交互跳转逻辑';
    }
    if (diff.viewStates.hasJsHookBefore !== diff.viewStates.hasJsHookAfter) {
      return isEn ? 'vs prev: Updated view-state logic' : '较上一版：更新了业务态切换逻辑';
    }
    return isEn ? 'vs prev: Updated interaction logic' : '较上一版：更新了交互跳转逻辑';
  }

  const parts: string[] = [];
  if (diff.copy.totalChanges > 0) {
    if (diff.copy.modifiedCount === 0 && diff.copy.removedCount === 0 && diff.copy.addedCount > 0) {
      parts.push(
        isEn
          ? `+${diff.copy.addedCount} copy ${diff.copy.addedCount === 1 ? 'string' : 'strings'}`
          : `新增 ${diff.copy.addedCount} 处文案`
      );
    } else {
      parts.push(
        isEn
          ? `${diff.copy.totalChanges} copy ${diff.copy.totalChanges === 1 ? 'edit' : 'edits'}`
          : `调整 ${diff.copy.totalChanges} 处文案`
      );
    }
  }

  const colorTokenChanges =
    diff.tokens.changed.filter((t) => t.isColor).length +
    diff.tokens.added.filter((t) => t.isColor).length +
    diff.tokens.removed.filter((t) => t.isColor).length;
  const paletteDelta = diff.palette.totalAdded + diff.palette.totalRemoved;
  const colorCount = Math.max(colorTokenChanges, paletteDelta);
  if (colorCount > 0) {
    parts.push(
      isEn
        ? `${colorCount} ${colorCount === 1 ? 'color' : 'colors'}`
        : `${parts.length === 0 ? '调整 ' : ''}${colorCount} 处配色`
    );
  } else if (diff.tokens.totalChanges > 0) {
    parts.push(
      isEn
        ? `${diff.tokens.totalChanges} ${diff.tokens.totalChanges === 1 ? 'token' : 'tokens'}`
        : `${parts.length === 0 ? '调整 ' : ''}${diff.tokens.totalChanges} 处设计变量`
    );
  }

  if (parts.length < 2) {
    const stateDelta = diff.viewStates.added.length + diff.viewStates.removed.length;
    if (stateDelta > 0) {
      parts.push(
        isEn
          ? `${stateDelta} view ${stateDelta === 1 ? 'state' : 'states'}`
          : `更新 ${stateDelta} 处视图态`
      );
    }
  }

  if (parts.length < 2) {
    const navDelta = diff.navLinks.added.length + diff.navLinks.removed.length;
    if (navDelta > 0) {
      parts.push(isEn ? 'Cross-page links' : '更新跨页跳转');
    }
  }

  if (parts.length < 2) {
    const secDelta = diff.structure.sectionsAfter - diff.structure.sectionsBefore;
    const btnDelta = diff.structure.buttonsAfter - diff.structure.buttonsBefore;
    if (secDelta !== 0 || btnDelta !== 0) {
      parts.push(isEn ? 'Layout structure' : '调整布局结构');
    } else if (diff.structure.scriptChanged && parts.length === 0) {
      parts.push(isEn ? 'Updated interaction logic' : '更新了交互跳转逻辑');
    }
  }

  if (parts.length === 0) {
    parts.push(isEn ? 'Refined styling & typography' : '微调样式与排版细节');
  }

  return isEn ? `vs prev: ${parts.slice(0, 2).join(' · ')}` : `较上一版：${parts.slice(0, 2).join(' · ')}`;
}

/* ============================================================================
   3. Excalidraw Sketch Spatial & Semantic Diff
   ============================================================================ */

export function extractNormalizedSketchItems(sketchJson?: string): NormalizedSketchItem[] {
  if (!sketchJson) return [];
  const cleaned = sanitizeExcalidrawSceneJson(sketchJson).json;
  return extractNormalizedSketchItemsRaw(cleaned);
}

export function analyzeSketchDiff(
  beforeJson: string,
  afterJson: string
): SketchSemanticDiff {
  const cleanBefore = sanitizeExcalidrawSceneJson(beforeJson).json;
  const cleanAfter = sanitizeExcalidrawSceneJson(afterJson).json;
  const beforeShapes = extractNormalizedSketchItemsRaw(cleanBefore);
  const afterShapes = extractNormalizedSketchItemsRaw(cleanAfter);
  const revA = computeSketchContentRev(cleanBefore);
  const revB = computeSketchContentRev(cleanAfter);
  const isRawA = isRawSketchSkeleton(cleanBefore);
  const isRawB = isRawSketchSkeleton(cleanAfter);
  return analyzeSketchItemsDiff({
    beforeShapes,
    afterShapes,
    revA,
    revB,
    isRawA,
    isRawB,
  });
}

/**
 * Stably sorts labeled wireframe elements ahead of unnamed primitives so semantic summaries
 * surface meaningful named components first.
 */
export function sortSketchItemsLabeledFirst(
  items: NormalizedSketchItem[]
): NormalizedSketchItem[] {
  return [...items].sort(
    (a, b) => Number(Boolean(b.label.trim())) - Number(Boolean(a.label.trim()))
  );
}

export function formatSketchReadableLines(
  sketchJson?: string,
  locale: UiLocale = 'zh'
): string {
  const items = extractNormalizedSketchItems(sketchJson);
  if (items.length === 0) {
    return locale === 'en' ? '(Empty wireframe canvas)' : '（空白草图画布）';
  }
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  return sorted.map((it) => formatSingleSketchItemLine(it, locale)).join('\n');
}

/* ============================================================================
   4. True Git-Graph Version Tree Layout & Micro-Edit Burst Collapsing
   ============================================================================ */

export interface BranchCurveEdge {
  fromLane: number;
  toLane: number;
  color: string;
}

export interface VersionNodeMeta {
  version: ArtifactVersionRecord;
  matchesLive: boolean;
  isHead: boolean;
  isBranchPoint: boolean;
  isForkRoot: boolean;
  isBackup: boolean;
  /** True for prototype snapshots whose filePath no longer exists in live `currentFiles` */
  isRemovedFromLive?: boolean;
  /** Count of distinct pages sharing this snapshot's `groupId` (when > 1) */
  groupSize?: number;
  childrenCount: number;
  sizeBytes: number;
  sketchElementCount?: number;
}

export interface VersionTreeGraphRow {
  kind: 'version';
  id: string;
  meta: VersionNodeMeta;
  lane: number;
  color: string;
  hasLineAbove: boolean;
  hasLineBelow: boolean;
  passThroughLanes: Array<{ lane: number; color: string }>;
  incomingCurves: BranchCurveEdge[];
  outgoingCurve: BranchCurveEdge | null;
}

export interface VersionTreeBurstRow {
  kind: 'burst';
  id: string;
  versions: ArtifactVersionRecord[];
  branchName: string;
  filePath: string;
  stage: StageMode;
  lane: number;
  color: string;
  hasLineAbove: boolean;
  hasLineBelow: boolean;
  passThroughLanes: Array<{ lane: number; color: string }>;
  incomingCurves: BranchCurveEdge[];
  outgoingCurve: BranchCurveEdge | null;
}

export interface VersionTreeGroupRow {
  kind: 'group';
  id: string;
  groupId: string;
  groupLabel: string;
  versions: ArtifactVersionRecord[];
  metas: VersionNodeMeta[];
  hasPinnedMember: boolean;
  lane: number;
  color: string;
  hasLineAbove: boolean;
  hasLineBelow: boolean;
  passThroughLanes: Array<{ lane: number; color: string }>;
  incomingCurves: BranchCurveEdge[];
  outgoingCurve: BranchCurveEdge | null;
}

export type VersionTreeRow = VersionTreeGraphRow | VersionTreeBurstRow | VersionTreeGroupRow;

export interface VersionAuthorOption {
  key: string;
  userId?: string;
  name: string;
  count: number;
}

export function getVersionAuthorKey(
  v: Pick<ArtifactVersionRecord, 'createdByUserId' | 'createdByName'>
): string | null {
  const uid = (v.createdByUserId || '').trim();
  if (uid) return `uid:${uid}`;
  const name = (v.createdByName || '').trim();
  if (name) return `name:${name}`;
  return null;
}

export interface VersionTreeOptions {
  currentFiles?: Record<string, string>;
  currentSketchJson?: string;
  activeVersionByKey?: Record<string, string>;
  /** Current workspace stage for resolving the single `activeCanvasVersionId` anchor */
  activeStage?: StageMode;
  /** Current workspace prototype screen filePath for resolving `activeCanvasVersionId` */
  activeScreenFilePath?: string;
  /** Optional screen metadata (order + Chinese titles) for multi-page ordering & search */
  screens?: Array<Pick<ScreenSpec, 'filePath' | 'title' | 'code'>>;
  filterStage?: 'all' | 'prototype' | 'sketch';
  filterFilePath?: string;
  filterBranch?: string;
  filterAuthor?: string;
  onlyPinned?: boolean;
  hideBackups?: boolean;
  collapseMicroEdits?: boolean;
  /** Collapses multi-page `groupId` snapshots into a single batch row in `全部页面` view (default: true) */
  collapseGroups?: boolean;
  expandedBurstIds?: Set<string>;
  searchQuery?: string;
}

export interface VersionTreeGraphResult {
  rows: VersionTreeRow[];
  maxLanes: number;
  branches: string[];
  filePaths: string[];
  authors: VersionAuthorOption[];
  totalCount: number;
  filteredCount: number;
  backupCount: number;
  pinnedCount: number;
  branchCount: number;
  customBranchCount: number;
  hasCustomBranches: boolean;
  activeCanvasVersionId: string | null;
  metaById: Map<string, VersionNodeMeta>;
  hasUnsavedLiveChanges: Record<string, boolean>;
}

const STUDIO_TRUNK_BRANCHES = RESERVED_AUTO_BRANCHES;

// Restrained architectural drafting palette (zero neon AI purple)
const FORK_PALETTE = [
  '#b84a27', // studio vermilion
  '#2f5d8a', // blueprint slate
  '#0f766e', // mineral teal
  '#a16207', // warm ochre
  '#6b4c35', // burnt umber
  '#3f6212', // olive moss
];

export function getBranchColor(branchName: string): string {
  if (branchName === 'main') return '#181715';
  if (branchName === 'sketch') return '#15803d';
  if (branchName === 'manual-edit') return '#2f5d8a';
  if (branchName === 'backup') return '#8a8880';
  let hash = 0;
  for (let i = 0; i < branchName.length; i += 1) {
    hash = ((hash << 5) - hash + branchName.charCodeAt(i)) | 0;
  }
  return FORK_PALETTE[Math.abs(hash) % FORK_PALETTE.length];
}

export function getBranchDisplayLabel(branchName: string, locale: UiLocale = 'zh'): string {
  if (branchName === 'main') return locale === 'en' ? 'Main' : '主干';
  if (branchName === 'sketch') return locale === 'en' ? 'Sketch' : '草图';
  if (branchName === 'manual-edit') return locale === 'en' ? 'Direct Edit' : '手动直改';
  if (branchName === 'backup') return locale === 'en' ? 'Auto Backup' : '自动备份';
  if (locale === 'en') {
    const m = /^方案-([0-9a-zA-Z_-]+)$/.exec(branchName.trim());
    if (m) return `branch-${m[1]}`;
  }
  return branchName;
}

function isTrunkBranch(branchName: string): boolean {
  return !isCustomVersionBranch(branchName);
}

function sanitizeGroupDisplayLabel(rawLabel?: string | null, fallbackCount?: number): string {
  const cleaned = (rawLabel || '')
    .replace(/\s*[（(]\d+\s*个?元素[)）]\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned) return cleaned;
  return fallbackCount && fallbackCount > 1 ? `多页联动快照（${fallbackCount} 页）` : '多页联动快照';
}

interface LayoutNodeItem {
  id: string;
  kind: 'version' | 'burst' | 'group';
  branchName: string;
  effectiveParentId: string | null;
  meta?: VersionNodeMeta;
  burstVersions?: ArtifactVersionRecord[];
  burstFilePath?: string;
  burstStage?: StageMode;
  groupId?: string;
  groupLabel?: string;
  groupVersions?: ArtifactVersionRecord[];
  groupMetas?: VersionNodeMeta[];
  groupHasPinned?: boolean;
}

const SKETCH_META_CACHE_MAX = 256;
interface CachedSketchMeta {
  rev: string;
  elementCount: number;
  items: NormalizedSketchItem[];
  isRaw: boolean;
}
const sketchMetaCache = new Map<string, CachedSketchMeta>();

function getCachedSketchMeta(rawJson: string | null | undefined): CachedSketchMeta {
  const key = rawJson || '';
  if (!key) return { rev: '', elementCount: 0, items: [], isRaw: false };
  const hit = sketchMetaCache.get(key);
  if (hit) {
    // Refresh recency for LRU behavior
    sketchMetaCache.delete(key);
    sketchMetaCache.set(key, hit);
    return hit;
  }
  const cleaned = sanitizeExcalidrawSceneJson(key).json;
  const rev = computeSketchContentRev(cleaned);
  const items = extractNormalizedSketchItemsRaw(cleaned);
  const isRaw = isRawSketchSkeleton(cleaned);
  const entry: CachedSketchMeta = { rev, elementCount: items.length, items, isRaw };
  if (sketchMetaCache.size >= SKETCH_META_CACHE_MAX) {
    const oldestKey = sketchMetaCache.keys().next().value;
    if (oldestKey !== undefined) sketchMetaCache.delete(oldestKey);
  }
  sketchMetaCache.set(key, entry);
  return entry;
}

function areCachedSketchMetasEquivalent(a: CachedSketchMeta, b: CachedSketchMeta): boolean {
  if (!a.rev || !b.rev) return false;
  if (a.rev === b.rev) return true;
  if (a.elementCount !== b.elementCount) return false;
  if (a.elementCount === 0) return true;
  return analyzeSketchItemsDiff({
    beforeShapes: a.items,
    afterShapes: b.items,
    revA: a.rev,
    revB: b.rev,
    isRawA: a.isRaw,
    isRawB: b.isRaw,
  }).identical;
}

/**
 * Resolves the single active snapshot ID matching the workspace's currently displayed stage & page
 * (`stageAndFileMatch && isLatestArtifactMatch`), preferring `activeVersionByKey[key]` when present
 * and degrading seamlessly for legacy projects where `activeVersionByKey` is `undefined`.
 */
export function resolveActiveCanvasVersionId(params: {
  versions: ReadonlyArray<ArtifactVersionRecord>;
  activeStage?: StageMode;
  activeScreenFilePath?: string;
  currentFiles?: Record<string, string>;
  currentSketchJson?: string;
  activeVersionByKey?: Record<string, string>;
  metaById?: ReadonlyMap<string, VersionNodeMeta>;
}): string | null {
  const { versions, activeStage, activeVersionByKey, metaById } = params;
  if (!versions || versions.length === 0 || !activeStage || activeStage === 'idea') {
    return null;
  }

  if (activeStage === 'sketch') {
    const liveSketchMeta = metaById ? null : getCachedSketchMeta(params.currentSketchJson);
    const matchesSketch = (v: ArtifactVersionRecord): boolean => {
      if (v.kind !== 'excalidraw_scene' || v.contentOmitted) return false;
      if (metaById) return Boolean(metaById.get(v.id)?.matchesLive);
      return areCachedSketchMetasEquivalent(getCachedSketchMeta(v.content), liveSketchMeta!);
    };
    const headId = activeVersionByKey?.sketch;
    if (headId) {
      const headVer = versions.find((v) => v.id === headId);
      if (headVer && matchesSketch(headVer)) return headVer.id;
    }
    for (let i = versions.length - 1; i >= 0; i -= 1) {
      if (matchesSketch(versions[i])) return versions[i].id;
    }
    return null;
  }

  const targetFp = (params.activeScreenFilePath || '').trim() || 'index.html';
  const currentFiles = params.currentFiles || {};
  const matchesProto = (v: ArtifactVersionRecord): boolean => {
    if (v.kind === 'excalidraw_scene' || v.filePath !== targetFp || v.contentOmitted) return false;
    if (metaById) return Boolean(metaById.get(v.id)?.matchesLive);
    const liveHtml = currentFiles[targetFp];
    return Boolean(liveHtml && liveHtml === v.content);
  };
  const headId = activeVersionByKey?.[targetFp];
  if (headId) {
    const headVer = versions.find((v) => v.id === headId);
    if (headVer && matchesProto(headVer)) return headVer.id;
  }
  for (let i = versions.length - 1; i >= 0; i -= 1) {
    if (matchesProto(versions[i])) return versions[i].id;
  }
  return null;
}

export function buildVersionTreeGraph(
  versions: ArtifactVersionRecord[],
  options: VersionTreeOptions = {}
): VersionTreeGraphResult {
  const list = versions || [];
  const hasExplicitCurrentFiles = options.currentFiles !== undefined;
  const currentFiles = options.currentFiles || {};
  const currentSketchMeta = getCachedSketchMeta(options.currentSketchJson);
  const currentSketchRev = currentSketchMeta.rev;
  const activeMap = options.activeVersionByKey || {};
  const screenTitleByPath = new Map<string, string>();
  for (const scr of options.screens || []) {
    if (scr.filePath && scr.title?.trim()) {
      screenTitleByPath.set(scr.filePath, scr.title.trim());
    }
  }

  const byId = new Map<string, ArtifactVersionRecord>();
  const childrenByParent = new Map<string, ArtifactVersionRecord[]>();
  const branchSet = new Set<string>();
  const filePathSet = new Set<string>();
  const groupFilesById = new Map<string, Set<string>>();
  const authorMap = new Map<string, VersionAuthorOption>();
  let backupCount = 0;
  let pinnedCount = 0;

  for (const v of list) {
    byId.set(v.id, v);
    if (v.branchName) branchSet.add(v.branchName);
    const authorKey = getVersionAuthorKey(v);
    if (authorKey) {
      const displayName = (v.createdByName || '').trim() || v.createdByUserId || '成员';
      const existingAuthor = authorMap.get(authorKey);
      if (existingAuthor) {
        existingAuthor.count += 1;
        if (v.createdByName?.trim()) {
          existingAuthor.name = v.createdByName.trim();
        }
      } else {
        authorMap.set(authorKey, {
          key: authorKey,
          ...(v.createdByUserId?.trim() ? { userId: v.createdByUserId.trim() } : {}),
          name: displayName,
          count: 1,
        });
      }
    }
    if (v.kind !== 'excalidraw_scene' && v.filePath) {
      filePathSet.add(v.filePath);
      if (v.groupId) {
        let fset = groupFilesById.get(v.groupId);
        if (!fset) {
          fset = new Set<string>();
          groupFilesById.set(v.groupId, fset);
        }
        fset.add(v.filePath);
      }
    }
    if (v.branchName === 'backup') backupCount += 1;
    if (v.pinned) pinnedCount += 1;
    if (v.parentVersionId && v.parentVersionId !== v.id) {
      const arr = childrenByParent.get(v.parentVersionId);
      if (arr) arr.push(v);
      else childrenByParent.set(v.parentVersionId, [v]);
    }
  }

  // Compute global node metadata
  const metaById = new Map<string, VersionNodeMeta>();
  const liveMatchedKeys = new Set<string>();

  for (const v of list) {
    const key = getArtifactVersionKey(v.kind, v.filePath);
    let matchesLive = false;
    let sketchElementCount: number | undefined;
    let isRemovedFromLive = false;
    if (v.kind === 'excalidraw_scene') {
      if (!v.contentOmitted) {
        const skMeta = getCachedSketchMeta(v.content);
        sketchElementCount = skMeta.elementCount;
        matchesLive = areCachedSketchMetasEquivalent(skMeta, currentSketchMeta);
      }
    } else {
      const liveContent = currentFiles[v.filePath];
      matchesLive = Boolean(!v.contentOmitted && liveContent && liveContent === v.content);
      isRemovedFromLive = Boolean(
        hasExplicitCurrentFiles && !(typeof liveContent === 'string' && liveContent.trim())
      );
    }
    if (matchesLive) liveMatchedKeys.add(key);

    const children = childrenByParent.get(v.id) || [];
    const hasChildOnOtherBranch = children.some((c) => c.branchName !== v.branchName);
    const parent = v.parentVersionId ? byId.get(v.parentVersionId) : undefined;
    const isForkRoot = Boolean(
      !isTrunkBranch(v.branchName) && (!parent || parent.branchName !== v.branchName)
    );
    const groupCount = v.groupId ? groupFilesById.get(v.groupId)?.size ?? 0 : 0;

    metaById.set(v.id, {
      version: v,
      matchesLive,
      isHead: !isRemovedFromLive && activeMap[key] === v.id,
      isBranchPoint: children.length >= 2 || hasChildOnOtherBranch,
      isForkRoot,
      isBackup: v.branchName === 'backup',
      ...(isRemovedFromLive ? { isRemovedFromLive: true } : {}),
      ...(groupCount > 1 ? { groupSize: groupCount } : {}),
      childrenCount: children.length,
      sizeBytes:
        v.contentOmitted && typeof v.contentBytes === 'number'
          ? v.contentBytes
          : (v.content || '').length,
      sketchElementCount,
    });
  }

  // Track which live artifacts currently have unsaved edits not yet captured by any snapshot
  const hasUnsavedLiveChanges: Record<string, boolean> = {};
  if (currentSketchRev) {
    hasUnsavedLiveChanges.sketch = !liveMatchedKeys.has('sketch');
  }
  for (const [fp, content] of Object.entries(currentFiles)) {
    if (content && content.trim()) {
      hasUnsavedLiveChanges[fp] = !liveMatchedKeys.has(fp);
    }
  }

  // Order prototype filePaths by current screen order first, then any remaining live files, then deleted history
  const orderedFilePaths: string[] = [];
  const addedPaths = new Set<string>();
  for (const scr of options.screens || []) {
    if (scr.filePath && filePathSet.has(scr.filePath) && !addedPaths.has(scr.filePath)) {
      addedPaths.add(scr.filePath);
      orderedFilePaths.push(scr.filePath);
    }
  }
  for (const fp of Object.keys(currentFiles)) {
    if (filePathSet.has(fp) && !addedPaths.has(fp)) {
      addedPaths.add(fp);
      orderedFilePaths.push(fp);
    }
  }
  for (const fp of filePathSet) {
    if (!addedPaths.has(fp)) {
      addedPaths.add(fp);
      orderedFilePaths.push(fp);
    }
  }
  const filePathOrderMap = new Map<string, number>();
  orderedFilePaths.forEach((fp, idx) => filePathOrderMap.set(fp, idx));

  const customBranches = listCustomVersionBranches(list);
  const customBranchCount = customBranches.length;
  const hasCustomBranches = customBranchCount > 0;
  const activeCanvasVersionId = resolveActiveCanvasVersionId({
    versions: list,
    activeStage: options.activeStage,
    activeScreenFilePath: options.activeScreenFilePath,
    currentFiles: options.currentFiles,
    currentSketchJson: options.currentSketchJson,
    activeVersionByKey: options.activeVersionByKey,
    metaById,
  });

  // Reverse chronological order (newest at top)
  const reversed = [...list].reverse();
  const q = (options.searchQuery || '').trim().toLowerCase();

  const filtered = reversed.filter((v) => {
    if (options.filterStage === 'sketch' && v.kind !== 'excalidraw_scene') return false;
    if (options.filterStage === 'prototype' && v.kind === 'excalidraw_scene') return false;
    if (
      options.filterFilePath &&
      options.filterFilePath !== 'all' &&
      v.filePath !== options.filterFilePath
    ) {
      return false;
    }
    if (options.filterBranch && options.filterBranch !== 'all' && v.branchName !== options.filterBranch) {
      return false;
    }
    if (
      options.filterAuthor &&
      options.filterAuthor !== 'all' &&
      getVersionAuthorKey(v) !== options.filterAuthor
    ) {
      return false;
    }
    if (options.onlyPinned && !v.pinned) return false;
    if (options.hideBackups && v.branchName === 'backup') return false;
    if (q) {
      const screenTitle =
        v.kind !== 'excalidraw_scene'
          ? screenTitleByPath.get(v.filePath) || extractHtmlTitle(v.content) || ''
          : '';
      const branchLabel = getBranchDisplayLabel(v.branchName);
      const branchLabelEn = getBranchDisplayLabel(v.branchName, 'en');
      const labelEn = translateUiText(v.label, 'en');
      const sysLabelEn = localizeSystemVersionLabel(v.label, 'en');
      const groupLabelEn = v.groupLabel ? translateUiText(v.groupLabel, 'en') : '';
      const sysGroupLabelEn = v.groupLabel ? localizeSystemVersionLabel(v.groupLabel, 'en') : '';
      const authorKey = getVersionAuthorKey(v);
      const latestAuthorName = authorKey ? authorMap.get(authorKey)?.name || '' : '';
      const authorNameEn = formatCollaboratorDisplayName(v.createdByName || latestAuthorName, 'en');
      const hay =
        `${v.label} ${labelEn} ${sysLabelEn} ${v.branchName} ${branchLabel} ${branchLabelEn} ${v.filePath} ${screenTitle} ${v.groupLabel || ''} ${groupLabelEn} ${sysGroupLabelEn} ${v.note || ''} ${v.createdByName || ''} ${latestAuthorName} ${authorNameEn}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  // Resolve nearest visible ancestor for each filtered node (handles filtered-out intermediate nodes + cycle guard)
  const filteredIdSet = new Set(filtered.map((v) => v.id));
  const filteredIndexById = new Map<string, number>();
  filtered.forEach((v, idx) => filteredIndexById.set(v.id, idx));

  const findVisibleParent = (startParentId: string | null, selfIdx: number): string | null => {
    let curr = startParentId;
    const visited = new Set<string>();
    while (curr && !visited.has(curr)) {
      visited.add(curr);
      if (filteredIdSet.has(curr)) {
        const idx = filteredIndexById.get(curr);
        if (idx !== undefined && idx > selfIdx) return curr;
      }
      const rec = byId.get(curr);
      curr = rec?.parentVersionId ?? null;
    }
    return null;
  };

  // Batch-group multi-page snapshots sharing `groupId` in `全部页面` view (degrading cleanly when <=1 page matches or when searching)
  const shouldCollapseGroups =
    (options.collapseGroups ?? true) &&
    (!options.filterFilePath || options.filterFilePath === 'all') &&
    options.filterStage !== 'sketch' &&
    !q;

  const groupAnchorByIdx = new Map<
    number,
    {
      groupId: string;
      groupLabel: string;
      orderedVersions: ArtifactVersionRecord[];
      orderedMetas: VersionNodeMeta[];
      chronologicalIndices: number[];
      hasPinned: boolean;
      lastIdx: number;
    }
  >();
  const absorbedByGroup = new Set<number>();

  if (shouldCollapseGroups && filtered.length >= 2) {
    const indicesByGroup = new Map<string, number[]>();
    filtered.forEach((v, idx) => {
      if (v.kind !== 'excalidraw_scene' && v.groupId) {
        const arr = indicesByGroup.get(v.groupId);
        if (arr) arr.push(idx);
        else indicesByGroup.set(v.groupId, [idx]);
      }
    });

    for (const [gid, indices] of indicesByGroup.entries()) {
      if (indices.length < 2) continue;
      // Deduplicate by filePath (keep newest per filePath) to confirm >=2 distinct pages in view
      const newestByFile = new Map<string, { rec: ArtifactVersionRecord; idx: number }>();
      for (const idx of indices) {
        const rec = filtered[idx];
        if (!newestByFile.has(rec.filePath)) {
          newestByFile.set(rec.filePath, { rec, idx });
        }
      }
      if (newestByFile.size < 2) continue;

      const anchorIdx = indices[0];
      const lastIdx = indices[indices.length - 1];
      const orderedEntries = Array.from(newestByFile.values()).sort(
        (a, b) =>
          (filePathOrderMap.get(a.rec.filePath) ?? 9999) -
            (filePathOrderMap.get(b.rec.filePath) ?? 9999) || a.idx - b.idx
      );
      const orderedVersions = orderedEntries.map((e) => e.rec);
      const orderedMetas = orderedVersions.map((v) => metaById.get(v.id)!);
      const rawGroupLabel = orderedVersions.find((v) => v.groupLabel?.trim())?.groupLabel;
      groupAnchorByIdx.set(anchorIdx, {
        groupId: gid,
        groupLabel: sanitizeGroupDisplayLabel(rawGroupLabel, orderedVersions.length),
        orderedVersions,
        orderedMetas,
        chronologicalIndices: indices,
        hasPinned: orderedVersions.some((v) => Boolean(v.pinned)),
        lastIdx,
      });
      for (const idx of indices) {
        if (idx !== anchorIdx) absorbedByGroup.add(idx);
      }
    }
  }

  // Smart micro-edit burst collapsing (supports interleaved multi-page edits while protecting milestones, groups, roots, forks, HEAD, live matches)
  const burstByAnchorIdx = new Map<
    number,
    { slice: ArtifactVersionRecord[]; lastIdx: number }
  >();
  const absorbedByBurst = new Set<number>();

  if (options.collapseMicroEdits && filtered.length >= 6 && !q && !options.onlyPinned) {
    const expanded = options.expandedBurstIds || new Set<string>();
    const isProtected = (idx: number): boolean => {
      if (absorbedByGroup.has(idx) || groupAnchorByIdx.has(idx)) return true;
      const rec = filtered[idx];
      const m = metaById.get(rec.id)!;
      return (
        idx === 0 ||
        idx === filtered.length - 1 ||
        Boolean(rec.pinned) ||
        (m.groupSize ?? 0) >= 2 ||
        m.isHead ||
        m.matchesLive ||
        m.isBranchPoint ||
        m.isForkRoot ||
        !isTrunkBranch(rec.branchName) ||
        findVisibleParent(rec.parentVersionId, idx) === null
      );
    };

    for (let i = 0; i < filtered.length; i += 1) {
      if (absorbedByBurst.has(i) || isProtected(i)) continue;
      const baseRec = filtered[i];
      const runIndices: number[] = [i];

      for (let j = i + 1; j < filtered.length; j += 1) {
        const candRec = filtered[j];
        // Never collapse across a pinned milestone or a multi-page batch group
        if (candRec.pinned || groupAnchorByIdx.has(j) || absorbedByGroup.has(j)) {
          break;
        }
        // Skip interleaved edits belonging to other pages/stages
        if (candRec.kind !== baseRec.kind || candRec.filePath !== baseRec.filePath) {
          continue;
        }
        // Next snapshot on the SAME artifact stream: verify unprotected same-author linear burst
        if (isProtected(j) || absorbedByBurst.has(j)) {
          break;
        }
        const prevIdx = runIndices[runIndices.length - 1];
        const prevRec = filtered[prevIdx];
        const tPrev = Date.parse(prevRec.createdAt) || 0;
        const tCand = Date.parse(candRec.createdAt) || 0;
        const within5Min = Math.abs(tPrev - tCand) <= 5 * 60 * 1000;
        const sameStream =
          prevRec.branchName === candRec.branchName &&
          getVersionAuthorKey(prevRec) === getVersionAuthorKey(candRec) &&
          findVisibleParent(prevRec.parentVersionId, prevIdx) === candRec.id;
        if (!within5Min || !sameStream) {
          break;
        }
        runIndices.push(j);
      }

      if (runIndices.length >= 3) {
        const slice = runIndices.map((k) => filtered[k]);
        const burstId = `burst-${slice[0].id}-${slice[slice.length - 1].id}`;
        if (!expanded.has(burstId)) {
          burstByAnchorIdx.set(i, {
            slice,
            lastIdx: runIndices[runIndices.length - 1],
          });
          for (let r = 1; r < runIndices.length; r += 1) {
            absorbedByBurst.add(runIndices[r]);
          }
        }
      }
    }
  }

  const rawLayoutItems: LayoutNodeItem[] = [];
  for (let i = 0; i < filtered.length; i += 1) {
    if (absorbedByGroup.has(i) || absorbedByBurst.has(i)) continue;
    const grp = groupAnchorByIdx.get(i);
    if (grp) {
      let groupEffectiveParentId: string | null = null;
      for (let k = grp.chronologicalIndices.length - 1; k >= 0; k -= 1) {
        const memberRec = filtered[grp.chronologicalIndices[k]];
        const resolved = findVisibleParent(memberRec.parentVersionId, grp.lastIdx);
        if (resolved) {
          groupEffectiveParentId = resolved;
          break;
        }
      }
      rawLayoutItems.push({
        id: grp.orderedVersions[0].id,
        kind: 'group',
        branchName: grp.orderedVersions[0].branchName,
        effectiveParentId: groupEffectiveParentId,
        groupId: grp.groupId,
        groupLabel: grp.groupLabel,
        groupVersions: grp.orderedVersions,
        groupMetas: grp.orderedMetas,
        groupHasPinned: grp.hasPinned,
      });
      continue;
    }
    const burst = burstByAnchorIdx.get(i);
    if (burst) {
      const { slice, lastIdx } = burst;
      rawLayoutItems.push({
        id: slice[0].id,
        kind: 'burst',
        branchName: slice[0].branchName,
        effectiveParentId: findVisibleParent(slice[slice.length - 1].parentVersionId, lastIdx),
        burstVersions: slice,
        burstFilePath: slice[0].filePath,
        burstStage: slice[0].stage,
      });
      continue;
    }
    const v = filtered[i];
    rawLayoutItems.push({
      id: v.id,
      kind: 'version',
      branchName: v.branchName,
      effectiveParentId: findVisibleParent(v.parentVersionId, i),
      meta: metaById.get(v.id)!,
    });
  }

  // Re-map any effectiveParentId that lands inside a collapsed burst or batch group to its row head id
  const rowHeadByMemberId = new Map<string, string>();
  for (const item of rawLayoutItems) {
    if (item.kind === 'burst' && item.burstVersions) {
      for (const bv of item.burstVersions) {
        rowHeadByMemberId.set(bv.id, item.id);
      }
    } else if (item.kind === 'group' && item.groupVersions) {
      for (const gv of item.groupVersions) {
        rowHeadByMemberId.set(gv.id, item.id);
      }
    }
  }
  const itemIndexById = new Map<string, number>();
  rawLayoutItems.forEach((it, idx) => itemIndexById.set(it.id, idx));

  // Multi-lane Git fork curves ONLY when viewing a single artifact stream AND custom user branches exist!
  const distinctFilteredArtifactKeys = new Set<string>();
  for (const v of filtered) {
    distinctFilteredArtifactKeys.add(getArtifactVersionKey(v.kind, v.filePath));
  }
  const isSingleArtifactView =
    options.filterStage === 'sketch' ||
    Boolean(options.filterFilePath && options.filterFilePath !== 'all') ||
    distinctFilteredArtifactKeys.size <= 1;
  const hasVisibleCustomBranches =
    hasCustomBranches &&
    (filtered.some((v) => isCustomVersionBranch(v.branchName)) ||
      rawLayoutItems.some((it) => isCustomVersionBranch(it.branchName)));
  const useMultiLaneGitGraph = isSingleArtifactView && hasVisibleCustomBranches;

  const hasTrunkNodes = rawLayoutItems.some((it) => isTrunkBranch(it.branchName));

  const activeLanes: Array<{ expectedId: string; color: string; isTrunk: boolean } | null> = [];
  const rows: VersionTreeRow[] = [];
  let maxLanes = 1;

  for (let rowIdx = 0; rowIdx < rawLayoutItems.length; rowIdx += 1) {
    const item = rawLayoutItems[rowIdx];

    if (!useMultiLaneGitGraph) {
      // Clean single-column chronological timeline (zero cross-file pseudo-fork/merge subway noise)
      const singleTrackColor =
        item.kind === 'group'
          ? '#181715'
          : isCustomVersionBranch(item.branchName)
            ? getBranchColor(item.branchName)
            : item.branchName === 'backup'
              ? '#8a8880'
              : '#181715';
      const hasAbove = rowIdx > 0;
      const hasBelow = rowIdx < rawLayoutItems.length - 1;

      if (item.kind === 'group' && item.groupVersions && item.groupMetas && item.groupId) {
        rows.push({
          kind: 'group',
          id: `group-${item.groupId}`,
          groupId: item.groupId,
          groupLabel: item.groupLabel || '多页联动快照',
          versions: item.groupVersions,
          metas: item.groupMetas,
          hasPinnedMember: Boolean(item.groupHasPinned),
          lane: 0,
          color: singleTrackColor,
          hasLineAbove: hasAbove,
          hasLineBelow: hasBelow,
          passThroughLanes: [],
          incomingCurves: [],
          outgoingCurve: null,
        });
      } else if (item.kind === 'burst' && item.burstVersions) {
        const burstId = `burst-${item.burstVersions[0].id}-${item.burstVersions[item.burstVersions.length - 1].id}`;
        rows.push({
          kind: 'burst',
          id: burstId,
          versions: item.burstVersions,
          branchName: item.branchName,
          filePath: item.burstFilePath || '',
          stage: item.burstStage || 'prototype',
          lane: 0,
          color: singleTrackColor,
          hasLineAbove: hasAbove,
          hasLineBelow: hasBelow,
          passThroughLanes: [],
          incomingCurves: [],
          outgoingCurve: null,
        });
      } else {
        rows.push({
          kind: 'version',
          id: item.id,
          meta: item.meta!,
          lane: 0,
          color: singleTrackColor,
          hasLineAbove: hasAbove,
          hasLineBelow: hasBelow,
          passThroughLanes: [],
          incomingCurves: [],
          outgoingCurve: null,
        });
      }
      continue;
    }

    const itemIsTrunk = isTrunkBranch(item.branchName);
    const preferredColor = getBranchColor(item.branchName);

    const lanesBefore = activeLanes.map((slot) => (slot ? slot.color : null));

    // Find all lanes expecting this row's id
    const matchingLanes: number[] = [];
    for (let l = 0; l < activeLanes.length; l += 1) {
      if (activeLanes[l]?.expectedId === item.id) {
        matchingLanes.push(l);
      }
    }

    let nodeLane: number;
    let nodeColor = preferredColor;
    let hasLineAbove = false;
    const incomingCurves: BranchCurveEdge[] = [];

    if (matchingLanes.length > 0) {
      if (itemIsTrunk && !matchingLanes.includes(0) && (activeLanes.length === 0 || activeLanes[0] === null)) {
        if (activeLanes.length === 0) activeLanes.push(null);
        nodeLane = 0;
        hasLineAbove = false;
        nodeColor = preferredColor;
        for (const forkLane of matchingLanes) {
          incomingCurves.push({
            fromLane: forkLane,
            toLane: 0,
            color: activeLanes[forkLane]!.color,
          });
          activeLanes[forkLane] = null;
        }
      } else {
        nodeLane = matchingLanes[0];
        hasLineAbove = true;
        nodeColor = itemIsTrunk ? preferredColor : activeLanes[nodeLane]!.color;

        for (const extraLane of matchingLanes.slice(1)) {
          incomingCurves.push({
            fromLane: extraLane,
            toLane: nodeLane,
            color: activeLanes[extraLane]!.color,
          });
          activeLanes[extraLane] = null;
        }
      }
    } else {
      const startSlot = !itemIsTrunk && hasTrunkNodes ? 1 : 0;
      let freeSlot = -1;
      for (let l = startSlot; l < activeLanes.length; l += 1) {
        if (activeLanes[l] === null) {
          freeSlot = l;
          break;
        }
      }
      if (freeSlot >= 0) {
        nodeLane = freeSlot;
      } else {
        while (activeLanes.length < startSlot) {
          activeLanes.push(null);
        }
        nodeLane = activeLanes.length;
        activeLanes.push(null);
      }
    }

    // Resolve parent row index strictly below current row
    let parentId = item.effectiveParentId
      ? rowHeadByMemberId.get(item.effectiveParentId) || item.effectiveParentId
      : null;
    if (parentId) {
      const pIdx = itemIndexById.get(parentId);
      if (pIdx === undefined || pIdx <= rowIdx) {
        parentId = null;
      }
    }

    let hasLineBelow = false;
    let outgoingCurve: BranchCurveEdge | null = null;

    if (!parentId) {
      activeLanes[nodeLane] = null;
    } else {
      const existingTargetLane = activeLanes.findIndex(
        (slot, idx) => idx !== nodeLane && slot?.expectedId === parentId
      );
      if (existingTargetLane >= 0) {
        if (itemIsTrunk && nodeLane === 0) {
          activeLanes[nodeLane] = { expectedId: parentId, color: nodeColor, isTrunk: true };
          hasLineBelow = true;
        } else {
          outgoingCurve = {
            fromLane: nodeLane,
            toLane: existingTargetLane,
            color: nodeColor,
          };
          activeLanes[nodeLane] = null;
        }
      } else {
        activeLanes[nodeLane] = { expectedId: parentId, color: nodeColor, isTrunk: itemIsTrunk };
        hasLineBelow = true;
      }
    }

    const passThroughLanes: Array<{ lane: number; color: string }> = [];
    const convergingSet = new Set(incomingCurves.map((c) => c.fromLane));
    for (let l = 0; l < activeLanes.length; l += 1) {
      if (l === nodeLane || convergingSet.has(l)) continue;
      if (lanesBefore[l] && activeLanes[l]) {
        passThroughLanes.push({ lane: l, color: lanesBefore[l]! });
      }
    }

    maxLanes = Math.max(
      maxLanes,
      nodeLane + 1,
      ...passThroughLanes.map((p) => p.lane + 1),
      ...incomingCurves.map((c) => Math.max(c.fromLane, c.toLane) + 1),
      outgoingCurve ? Math.max(outgoingCurve.fromLane, outgoingCurve.toLane) + 1 : 1
    );

    if (item.kind === 'group' && item.groupVersions && item.groupMetas && item.groupId) {
      rows.push({
        kind: 'group',
        id: `group-${item.groupId}`,
        groupId: item.groupId,
        groupLabel: item.groupLabel || '多页联动快照',
        versions: item.groupVersions,
        metas: item.groupMetas,
        hasPinnedMember: Boolean(item.groupHasPinned),
        lane: nodeLane,
        color: nodeColor,
        hasLineAbove,
        hasLineBelow,
        passThroughLanes,
        incomingCurves,
        outgoingCurve,
      });
    } else if (item.kind === 'burst' && item.burstVersions) {
      const burstId = `burst-${item.burstVersions[0].id}-${item.burstVersions[item.burstVersions.length - 1].id}`;
      rows.push({
        kind: 'burst',
        id: burstId,
        versions: item.burstVersions,
        branchName: item.branchName,
        filePath: item.burstFilePath || '',
        stage: item.burstStage || 'prototype',
        lane: nodeLane,
        color: nodeColor,
        hasLineAbove,
        hasLineBelow,
        passThroughLanes,
        incomingCurves,
        outgoingCurve,
      });
    } else {
      rows.push({
        kind: 'version',
        id: item.id,
        meta: item.meta!,
        lane: nodeLane,
        color: nodeColor,
        hasLineAbove,
        hasLineBelow,
        passThroughLanes,
        incomingCurves,
        outgoingCurve,
      });
    }
  }

  // Sort branches with main first, then custom forks, then system branches
  const branches = Array.from(branchSet).sort((a, b) => {
    const rank = (name: string) =>
      name === 'main'
        ? 0
        : !STUDIO_TRUNK_BRANCHES.has(name)
          ? 1
          : name === 'sketch'
            ? 2
            : name === 'manual-edit'
              ? 3
              : 4;
    return rank(a) - rank(b) || a.localeCompare(b);
  });

  const nonBackupBranches = branches.filter((b) => b !== 'backup');

  const authors = Array.from(authorMap.values()).sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name)
  );

  return {
    rows,
    maxLanes: Math.max(1, maxLanes),
    branches,
    filePaths: orderedFilePaths,
    authors,
    totalCount: list.length,
    filteredCount: filtered.length,
    backupCount,
    pinnedCount,
    branchCount: Math.max(nonBackupBranches.length, branches.length > 0 ? 1 : 0),
    customBranchCount,
    hasCustomBranches,
    activeCanvasVersionId,
    metaById,
    hasUnsavedLiveChanges,
  };
}

/* ============================================================================
   5. Clean Chinese Relative & Exact Time Formatting
   ============================================================================ */

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatVersionTimestamp(
  isoString: string,
  nowMsOrLocale?: number | UiLocale,
  localeArg: UiLocale = 'zh'
): { relative: string; exact: string } {
  const nowMs = typeof nowMsOrLocale === 'number' ? nowMsOrLocale : Date.now();
  const locale: UiLocale =
    typeof nowMsOrLocale === 'string' ? nowMsOrLocale : localeArg;
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) {
    return { relative: locale === 'en' ? 'Just now' : '刚刚', exact: isoString || '' };
  }
  const d = new Date(ts);
  const exact = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return { relative: locale === 'en' ? 'Just now' : '刚刚', exact };
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return { relative: locale === 'en' ? `${mins}m ago` : `${mins} 分钟前`, exact };
  }
  const nowDate = new Date(nowMs);
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate()
  ).getTime();
  const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const calendarDayDiff = Math.round((startOfToday - startOfTarget) / (24 * 3600 * 1000));
  if (calendarDayDiff <= 0) {
    const hrs = Math.max(1, Math.floor(diffSec / 3600));
    return { relative: locale === 'en' ? `${hrs}h ago` : `${hrs} 小时前`, exact };
  }
  if (calendarDayDiff === 1) {
    return { relative: locale === 'en' ? `Yesterday ${hm}` : `昨天 ${hm}`, exact };
  }
  if (calendarDayDiff < 7) {
    return {
      relative: locale === 'en' ? `${calendarDayDiff}d ago` : `${calendarDayDiff} 天前`,
      exact,
    };
  }
  if (locale === 'en') {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return { relative: `${months[d.getMonth()]} ${d.getDate()}, ${hm}`, exact };
  }
  return { relative: `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`, exact };
}

/**
 * Formats an oldest->newest burst timestamp range concisely without repeating identical
 * day prefixes (`"Yesterday 22:50–22:52"`, `"Dec 1, 09:10–09:14"`, `"昨天 22:50–22:52"`,
 * `"25–22m ago"`) so compact burst rows never clip mid-word (`"Yester..."`).
 */
export function formatVersionTimestampRange(
  oldestIso: string,
  newestIso: string,
  nowMsOrLocale?: number | UiLocale,
  localeArg: UiLocale = 'zh'
): { relative: string; exact: string } {
  const locale: UiLocale =
    typeof nowMsOrLocale === 'string' ? nowMsOrLocale : localeArg;
  const oldest = formatVersionTimestamp(oldestIso, nowMsOrLocale, localeArg);
  const newest = formatVersionTimestamp(newestIso, nowMsOrLocale, localeArg);
  const exact =
    oldest.exact === newest.exact ? newest.exact : `${oldest.exact} ~ ${newest.exact}`;
  if (oldest.relative === newest.relative) {
    return { relative: newest.relative, exact };
  }

  // Collapse shared date prefix before HH:MM (e.g. "Yesterday 22:50" + "Yesterday 22:52" -> "Yesterday 22:50–22:52")
  // or compress cross-day dates concisely (e.g. "Oct 31, 23:58" + "Nov 1, 00:02" -> "Oct 31–Nov 1")
  const oldDayHm = /^(.+?)\s+(\d{2}:\d{2})$/.exec(oldest.relative);
  const newDayHm = /^(.+?)\s+(\d{2}:\d{2})$/.exec(newest.relative);
  if (oldDayHm && newDayHm) {
    if (oldDayHm[1] === newDayHm[1]) {
      return {
        relative:
          oldDayHm[2] === newDayHm[2]
            ? newest.relative
            : `${oldDayHm[1]} ${oldDayHm[2]}–${newDayHm[2]}`,
        exact,
      };
    }
    const oldDayClean = oldDayHm[1].replace(/,\s*$/, '').trim();
    const newDayClean = newDayHm[1].replace(/,\s*$/, '').trim();
    return {
      relative: `${oldDayClean}–${newDayClean}`,
      exact,
    };
  }

  if (locale === 'en') {
    const oldUnit = /^(\d+)(m|h|d) ago$/.exec(oldest.relative);
    const newUnit = /^(\d+)(m|h|d) ago$/.exec(newest.relative);
    if (oldUnit && newUnit && oldUnit[2] === newUnit[2]) {
      return { relative: `${oldUnit[1]}–${newUnit[1]}${oldUnit[2]} ago`, exact };
    }
    if (oldDayHm) {
      const oldDayClean = oldDayHm[1].replace(/,\s*$/, '').trim();
      if (newest.relative === 'Just now') {
        return { relative: `${oldDayClean}–now`, exact };
      }
      if (newest.relative.endsWith(' ago')) {
        return { relative: `${oldDayClean}–${newest.relative}`, exact };
      }
    }
    if (oldest.relative.endsWith(' ago') && newest.relative === 'Just now') {
      return { relative: `${oldest.relative.replace(/ ago$/, '')}–now`, exact };
    }
    return { relative: `${oldest.relative}–${newest.relative}`, exact };
  }

  const oldZhUnit = /^(\d+)\s*(分钟前|小时前|天前)$/.exec(oldest.relative);
  const newZhUnit = /^(\d+)\s*(分钟前|小时前|天前)$/.exec(newest.relative);
  if (oldZhUnit && newZhUnit && oldZhUnit[2] === newZhUnit[2]) {
    return { relative: `${oldZhUnit[1]}–${newZhUnit[1]} ${oldZhUnit[2]}`, exact };
  }
  if (oldDayHm && newest.relative === '刚刚') {
    return { relative: `${oldDayHm[1]}–刚刚`, exact };
  }
  return { relative: `${oldest.relative}–${newest.relative}`, exact };
}

/* ============================================================================
   6. Smart Predecessor Selection (walks past identical fork/backup ancestors)
   ============================================================================ */

function isCompatibleArtifactVersion(
  ref: ArtifactVersionRecord,
  cand: ArtifactVersionRecord
): boolean {
  return ref.kind === 'excalidraw_scene'
    ? cand.kind === 'excalidraw_scene'
    : cand.kind !== 'excalidraw_scene' && cand.filePath === ref.filePath;
}

function areVersionContentsVisuallyIdentical(
  a: ArtifactVersionRecord,
  b: ArtifactVersionRecord
): boolean {
  if (a.kind === 'excalidraw_scene' && b.kind === 'excalidraw_scene') {
    return areSketchScenesEquivalent(a.content, b.content);
  }
  return (a.content || '') === (b.content || '');
}

/**
 * Finds the best default comparison predecessor for `ver`.
 * Walks past identical ancestors (e.g. freshly created forks or redundant backups) to locate the
 * nearest compatible predecessor with real visual differences, falling back to the immediate
 * compatible predecessor if all ancestors have identical content.
 */
export function findSmartPredecessorVersion(
  ver: ArtifactVersionRecord,
  allVersions: ArtifactVersionRecord[]
): ArtifactVersionRecord | null {
  const byId = new Map(allVersions.map((v) => [v.id, v]));
  let firstCompatible: ArtifactVersionRecord | null = null;

  // 1. Walk parentVersionId lineage first (with cycle protection)
  let curr = ver.parentVersionId;
  const visited = new Set<string>([ver.id]);
  while (curr && !visited.has(curr)) {
    visited.add(curr);
    const parent = byId.get(curr);
    if (!parent) break;
    if (isCompatibleArtifactVersion(ver, parent)) {
      if (!firstCompatible) firstCompatible = parent;
      if (!areVersionContentsVisuallyIdentical(ver, parent)) {
        return parent;
      }
    }
    curr = parent.parentVersionId;
  }

  // 2. Fallback scan: earlier snapshots of the same artifact stream
  const idx = allVersions.findIndex((v) => v.id === ver.id);
  for (let i = idx - 1; i >= 0; i -= 1) {
    const cand = allVersions[i];
    if (!isCompatibleArtifactVersion(ver, cand)) continue;
    if (!firstCompatible) firstCompatible = cand;
    if (!areVersionContentsVisuallyIdentical(ver, cand)) {
      return cand;
    }
  }

  return firstCompatible;
}
