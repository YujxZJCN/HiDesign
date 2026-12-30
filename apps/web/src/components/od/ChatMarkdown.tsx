'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { copyTextToClipboard } from '../../lib/clipboard';
import { useI18n } from '../../lib/i18n';

/**
 * Production-grade, zero-dependency, XSS-safe Markdown renderer for HiDesign Chat.
 * Supports headings, bold, italic, strikethrough, inline code, safe https links,
 * tables, blockquotes, horizontal rules, bullet/numbered lists, and copyable fenced code blocks
 * (including half-streamed unclosed code fences during live SSE output).
 */
function renderInline(text: string): React.ReactNode[] {
  // Support <br> / <br/> / <br /> tags often emitted by LLMs inside Markdown table cells
  if (/<br\s*\/?>/i.test(text)) {
    const pieces = text.split(/<br\s*\/?>/gi);
    const out: React.ReactNode[] = [];
    pieces.forEach((part, idx) => {
      if (idx > 0) out.push(<br key={`br-${idx}`} />);
      out.push(...renderInlineSegment(part, `seg-${idx}-`));
    });
    return out;
  }
  return renderInlineSegment(text, '');
}

function renderInlineSegment(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*[^*\n]+\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={`${keyPrefix}c-${keyIdx++}`}
          className="mx-0.5 rounded-[4px] bg-black/[0.055] px-1 py-0.5 font-mono text-[11.5px] text-[#141413]"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={`${keyPrefix}b-${keyIdx++}`} className="font-semibold text-[#141413]">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      nodes.push(
        <del key={`${keyPrefix}d-${keyIdx++}`} className="text-[#8e8d87]">
          {token.slice(2, -2)}
        </del>
      );
    } else if (match[2] && match[3]) {
      nodes.push(
        <a
          key={`${keyPrefix}a-${keyIdx++}`}
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-[#141413] underline decoration-black/25 underline-offset-2 hover:decoration-[#141413]"
        >
          {match[2]}
        </a>
      );
    } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      nodes.push(
        <em key={`${keyPrefix}i-${keyIdx++}`} className="italic text-[#3d3d3a]">
          {token.slice(1, -1)}
        </em>
      );
    } else {
      nodes.push(token);
    }
    lastIdx = match.index + token.length;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

const CodeBlock: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const { tx } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div
      data-studio-dark-zone="true"
      className="overflow-hidden rounded-[7px] border border-black/[0.08] bg-[#171717]"
    >
      <div className="flex items-center justify-between border-b border-white/10 px-2.5 py-1 text-[10px] text-zinc-400">
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={() => {
            void copyTextToClipboard(code.trimEnd());
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] whitespace-nowrap text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100"
        >
          {copied ? <Check className="h-2.5 w-2.5 text-emerald-400" /> : <Copy className="h-2.5 w-2.5" />}
          <span>{copied ? tx('已复制', 'Copied') : tx('复制', 'Copy')}</span>
        </button>
      </div>
      <pre className="thin-scroll overflow-x-auto p-2.5 font-mono text-[11px] leading-relaxed text-zinc-200">
        <code>{code.trimEnd()}</code>
      </pre>
    </div>
  );
};

function parseTableRows(lines: string[]): { headers: string[]; rows: string[][] } | null {
  if (lines.length < 2) return null;
  if (!lines[0].includes('|') || !/^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[1])) return null;
  const splitRow = (line: string) =>
    line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim());
  const headers = splitRow(lines[0]);
  if (headers.length === 0) return null;
  const rows = lines.slice(2).map(splitRow);
  return { headers, rows };
}

