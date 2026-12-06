import type { CommentMentionRecord } from './collabCrdt';

export interface MentionCandidateMember {
  userId: string;
  name: string;
  email: string;
}

/**
 * Extracts `@mention` query tokens from comment text.
 * - Matches `@姓名`, `@Alice`, `@alice.wu`, `@alice@company.com`, or `@"张 小明"`.
 * - Ignores email addresses embedded in normal prose (e.g. `contact alice@company.com`)
 *   by requiring `@` to be preceded by start-of-string, whitespace, or CJK/ASCII punctuation.
 */
export function extractMentionTokens(body: string): string[] {
  if (!body || typeof body !== 'string') return [];
  const tokens: string[] = [];
  const seen = new Set<string>();

  // Pattern supports @"Name With Spaces" OR @email@domain.tld OR @handle/CJK-name
  const re =
    /(?:^|[\s,，。；;！!？?（(\[【：:])@(?:(?:"([^"\n]{1,48})")|([^\s,，。；;！!？?）)\]】@:：]{1,48}(?:@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})?))/g;

  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    let raw = (match[1] || match[2] || '').trim();
    if (!match[1]) {
      // Strip trailing ASCII sentence punctuation (e.g. "Please check @Alice." -> "Alice")
      raw = raw.replace(/[.!?]+$/g, '');
    }
    if (!raw) continue;
    const normalized = raw.toLowerCase();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      tokens.push(raw);
    }
  }
  return tokens;
}

/**
 * Resolves `@mentions` strictly against real members of the project's workspace.
 * Combines explicit `mentionedUserIds` (from UI autocomplete) with parsed `@name` / `@email` tokens,
 * deduplicates by `userId`, and always excludes the comment's own author (`excludeUserId`).
 */
export function resolveMentionedMembers(input: {
  body: string;
  workspaceMembers: readonly MentionCandidateMember[];
  explicitUserIds?: readonly string[];
  excludeUserId?: string;
}): CommentMentionRecord[] {
  if (!Array.isArray(input.workspaceMembers) || input.workspaceMembers.length === 0) {
    return [];
  }

  const memberById = new Map<string, MentionCandidateMember>();
  for (const m of input.workspaceMembers) {
    if (m && m.userId) memberById.set(m.userId, m);
  }

  const matched = new Map<string, CommentMentionRecord>();
  const addMember = (m: MentionCandidateMember) => {
    if (input.excludeUserId && m.userId === input.excludeUserId) return;
    if (!matched.has(m.userId)) {
      matched.set(m.userId, { userId: m.userId, name: m.name });
    }
  };

  if (Array.isArray(input.explicitUserIds)) {
    for (const uid of input.explicitUserIds) {
      if (typeof uid !== 'string') continue;
      const m = memberById.get(uid.trim());
      if (m) addMember(m);
    }
  }

  const tokens = extractMentionTokens(input.body);
  for (const token of tokens) {
    const q = token.trim().toLowerCase();
    if (!q) continue;
    // 1. Exact email match
    const exactEmail = input.workspaceMembers.find((m) => m.email.trim().toLowerCase() === q);
    if (exactEmail) {
      addMember(exactEmail);
      continue;
    }
    // 2. Exact name match (case-insensitive)
    const exactName = input.workspaceMembers.find((m) => m.name.trim().toLowerCase() === q);
    if (exactName) {
      addMember(exactName);
      continue;
    }
    // 3. Exact email local-part match (e.g. `@alice` matches `alice@company.com`)
    const localPart = input.workspaceMembers.find(
      (m) => m.email.split('@')[0]?.trim().toLowerCase() === q
    );
    if (localPart) {
      addMember(localPart);
    }
  }

  // Also support exact `@Member Name` with spaces without quotes if the member's full name appears right after `@`
  if (input.body.includes('@')) {
    const bodyLower = input.body.toLowerCase();
    for (const m of input.workspaceMembers) {
      const nameTrim = m.name.trim();
      if (!nameTrim || !nameTrim.includes(' ')) continue;
      const needle = `@${nameTrim.toLowerCase()}`;
      let searchFrom = 0;
      let idx = bodyLower.indexOf(needle, searchFrom);
      while (idx >= 0) {
        const before = idx === 0 ? ' ' : input.body[idx - 1];
        const afterIdx = idx + needle.length;
        const after = afterIdx >= input.body.length ? ' ' : input.body[afterIdx];
        if (
          /[\s,，。；;！!？?（(\[【：:]/.test(before) &&
          /[\s,，。；;！!？?）)\]】.:：]/.test(after)
        ) {
          addMember(m);
          break;
        }
        searchFrom = idx + 1;
        idx = bodyLower.indexOf(needle, searchFrom);
      }
    }
  }

  return Array.from(matched.values());
}

export interface CommentBodySegment {
  kind: 'text' | 'mention';
  text: string;
  mentionName?: string;
}

/**
 * Splits a comment body into plain text and highlighted `@mention` segments for safe React rendering
 * (zero dangerouslySetInnerHTML, zero XSS risk).
 */
export function parseCommentTextSegments(
  body: string,
  knownMentions?: readonly CommentMentionRecord[]
): CommentBodySegment[] {
  if (!body) return [];

  // Build explicit known-name matcher first so names with spaces (e.g. `@Alice Wu`) highlight cleanly,
  // enforcing a clean trailing boundary so `@AliceWu` is never falsely split into `@Alice` + `Wu`.
  const knownNames = (knownMentions || [])
    .map((m) => m.name.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  const escapedKnown = knownNames.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const knownBranch =
    escapedKnown.length > 0
      ? `(?:(?:${escapedKnown.join('|')})(?=$|[\\s,，。；;！!？?）)\\]】.:：]))|`
      : '';
  const re = new RegExp(
    `(^|[\\s,，。；;！!？?（(\\[【：:])@(${knownBranch}"[^"\\n]{1,48}"|[^\\s,，。；;！!？?）)\\]】@:：]{1,48}(?:@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})?)`,
    'gi'
  );

  const segments: CommentBodySegment[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(body)) !== null) {
    const prefix = match[1] || '';
    let mentionRaw = match[2] || '';
    let trailingPunct = '';
    if (!mentionRaw.startsWith('"') && /[.!?]+$/.test(mentionRaw)) {
      const mTrail = mentionRaw.match(/([.!?]+)$/);
      if (mTrail) {
        trailingPunct = mTrail[1];
        mentionRaw = mentionRaw.slice(0, -trailingPunct.length);
      }
    }
    if (!mentionRaw) continue;
    const mentionStart = match.index + prefix.length;
    const mentionEnd = mentionStart + 1 + mentionRaw.length;

    if (mentionStart > lastIdx) {
      segments.push({ kind: 'text', text: body.slice(lastIdx, mentionStart) });
    }
    const cleanName =
      mentionRaw.startsWith('"') && mentionRaw.endsWith('"')
        ? mentionRaw.slice(1, -1)
        : mentionRaw;
    segments.push({
      kind: 'mention',
      text: `@${cleanName}`,
      mentionName: cleanName,
    });
    lastIdx = mentionEnd;
  }

  if (lastIdx < body.length) {
    segments.push({ kind: 'text', text: body.slice(lastIdx) });
  }

  return segments.length > 0 ? segments : [{ kind: 'text', text: body }];
}
