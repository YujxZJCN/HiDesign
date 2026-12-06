/**
 * Adapted from nexu-io/open-design apps/web/src/comments/anchor.ts (Apache-2.0).
 * Portable DOM comment anchoring with fuzzy recovery after HTML edits.
 */
export type CommentAnchorState = 'anchored' | 'reanchored' | 'stale' | 'lost';

export interface CommentAnchorPosition {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PreviewCommentSnapshot {
  filePath: string;
  elementId: string;
  selector: string;
  label: string;
  text: string;
  position: CommentAnchorPosition;
  htmlHint: string;
}

export interface AnchoredComment {
  id: string;
  filePath: string;
  elementId: string;
  selector: string;
  label: string;
  text: string;
  htmlHint?: string;
  position: CommentAnchorPosition;
  lastGoodPosition?: CommentAnchorPosition;
  anchoredVersion?: number;
}

export interface CommentAnchorResolution {
  state: CommentAnchorState;
  snapshot: PreviewCommentSnapshot | null;
}

function validPosition(pos: CommentAnchorPosition | undefined): pos is CommentAnchorPosition {
  return Boolean(
    pos &&
      Number.isFinite(pos.x) &&
      Number.isFinite(pos.y) &&
      Number.isFinite(pos.width) &&
      Number.isFinite(pos.height)
  );
}

export function resolveCommentAnchor(
  comment: AnchoredComment,
  snapshots: Map<string, PreviewCommentSnapshot>,
  currentVersion?: number
): CommentAnchorResolution {
  const exact = snapshots.get(comment.elementId);
  if (exact && exact.filePath === comment.filePath && validPosition(exact.position)) {
    const state: CommentAnchorState =
      typeof currentVersion === 'number' &&
      typeof comment.anchoredVersion === 'number' &&
      comment.anchoredVersion !== currentVersion
        ? 'reanchored'
        : 'anchored';
    return { state, snapshot: exact };
  }

  // Fuzzy fallback by selector & text similarity
  let best: PreviewCommentSnapshot | null = null;
  let bestScore = 0;
  for (const snap of snapshots.values()) {
    if (snap.filePath !== comment.filePath || !validPosition(snap.position)) continue;
    let score = 0;
    if (comment.selector && snap.selector === comment.selector) score += 4;
    if (comment.text && snap.text.includes(comment.text.slice(0, 24))) score += 3;
    if (comment.htmlHint && snap.htmlHint === comment.htmlHint) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = snap;
    }
  }
  if (best && bestScore >= 3) {
    return { state: 'stale', snapshot: best };
  }

  const ghostPos = validPosition(comment.lastGoodPosition)
    ? comment.lastGoodPosition
    : validPosition(comment.position)
      ? comment.position
      : null;

  return {
    state: 'lost',
    snapshot: ghostPos
      ? {
          filePath: comment.filePath,
          elementId: comment.elementId,
          selector: comment.selector,
          label: comment.label,
          text: comment.text,
          position: ghostPos,
          htmlHint: comment.htmlHint || '',
        }
      : null,
  };
}