const MarkdownTableBlock: React.FC<{ headers: string[]; rows: string[][] }> = ({
  headers,
  rows,
}) => {
  const { tx } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [overflowRight, setOverflowRight] = useState(false);
  const overflowRightRef = useRef(false);
  const scrollRafRef = useRef(0);
  const [hasOverflow, setHasOverflow] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const overflows = el.scrollWidth > el.clientWidth + 4;
      const nextRight = overflows && el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
      overflowRightRef.current = nextRight;
      setHasOverflow((prev) => (prev === overflows ? prev : overflows));
      setOverflowRight((prev) => (prev === nextRight ? prev : nextRight));
    };
    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(measure);
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleMeasure) : null;
    ro?.observe(el);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (scrollRafRef.current) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = 0;
      }
      ro?.disconnect();
    };
  }, [headers, rows]);

  const colWidths = headers.map((h, ci) => {
    const maxLen = Math.max(
      h.length,
      ...rows.map((r) => (r[ci] || '').replace(/<br\s*\/?>/gi, ' ').length)
    );
    if (maxLen > 48) return 'min-w-[180px] max-w-[240px]';
    if (maxLen > 20) return 'min-w-[136px] max-w-[200px]';
    return 'min-w-[84px]';
  });

  return (
    <div className="relative overflow-hidden rounded-[7px] border border-black/[0.08] bg-white">
      <div
        ref={scrollRef}
        onScroll={() => {
          if (scrollRafRef.current) return;
          scrollRafRef.current = window.requestAnimationFrame(() => {
            scrollRafRef.current = 0;
            const el = scrollRef.current;
            if (!el) return;
            const nextRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
            if (overflowRightRef.current !== nextRight) {
              overflowRightRef.current = nextRight;
              setOverflowRight(nextRight);
            }
          });
        }}
        className="thin-scroll overflow-x-auto"
      >
        <table className="w-max min-w-full border-collapse text-left text-[11.5px] leading-[1.55]">
          <thead className="bg-[#fafaf9] text-[#575652]">
            <tr>
              {headers.map((h, hi) => (
                <th
                  key={hi}
                  className={`border-b border-black/[0.07] px-2.5 py-1.5 font-medium whitespace-nowrap ${colWidths[hi]}`}
                >
                  {renderInline(h)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-black/[0.05] bg-white">
            {rows.map((row, ri) => (
              <tr key={ri}>
                {headers.map((_, ci) => (
                  <td
                    key={ci}
                    className={`px-2.5 py-2 align-top text-[#2b2b28] ${colWidths[ci]}`}
                  >
                    {renderInline(row[ci] || '')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {overflowRight && (
        <div className="pointer-events-none absolute top-0 right-0 bottom-0 w-7 bg-gradient-to-l from-white via-white/75 to-transparent" />
      )}
      {hasOverflow && (
        <div className="flex items-center justify-between border-t border-black/[0.05] bg-[#fafaf9] px-2.5 py-1 text-[10px] text-[#8e8d87]">
          <span>{tx(`共 ${headers.length} 列`, `${headers.length} columns`)}</span>
          <span>
            {overflowRight
              ? tx('← 左右滑动查看完整表格 →', '← Scroll horizontally for full table →')
              : tx('已滑动至末尾', 'Scrolled to end')}
          </span>
        </div>
      )}
    </div>
  );
};

export const ChatMarkdown: React.FC<{
  content: string;
  streaming?: boolean;
}> = React.memo(({ content, streaming = false }) => {
  if (!content) return null;

  // Handle unclosed trailing code fence gracefully during live SSE streaming
  const normalized = (() => {
    const fenceCount = (content.match(/```/g) || []).length;
    return fenceCount % 2 === 1 ? `${content}\n\`\`\`` : content;
  })();

  const segments = normalized.split(/(```[\w-]*\n[\s\S]*?```)/g);

  return (
    <div className="space-y-2 text-[13px] leading-[1.68] text-[#2b2b28]">
      {segments.map((seg, segIdx) => {
        if (!seg) return null;

        if (seg.startsWith('```') && seg.endsWith('```')) {
          const inner = seg.slice(3, -3);
          const nl = inner.indexOf('\n');
          const lang = nl >= 0 ? inner.slice(0, nl).trim() : '';
          const code = nl >= 0 ? inner.slice(nl + 1) : inner;
          return <CodeBlock key={`code-${segIdx}`} lang={lang} code={code} />;
        }

        const blocks = seg.split(/\n{2,}/).filter((b) => b.trim().length > 0);
        return blocks.map((block, bIdx) => {
          const lines = block.split('\n').filter((l) => l.trim().length > 0);
          if (lines.length === 0) return null;

          // Horizontal rule
          if (lines.length === 1 && /^\s*([-*_])\1{2,}\s*$/.test(lines[0])) {
            return <hr key={`hr-${segIdx}-${bIdx}`} className="my-2 border-t border-black/[0.08]" />;
          }

          // Markdown table (smart column min-widths + subtle horizontal scroll cue)
          const table = parseTableRows(lines);
          if (table) {
            return (
              <MarkdownTableBlock
                key={`tbl-${segIdx}-${bIdx}`}
                headers={table.headers}
                rows={table.rows}
              />
            );
          }

          // Blockquote block
          if (lines.every((l) => /^\s*>\s?/.test(l))) {
            return (
              <blockquote
                key={`bq-${segIdx}-${bIdx}`}
                className="space-y-1 border-l-2 border-black/[0.16] bg-[#fafaf9] py-1.5 pr-2.5 pl-3 text-[12.5px] text-[#575652]"
              >
                {lines.map((l, li) => (
                  <p key={li}>{renderInline(l.replace(/^\s*>\s?/, ''))}</p>
                ))}
              </blockquote>
            );
          }

          // Single-line heading (# / ## / ### / ####)
          if (lines.length === 1 && /^#{1,4}\s+/.test(lines[0])) {
            const cleaned = lines[0].replace(/^#{1,4}\s+/, '');
            return (
              <div
                key={`h-${segIdx}-${bIdx}`}
                className="pt-1 text-[13px] font-semibold text-[#181715]"
              >
                {renderInline(cleaned)}
              </div>
            );
          }

          // Bullet list
          if (lines.every((l) => /^\s*[-*•]\s+/.test(l))) {
            return (
              <ul key={`ul-${segIdx}-${bIdx}`} className="list-disc space-y-1 pl-4 marker:text-[#a2a19b]">
                {lines.map((l, li) => (
                  <li key={li}>{renderInline(l.replace(/^\s*[-*•]\s+/, ''))}</li>
                ))}
              </ul>
            );
          }

          // Numbered list (preserve explicit start number across loose blank-line-separated items)
          if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) {
            const firstNumMatch = lines[0].match(/^\s*(\d+)[.)]\s+/);
            const startNum = firstNumMatch ? Number.parseInt(firstNumMatch[1], 10) : 1;
            return (
              <ol
                key={`ol-${segIdx}-${bIdx}`}
                start={Number.isFinite(startNum) && startNum > 1 ? startNum : undefined}
                className="list-decimal space-y-1.5 pl-4 marker:font-mono marker:text-[11.5px] marker:text-[#8e8d87]"
              >
                {lines.map((l, li) => (
                  <li key={li}>{renderInline(l.replace(/^\s*\d+[.)]\s+/, ''))}</li>
                ))}
              </ol>
            );
          }

          // Mixed block or paragraph
          return (
            <div key={`p-${segIdx}-${bIdx}`} className="space-y-1">
              {lines.map((line, li) => {
                if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
                  return <hr key={li} className="my-1.5 border-t border-black/[0.08]" />;
                }
                if (/^#{1,4}\s+/.test(line)) {
                  return (
                    <div
                      key={li}
                      className="pt-1 text-[13px] font-semibold text-[#181715]"
                    >
                      {renderInline(line.replace(/^#{1,4}\s+/, ''))}
                    </div>
                  );
                }
                if (/^\s*>\s?/.test(line)) {
                  return (
                    <div
                      key={li}
                      className="border-l-2 border-black/[0.16] pl-2.5 text-[12.5px] text-[#575652]"
                    >
                      {renderInline(line.replace(/^\s*>\s?/, ''))}
                    </div>
                  );
                }
                if (/^\s*[-*•]\s+/.test(line)) {
                  return (
                    <div key={li} className="flex items-start gap-1.5 pl-1">
                      <span className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-[#8e8d87]" />
                      <span className="flex-1">{renderInline(line.replace(/^\s*[-*•]\s+/, ''))}</span>
                    </div>
                  );
                }
                if (/^\s*\d+[.)]\s+/.test(line)) {
                  const numMatch = line.match(/^\s*(\d+[.)])\s+(.*)$/);
                  if (numMatch) {
                    return (
                      <div key={li} className="flex items-start gap-1.5 pl-0.5">
                        <span className="shrink-0 font-mono text-[11.5px] text-[#8e8d87]">
                          {numMatch[1]}
                        </span>
                        <span className="flex-1">{renderInline(numMatch[2])}</span>
                      </div>
                    );
                  }
                }
                return (
                  <p key={li} className="whitespace-pre-wrap">
                    {renderInline(line)}
                  </p>
                );
              })}
            </div>
          );
        });
      })}
      {streaming && (
        <span className="ml-0.5 inline-block h-3.5 w-[2px] animate-pulse bg-[#141413] align-middle" />
      )}
    </div>
  );
});
ChatMarkdown.displayName = 'ChatMarkdown';
