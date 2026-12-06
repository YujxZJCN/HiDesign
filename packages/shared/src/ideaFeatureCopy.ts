import type { GenUIDecisionSurface } from './index';

/**
 * Normalizes persisted or LLM-generated Step 03 Idea feature checklist titles so legacy
 * "首版" / "首版功能范围" / "首版功能范围（v1）" / "v1 scope" wording never leaks back into
 * system prompts, chat traces, or follow-up tool calls, while preserving concise domain-specific
 * feature titles (e.g. "核心功能模块", "听友互动功能", "API v1 文档管理").
 */
export function sanitizeIdeaFeatureTitle(rawTitle?: string | null): string {
  const normalized = (rawTitle || '')
    .trim()
    // Strip parenthesized release markers like （v1） / (v1.0) / （首版） / （首版功能范围）
    .replace(
      /[（(]\s*(?:v1(?:\.0)?(?:\s*(?:scope|范围|功能|功能范围|模块|清单))?|首版(?:功能)?(?:范围)?)\s*[）)]/gi,
      ''
    )
    // Strip English v1 scope / feature scope / scope checklist phrases
    .replace(/\bv1(?:\.0)?\s*(?:scope|modules?|features?)(?:\s*(?:checklist|list|scope))?\b/gi, '')
    .replace(/\b(?:product|core|feature|features)\s+scope(?:\s*(?:checklist|list))?\b/gi, '')
    .replace(/\bscope\s*(?:checklist|list|decision)\b/gi, '')
    // Strip v1 / v1.0 adjacent to Chinese feature/scope terms while preserving real technical terms like "API v1 文档管理"
    .replace(
      /(^|[^A-Za-z0-9_])v1(?:\.0)?(?=\s*(?:功能|范围|模块|清单|核心|首版|$))/gi,
      (match, prefix: string, offset: number, full: string) => {
        const before = full.slice(0, offset + prefix.length);
        if (/\b(?:API|SDK|HTTP|TLS|OAuth)\s+$/i.test(before)) {
          return match;
        }
        return prefix;
      }
    )
    .replace(/首版/g, '')
    // Collapse composite legacy scope suffixes cleanly (avoids broken "功能卡" or doubled "功能模块功能")
    .replace(/(?:功能)?范围(?:确认|决策卡?|清单)/g, '功能')
    .replace(/功能(?:模块)?范围/g, (m) => (m.includes('模块') ? '功能模块' : '功能'))
    .replace(/模块范围/g, '模块')
    .replace(/范围功能/g, '功能')
    .replace(/范围/g, '功能')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[：:·\-—/、，,\s]+|[：:·\-—/、，,\s]+$/g, '')
    .trim();

  if (
    !normalized ||
    /^(?:产品)?(?:功能|确认|清单|模块|决策|决策卡|功能确认|功能清单|功能模块|功能决策|功能决策卡)$/.test(
      normalized
    )
  ) {
    return '产品功能';
  }
  return normalized;
}

/**
 * Strips legacy "首版" / "v1" prefixes and punctuation from Idea Step 03 option tags
 * while preserving concise priority badges like "核心" / "可选".
 */
export function sanitizeIdeaFeatureTag(rawTag?: string | null): string | undefined {
  if (!rawTag) return undefined;
  const cleaned = rawTag
    .trim()
    .replace(/[（(]\s*(?:v1(?:\.0)?|首版)\s*[）)]/gi, '')
    .replace(/^(?:首版|v1(?:\.0)?)\s*[（(]\s*([^（）()]+?)\s*[）)]$/i, '$1')
    .replace(/(?:非首版|首版外|首版后|首版暂缓|首版不做)/g, '可选')
    .replace(/(?:首版|v1(?:\.0)?)\s*[·\-—/:：]?\s*(?:必备|必选|必做|推荐|核心)/gi, '核心')
    .replace(/(?:首版|v1(?:\.0)?)\s*[·\-—/:：]?\s*(?:可选|可后置|进阶|加分|延后)/gi, (m) =>
      /可后置/.test(m) ? '可后置' : /进阶/.test(m) ? '进阶' : /加分/.test(m) ? '加分' : '可选'
    )
    .replace(/\bv1(?:\.0)?\b/gi, '')
    .replace(/首版/g, '')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/^[：:·\-—/、，,\s]+|[：:·\-—/、，,\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || undefined;
}

/**
 * Formats the Idea-stage Step 03 tool step & `actionsTaken` label without repeating "产品功能" twice.
 */
export function formatIdeaFeatureActionLabel(
  rawTitle?: string | null,
  optionCount?: number
): string {
  const cleanTitle = sanitizeIdeaFeatureTitle(rawTitle);
  if (cleanTitle && cleanTitle !== '产品功能') {
    return `更新产品功能：${cleanTitle}`;
  }
  return typeof optionCount === 'number' && optionCount > 0
    ? `更新产品功能（${optionCount} 项）`
    : '更新产品功能';
}

/**
 * Normalizes historical system-generated Idea-stage execution trace labels (`toolSteps[].label`
 * and `actionsTaken[]`) at display time and in multi-turn `[Executed: ...]` history without
 * mutating persisted user data on disk or altering user/assistant prose.
 */
export function normalizeLegacyIdeaTraceLabel(rawLabel: string): string {
  if (!rawLabel) return rawLabel;
  const legacyCardMatch = rawLabel.match(/^更新首版范围(?:决策卡|选项)[：:]\s*(.*)$/);
  if (legacyCardMatch) {
    return formatIdeaFeatureActionLabel(legacyCardMatch[1]);
  }
  if (rawLabel.startsWith('更新')) {
    return rawLabel
      .replace(/产品方向取舍/g, '产品方向')
      .replace(/首版范围（(\d+\s*项)）/g, '产品功能（$1）')
      .replace(/首版范围/g, '产品功能');
  }
  return rawLabel;
}

/**
 * Returns a display-safe view of a persisted Idea Step 03 surface with legacy "首版"/"v1"
 * option tag prefixes cleaned, returning the original object reference unchanged when clean.
 */
export function sanitizeIdeaSurfaceForDisplay(
  surface: GenUIDecisionSurface | null
): GenUIDecisionSurface | null {
  if (!surface) return null;
  let changed = false;
  const nextOptions = surface.options.map((opt) => {
    const nextTag = sanitizeIdeaFeatureTag(opt.tag);
    if (nextTag === opt.tag) return opt;
    changed = true;
    const { tag: _removed, ...rest } = opt;
    return nextTag ? { ...rest, tag: nextTag } : rest;
  });
  return changed ? { ...surface, options: nextOptions } : surface;
}
