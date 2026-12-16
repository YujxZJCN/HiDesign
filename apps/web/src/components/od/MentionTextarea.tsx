'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  getWorkspaceRoleLabel,
  parseCommentTextSegments,
  type CommentMentionRecord,
  type WorkspaceMemberInfo,
} from '@hidesign/shared';
import { RawText, useI18n } from '../../lib/i18n';

interface MentionTextareaProps {
  value: string;
  onChange: (nextValue: string) => void;
  members?: WorkspaceMemberInfo[];
  currentUserId?: string;
  onMentionedIdsChange?: (ids: string[]) => void;
  placeholder?: string;
  rows?: number;
  autoFocus?: boolean;
  className?: string;
}

/**
 * Textarea with `@成员` autocomplete picker for workspace members.
 * Typing `@` pops up matching teammates; ArrowUp/ArrowDown/Enter/Tab or click inserts `@姓名 `
 * and records their userId for guaranteed server-side notification delivery.
 */
export const MentionTextarea: React.FC<MentionTextareaProps> = ({
  value,
  onChange,
  members = [],
  currentUserId,
  onMentionedIdsChange,
  placeholder = '记录具体的修改意见，输入 @ 可提醒成员...',
  rows = 2,
  autoFocus = false,
  className = '',
}) => {
  const { locale, t, localizeNode } = useI18n();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const touchTapStartRef = useRef<{ pointerId: number; x: number; y: number; userId: string } | null>(
    null
  );
  const [mentionQuery, setMentionQuery] = useState<{ start: number; end: number; query: string } | null>(
    null
  );
  const [activeIdx, setActiveIdx] = useState(0);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const eligibleMembers = useMemo(
    () => members.filter((m) => !currentUserId || m.userId !== currentUserId),
    [members, currentUserId]
  );

  const filteredMembers = useMemo(() => {
    if (!mentionQuery) return [];
    const q = mentionQuery.query.trim().toLowerCase();
    if (!q) return eligibleMembers.slice(0, 6);
    return eligibleMembers
      .filter(
        (m) =>
          m.name.toLowerCase().includes(q) ||
          m.email.toLowerCase().includes(q)
      )
      .slice(0, 6);
  }, [eligibleMembers, mentionQuery]);

  useEffect(() => {
    setActiveIdx(0);
    if (menuRef.current) {
      menuRef.current.scrollTop = 0;
    }
  }, [mentionQuery?.query]);

  useEffect(() => {
    if (!mentionQuery || filteredMembers.length === 0) return;
    const container = menuRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>('[aria-selected="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [mentionQuery, activeIdx, filteredMembers.length]);

  const onMentionedIdsChangeRef = useRef(onMentionedIdsChange);
  onMentionedIdsChangeRef.current = onMentionedIdsChange;

  // Prune tracked explicit IDs whenever text changes so deleting an `@member` never sends phantom mentions
  useEffect(() => {
    if (selectedIds.length === 0) return;
    const lowerText = value.toLowerCase();
    const retained = value
      ? selectedIds.filter((uid) => {
          const member = eligibleMembers.find((m) => m.userId === uid);
          if (!member) return false;
          const nameLower = member.name.trim().toLowerCase();
          if (!nameLower) return false;
          return (
            lowerText.includes(`@${nameLower}`) ||
            lowerText.includes(`@"${nameLower}"`)
          );
        })
      : [];
    if (retained.length !== selectedIds.length) {
      setSelectedIds(retained);
      onMentionedIdsChangeRef.current?.(retained);
    }
  }, [value, selectedIds, eligibleMembers]);

  const detectMentionTrigger = (text: string, caretPos: number) => {
    if (eligibleMembers.length === 0) {
      setMentionQuery(null);
      return;
    }
    const beforeCaret = text.slice(0, caretPos);
    const match = /(?:^|[\s,，。；;！!？?（(\[【：:])@([^\s@]{0,32})$/.exec(beforeCaret);
    if (!match) {
      setMentionQuery(null);
      return;
    }
    const query = match[1] || '';
    const start = caretPos - query.length - 1;
    setMentionQuery({ start, end: caretPos, query });
  };

  const insertMemberMention = (member: WorkspaceMemberInfo) => {
    if (!mentionQuery) return;
    const token = member.name.includes(' ') ? `@"${member.name}" ` : `@${member.name} `;
    const nextVal = value.slice(0, mentionQuery.start) + token + value.slice(mentionQuery.end);
    const nextCaret = mentionQuery.start + token.length;
    onChange(nextVal);
    setMentionQuery(null);

    setSelectedIds((prev) => {
      const next = prev.includes(member.userId) ? prev : [...prev, member.userId];
      onMentionedIdsChange?.(next);
      return next;
    });

    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!mentionQuery || filteredMembers.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % filteredMembers.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + filteredMembers.length) % filteredMembers.length);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      const picked = filteredMembers[activeIdx] || filteredMembers[0];
      if (picked) insertMemberMention(picked);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setMentionQuery(null);
    }
  };

  return localizeNode(
    <div className="relative">
      <textarea
        ref={textareaRef}
        autoFocus={autoFocus}
        rows={rows}
        value={value}
        onChange={(e) => {
          const next = e.target.value;
          onChange(next);
          detectMentionTrigger(next, e.target.selectionStart ?? next.length);
        }}
        onClick={(e) => {
          detectMentionTrigger(value, e.currentTarget.selectionStart ?? value.length);
        }}
        onKeyDown={handleKeyDown}
        placeholder={
          eligibleMembers.length > 0
            ? t(placeholder)
            : t('记录具体的修改意见...')
        }
        className={className}
      />

      {mentionQuery && filteredMembers.length > 0 && (
        <div
          ref={menuRef}
          role="listbox"
          aria-label="选择要 @提醒 的成员"
          data-hidesign-mention-menu="true"
          className="thin-scroll mt-1.5 max-h-36 overflow-y-auto rounded-[8px] border border-black/[0.12] bg-white p-1 shadow-[0_6px_18px_rgba(20,20,19,0.1)]"
        >
          <div className="px-2 py-1 text-[10px] font-medium text-[#8a8880]">
            选择要 @提醒 的空间成员
          </div>
          {filteredMembers.map((m, idx) => (
            <button
              key={m.userId}
              type="button"
              role="option"
              aria-selected={idx === activeIdx}
              data-mention-option={m.userId}
              onPointerDown={(e) => {
                if (e.pointerType === 'mouse') {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  insertMemberMention(m);
                  return;
                }
                touchTapStartRef.current = {
                  pointerId: e.pointerId,
                  x: e.clientX,
                  y: e.clientY,
                  userId: m.userId,
                };
              }}
              onPointerUp={(e) => {
                if (e.pointerType === 'mouse') return;
                const start = touchTapStartRef.current;
                touchTapStartRef.current = null;
                if (!start || start.pointerId !== e.pointerId || start.userId !== m.userId) return;
                if (Math.hypot(e.clientX - start.x, e.clientY - start.y) <= 10) {
                  e.preventDefault();
                  insertMemberMention(m);
                }
              }}
              onPointerCancel={() => {
                touchTapStartRef.current = null;
              }}
              onMouseDown={(e) => {
                e.preventDefault();
              }}
              className={`flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 text-left text-[11.5px] transition ${
                idx === activeIdx ? 'bg-[#f4f3ef] text-[#181715]' : 'text-[#3d3c37] hover:bg-[#faf9f6]'
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium"><RawText>{m.name}</RawText></div>
                <div className="truncate text-[10px] text-[#8a8880]"><RawText>{m.email}</RawText></div>
              </div>
              <span className="shrink-0 whitespace-nowrap rounded bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-[#57554e]">
                {getWorkspaceRoleLabel(m.role, { isWorkspaceOwner: m.isOwner }, locale)}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export const CommentBodyWithMentions: React.FC<{
  body: string;
  mentions?: CommentMentionRecord[];
}> = ({ body, mentions }) => {
  const segments = useMemo(() => parseCommentTextSegments(body, mentions), [body, mentions]);
  return (
    <>
      {segments.map((seg, i) =>
        seg.kind === 'mention' ? (
          <span
            key={i}
            data-hidesign-mention-pill="true"
            className="mx-0.5 inline-flex items-center rounded bg-[#181715]/[0.08] px-1 py-px font-medium text-[#181715]"
          >
            {seg.text}
          </span>
        ) : (
          <React.Fragment key={i}>{seg.text}</React.Fragment>
        )
      )}
    </>
  );
};
