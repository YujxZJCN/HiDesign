import {
  buildAssetBomHtmlSection,
  buildAssetBomMarkdownSection,
  detectPrototypeNaturalViewport,
  extractHtmlTitle,
  formatCollaboratorDisplayName,
  formatCommentElementLabel,
  getProjectLifecycleStatusLabel,
  isPrototypeDesignSystemOverridden,
  isWorkspaceResourceKind,
  normalizeProjectFolder,
  normalizeProjectLifecycleStatus,
  normalizeProjectScreens,
  normalizeProjectTags,
  normalizePrototypeArchitecture,
  normalizeResourceLicenseType,
  normalizeScreenFilePath,
  normalizeWireframeDevice,
  normalizeWireframeLayout,
  parseResourceUri,
  resolveEffectivePrototypeArchitecture,
  resolveEntryScreenFilePath,
  sanitizeExcalidrawSceneJson,
  scanPrototypeScreenLinks,
  type ArtifactVersionRecord,
  type ChatTurnRecord,
  type ContextChipRef,
  type CritiqueItemRecord,
  type DesignSystemCatalogItem,
  type DesignSystemLinkedResources,
  type HiDesignEmbeddedBrandKit,
  type HiDesignEmbeddedCasBlob,
  type HiDesignEmbeddedCustomDesignSystem,
  type HiDesignEmbeddedResource,
  type HiDesignEmbeddedResourceBundle,
  type HiDesignProjectArchiveV1,
  type ProjectRecord,
  type StageMode,
  type StageSyncState,
  type UiLocale,
  type WorkspaceBrandAssetRecord,
  type WorkspaceResourceHistoryEntry,
  type WorkspaceResourceMeta,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import type { FallbackPdfSection } from '@hidesign/agent-core';
import type { PreInlinedResourceEntry } from '@hidesign/open-design-kit/preview-runtime';
import { buildPrototypeThumbnailSrcDoc } from './thumbnailScale';
import { buildStandaloneSketchSvgMarkup } from './sketchRasterizer';

export interface ProductSpecBuildOptions {
  tokensCss: string;
  designMd?: string;
  designSystemLabel?: string;
  brandAssets?: readonly WorkspaceBrandAssetRecord[];
  closureResources?: readonly WorkspaceResourceRecord[];
  effectiveResourceLock?: Record<string, string>;
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
  locale?: UiLocale;
  exportedAtIso?: string;
}

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeSrcDocAttr(html: string): string {
  return html
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;');
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTagsToText(fragment: string): string {
  return decodeHtmlEntities(
    fragment
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  );
}

interface ScreenSemanticDigest {
  headings: string[];
  ctas: string[];
  inputs: string[];
  overlays: string[];
  tabs: string[];
  viewStates: string[];
}

function analyzeScreenHtmlDigest(html: string): ScreenSemanticDigest {
  const clean = (html || '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '');

  const collectUnique = (items: string[], cap: number): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
      const t = item.trim();
      if (!t || t.length > 72) continue;
      const k = t.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(t);
      if (out.length >= cap) break;
    }
    return out;
  };

  const headings: string[] = [];
  const headingRe = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = headingRe.exec(clean)) !== null) {
    const text = stripTagsToText(m[2]);
    if (text) headings.push(text);
  }

  const ctas: string[] = [];
  const btnRe = /<(?:button|a)\b([^>]*)>([\s\S]*?)<\/(?:button|a)>/gi;
  while ((m = btnRe.exec(clean)) !== null) {
    const attrs = m[1] || '';
    const aria = /\baria-label\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const label = stripTagsToText(m[2]) || decodeHtmlEntities(aria?.[1] ?? aria?.[2] ?? '');
    if (label) ctas.push(label);
  }

  const inputs: string[] = [];
  const inputRe = /<(?:input|textarea|select)\b([^>]*)>/gi;
  while ((m = inputRe.exec(clean)) !== null) {
    const attrs = m[1] || '';
    const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const inputType = (typeMatch?.[1] ?? typeMatch?.[2] ?? 'text').toLowerCase();
    if (inputType === 'hidden') continue;
    const ph = /\bplaceholder\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const aria = /\baria-label\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const nameAttr = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const desc = decodeHtmlEntities(
      ph?.[1] ?? ph?.[2] ?? aria?.[1] ?? aria?.[2] ?? nameAttr?.[1] ?? nameAttr?.[2] ?? inputType
    );
    if (desc) inputs.push(`${desc} (${inputType})`);
  }

  const overlays: string[] = [];
  const dialogRe = /<(?:dialog|[a-z0-9-]+)\b([^>]*?(?:\brole\s*=\s*["']dialog["']|\bdata-modal|\bdata-drawer|<dialog)[^>]*)>/gi;
  while ((m = dialogRe.exec(clean)) !== null) {
    const attrs = m[1] || '';
    const idMatch = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const aria = /\baria-label\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const modalAttr = /\bdata-(?:modal|drawer)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const label = decodeHtmlEntities(
      aria?.[1] ?? aria?.[2] ?? modalAttr?.[1] ?? modalAttr?.[2] ?? idMatch?.[1] ?? idMatch?.[2] ?? 'Dialog'
    );
    overlays.push(label);
  }

  const tabs: string[] = [];
  const tabRe = /<[a-z0-9-]+\b[^>]*?(?:\brole\s*=\s*["']tab["']|\bdata-tab\s*=)[^>]*>([\s\S]*?)<\/[a-z0-9-]+>/gi;
  while ((m = tabRe.exec(clean)) !== null) {
    const t = stripTagsToText(m[1]);
    if (t) tabs.push(t);
  }

  const viewStates: string[] = [];
  const stateRe = /\bdata-state-view\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  while ((m = stateRe.exec(clean)) !== null) {
    const st = (m[1] ?? m[2] ?? '').trim();
    if (st) viewStates.push(st);
  }

  return {
    headings: collectUnique(headings, 6),
    ctas: collectUnique(ctas, 8),
    inputs: collectUnique(inputs, 6),
    overlays: collectUnique(overlays, 5),
    tabs: collectUnique(tabs, 6),
    viewStates: collectUnique(viewStates, 4),
  };
}

function summarizeSketchSceneForPrd(sketchSceneJson: string | undefined): {
  elementCount: number;
  frames: string[];
  labels: string[];
  arrowCount: number;
} {
  if (!sketchSceneJson || !sketchSceneJson.trim()) {
    return { elementCount: 0, frames: [], labels: [], arrowCount: 0 };
  }
  try {
    const parsed = JSON.parse(sketchSceneJson) as {
      elements?: Array<{
        type?: string;
        name?: string;
        text?: string;
        isDeleted?: boolean;
      }>;
    };
    const elements = Array.isArray(parsed.elements)
      ? parsed.elements.filter((el) => el && !el.isDeleted)
      : [];
    const frames: string[] = [];
    const labels: string[] = [];
    let arrowCount = 0;
    for (const el of elements) {
      if (el.type === 'frame' && typeof el.name === 'string' && el.name.trim()) {
        frames.push(el.name.trim());
      } else if (el.type === 'arrow') {
        arrowCount += 1;
      } else if (el.type === 'text' && typeof el.text === 'string') {
        const clean = el.text.replace(/\s+/g, ' ').trim();
        if (clean && clean.length >= 2 && clean.length <= 48 && !labels.includes(clean)) {
          labels.push(clean);
        }
      }
    }
    return {
      elementCount: elements.length,
      frames: frames.slice(0, 12),
      labels: labels.slice(0, 16),
      arrowCount,
    };
  } catch {
    return { elementCount: 0, frames: [], labels: [], arrowCount: 0 };
  }
}

export function extractCoreCssTokensSummary(
  tokensCss: string
): Array<{ name: string; value: string }> {
  if (!tokensCss || !tokensCss.trim()) return [];
  // Prefer :root block declarations first so dark-theme overrides do not shadow primary tokens
  const rootBlockMatch = tokensCss.match(/:root\s*\{([\s\S]*?)\}/);
  const scanTarget = rootBlockMatch ? rootBlockMatch[1] : tokensCss;
  const seen = new Set<string>();
  const priorityKeys = [
    '--bg',
    '--surface',
    '--fg',
    '--ink',
    '--muted',
    '--border',
    '--accent',
    '--accent-on',
    '--radius',
    '--radius-md',
    '--font-display',
    '--font-body',
  ];
  const map = new Map<string, string>();
  const varRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+);/g;
  let m: RegExpExecArray | null;
  while ((m = varRe.exec(scanTarget)) !== null) {
    const key = m[1].trim();
    const val = m[2].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
    if (!key || !val || map.has(key)) continue;
    map.set(key, val.slice(0, 96));
  }
  const ordered: Array<{ name: string; value: string }> = [];
  for (const pk of priorityKeys) {
    const val = map.get(pk);
    if (val) {
      seen.add(pk);
      ordered.push({ name: pk, value: val });
    }
  }
  for (const [k, v] of map.entries()) {
    if (seen.has(k)) continue;
    ordered.push({ name: k, value: v });
    if (ordered.length >= 18) break;
  }
  return ordered;
}

function escapeMdTableCell(raw: string): string {
  return String(raw ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

/**
 * Generates a structured Markdown PRD ready for 1-click paste or import into Feishu Docs (飞书文档)
 * and Notion, covering Product Brief, Selected Direction, Scope Decisions, Wireframe summary,
 * Screen Inventory & Navigation Matrix, Broken-Link Audit, Design Tokens, and Actionable Checklists.
 */
function coerceSafeProjectShape(rawProject: ProjectRecord): ProjectRecord {
  const base = normalizeProjectScreens(rawProject);
  const rawGraph = (base.productGraph || {}) as ProjectRecord['productGraph'] & {
    designTensions?: ProjectRecord['productGraph']['tensionCards'];
  };
  const tensionCards = Array.isArray(rawGraph.tensionCards)
    ? rawGraph.tensionCards
    : Array.isArray(rawGraph.designTensions)
      ? rawGraph.designTensions
      : [];
  const genuiSurfaces = Array.isArray(rawGraph.genuiSurfaces) ? rawGraph.genuiSurfaces : [];
  const screens = Array.isArray(rawGraph.screens) ? rawGraph.screens : [];
  const comments = Array.isArray(base.comments) ? base.comments : [];
  const critiques = Array.isArray(base.critiques) ? base.critiques : [];
  const versions = Array.isArray(base.versions) ? base.versions : [];
  const messages = Array.isArray(base.messages) ? base.messages : [];
  const files = base.files && typeof base.files === 'object' ? base.files : {};
  return {
    ...base,
    files,
    comments,
    critiques,
    versions,
    messages,
    productGraph: {
      ...rawGraph,
      brief: typeof rawGraph.brief === 'string' ? rawGraph.brief : '',
      activeTensionId: typeof rawGraph.activeTensionId === 'string' ? rawGraph.activeTensionId : '',
      designSystemSlug: rawGraph.designSystemSlug || 'claude',
      wireframeTemplateSlug: rawGraph.wireframeTemplateSlug || 'wireframe-sketch',
      prototypeTemplateSlug: rawGraph.prototypeTemplateSlug || 'web-prototype',
      tweaks: {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
        ...((rawGraph.tweaks as Partial<ProjectRecord['productGraph']['tweaks']> | undefined) || {}),
      },
      tensionCards,
      genuiSurfaces,
      screens,
    },
  };
}

export function buildStructuredPrdMarkdown(
  rawProject: ProjectRecord,
  opts: ProductSpecBuildOptions
): string {
  const locale: UiLocale = opts.locale === 'en' ? 'en' : 'zh';
  const isEn = locale === 'en';
  const project = coerceSafeProjectShape(rawProject);
  const statusLabel = getProjectLifecycleStatusLabel(project.lifecycleStatus, locale);
  const dsLabel = opts.designSystemLabel || project.productGraph.designSystemSlug || 'claude';
  const sketchSummary = summarizeSketchSceneForPrd(project.sketchSceneJson);
  const effectiveArch = resolveEffectivePrototypeArchitecture(
    project.productGraph,
    sketchSummary.frames.length
  );
  const entryScreen = resolveEntryScreenFilePath(project);
  const linkScan = scanPrototypeScreenLinks(project.files);
  const openComments = project.comments.filter((c) => c.status === 'open');
  const openCritiques = project.critiques.filter((c) => !c.resolved);
  const activeTension = project.productGraph.tensionCards.find(
    (t) => t.id === project.productGraph.activeTensionId
  );
  const resolvedDecisions = project.productGraph.genuiSurfaces.filter(
    (s) => Array.isArray(s.resolvedValue) && s.resolvedValue.length > 0
  );
  const exportedAt = opts.exportedAtIso || project.updatedAt || new Date().toISOString();

  const lines: string[] = [];
  lines.push(
    `# ${project.name} — ${isEn ? 'Product Requirements & Design Specification (PRD)' : '产品需求与交互设计规格说明书（PRD）'}`
  );
  lines.push('');
  lines.push(
    `> ${
      isEn
        ? `Status: **${statusLabel}** · Design System: **${dsLabel}** · Screens: **${project.productGraph.screens.length}** · Open Action Items: **${openComments.length + openCritiques.length}**`
        : `当前状态：**${statusLabel}** · 设计规范：**${dsLabel}** · 原型页面：**${project.productGraph.screens.length} 页** · 待办评审项：**${openComments.length + openCritiques.length} 项**`
    }`
  );
  lines.push('');

  // Metadata table
  lines.push(isEn ? '| Field | Value |' : '| 属性 | 内容 |');
  lines.push('| :--- | :--- |');
  lines.push(`| ${isEn ? 'Project Name' : '项目名称'} | ${escapeMdTableCell(project.name)} |`);
  lines.push(`| ${isEn ? 'Lifecycle Status' : '生命周期状态'} | ${escapeMdTableCell(statusLabel)} |`);
  if (project.folder) {
    lines.push(`| ${isEn ? 'Folder' : '归属文件夹'} | ${escapeMdTableCell(project.folder)} |`);
  }
  if (project.tags && project.tags.length > 0) {
    lines.push(
      `| ${isEn ? 'Tags' : '项目标签'} | ${project.tags.map((t) => `\`${escapeMdTableCell(t)}\``).join(', ')} |`
    );
  }
  lines.push(`| ${isEn ? 'Design System' : '视觉设计规范'} | \`${escapeMdTableCell(dsLabel)}\` |`);
  lines.push(
    `| ${isEn ? 'Prototype Architecture' : '原型架构模式'} | \`${escapeMdTableCell(effectiveArch)}\` (${isEn ? 'Entry' : '入口'}: \`${escapeMdTableCell(entryScreen)}\`) |`
  );
  lines.push(`| ${isEn ? 'Exported / Updated' : '更新时间'} | \`${escapeMdTableCell(exportedAt)}\` |`);
  lines.push('');

  // Section 1: Product Brief & Positioning
  lines.push(isEn ? '## 1. Product Brief & Positioning' : '## 1. 产品简报与核心定位');
  lines.push('');
  lines.push(
    project.productGraph.brief?.trim() ||
      (isEn ? '_No product brief recorded yet._' : '_暂未填写产品简报。_')
  );
  lines.push('');

  if (activeTension) {
    lines.push(isEn ? '### Selected Product & Visual Direction' : '### 已选产品与体验主张');
    lines.push(`- **${activeTension.title}** — ${activeTension.tagline}`);
    lines.push(`- **${isEn ? 'Target Persona' : '目标人群'}**: ${activeTension.persona}`);
    lines.push(`- **${isEn ? 'Core Differentiator' : '核心差异化'}**: ${activeTension.differentiator}`);
    lines.push('');
  }

  if (resolvedDecisions.length > 0) {
    lines.push(isEn ? '### Confirmed Scope & Functional Decisions' : '### 已确认功能范围与关键决策');
    for (const surface of resolvedDecisions) {
      const selectedLabels = (surface.resolvedValue || []).map((valId) => {
        const opt = surface.options.find((o) => o.id === valId);
        return opt ? opt.label : valId;
      });
      lines.push(`- **${surface.title}**: ${selectedLabels.join(isEn ? ', ' : '、')}`);
    }
    lines.push('');
  }

  // Section 2: Screen Inventory & Navigation Matrix
  lines.push(
    isEn ? '## 2. Screen Inventory & Navigation Matrix' : '## 2. 页面架构与交互流转矩阵'
  );
  lines.push('');
  if (project.productGraph.screens.length === 0) {
    lines.push(isEn ? '_No prototype screens generated yet._' : '_暂未生成原型页面。_');
    lines.push('');
  } else {
    lines.push(
      isEn
        ? '| # | Screen Title | File | Route | Purpose | Outgoing Links | Incoming Links |'
        : '| 编号 | 页面名称 | 文件路径 | 路由 | 核心职责 | 跳出目标 | 来源入口 |'
    );
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const scr of project.productGraph.screens) {
      const isEntry = scr.filePath === entryScreen;
      const outgoing = linkScan.outgoingByFile[scr.filePath] || [];
      const incoming = linkScan.incomingByFile[scr.filePath] || [];
      const purpose =
        scr.purpose?.trim() ||
        extractHtmlTitle(project.files[scr.filePath]) ||
        (isEntry ? (isEn ? 'Primary entry screen' : '核心主入口页面') : '-');
      lines.push(
        `| ${escapeMdTableCell(scr.code)} | **${escapeMdTableCell(scr.title)}**${isEntry ? (isEn ? ' _(Entry)_' : ' _（入口）_') : ''} | \`${escapeMdTableCell(scr.filePath)}\` | \`${escapeMdTableCell(scr.route)}\` | ${escapeMdTableCell(purpose)} | ${
          outgoing.length > 0 ? outgoing.map((f) => `\`${escapeMdTableCell(f)}\``).join(', ') : '-'
        } | ${
          incoming.length > 0 ? incoming.map((f) => `\`${escapeMdTableCell(f)}\``).join(', ') : '-'
        } |`
      );
    }
    lines.push('');
    if (linkScan.brokenLinks.length > 0) {
      lines.push(
        `> ⚠️ **${isEn ? 'Broken Navigation Targets Detected' : '检测到未闭环跳转断链'} (${linkScan.brokenLinks.length})**: ${linkScan.brokenLinks
          .map((b) => `\`${b.fromFilePath}\` → \`${b.targetFilePath}\` (${b.source})`)
          .join('; ')}`
      );
      lines.push('');
    }
  }

  // Section 3: Wireframe Structure Overview
  lines.push(isEn ? '## 3. Wireframe Structure Overview' : '## 3. 线框图结构概览');
  lines.push('');
  if (sketchSummary.elementCount === 0) {
    lines.push(isEn ? '_No Stage 2 wireframe elements drawn._' : '_当前项目暂无 Stage 2 线框草图元素。_');
  } else {
    lines.push(
      isEn
        ? `- **Wireframe Elements**: ${sketchSummary.elementCount} shapes (${sketchSummary.frames.length} screen frames, ${sketchSummary.arrowCount} flow connectors)`
        : `- **线框规模**：共 ${sketchSummary.elementCount} 个图元（含 ${sketchSummary.frames.length} 个屏幕画框、${sketchSummary.arrowCount} 条流转连线）`
    );
    if (sketchSummary.frames.length > 0) {
      lines.push(
        `- **${isEn ? 'Wireframe Frames' : '画框列表'}**: ${sketchSummary.frames.join(' · ')}`
      );
    }
    if (sketchSummary.labels.length > 0) {
      lines.push(
        `- **${isEn ? 'Key Wireframe Annotations' : '关键区块标注'}**: ${sketchSummary.labels.join(isEn ? ', ' : '、')}`
      );
    }
  }
  lines.push('');

  // Section 4: Screen-by-Screen Functional Specifications
  if (project.productGraph.screens.length > 0) {
    lines.push(
      isEn
        ? '## 4. Screen-by-Screen Functional & State Specifications'
        : '## 4. 页面详细功能与交互状态规格'
    );
    lines.push('');
    for (const scr of project.productGraph.screens) {
      const html = project.files[scr.filePath] || '';
      const digest = analyzeScreenHtmlDigest(html);
      lines.push(`### ${scr.code} · ${scr.title} (\`${scr.filePath}\`)`);
      if (scr.purpose?.trim()) {
        lines.push(`- **${isEn ? 'Responsibility' : '页面职责'}**: ${scr.purpose.trim()}`);
      }
      if (digest.headings.length > 0) {
        lines.push(
          `- **${isEn ? 'Information Hierarchy' : '信息层级与模块'}**: ${digest.headings.join(' / ')}`
        );
      }
      if (digest.ctas.length > 0) {
        lines.push(
          `- **${isEn ? 'Interactive Actions & CTAs' : '核心操作与触发器'}**: ${digest.ctas.join(isEn ? ', ' : '、')}`
        );
      }
      if (digest.tabs.length > 0) {
        lines.push(`- **${isEn ? 'Tab Views' : '标签切换视图'}**: ${digest.tabs.join(' | ')}`);
      }
      if (digest.overlays.length > 0) {
        lines.push(
          `- **${isEn ? 'Modals & Drawers' : '弹窗与抽屉交互'}**: ${digest.overlays.join(isEn ? ', ' : '、')}`
        );
      }
      if (digest.inputs.length > 0) {
        lines.push(
          `- **${isEn ? 'Form Fields & Filters' : '表单输入与检索控件'}**: ${digest.inputs.join(isEn ? ', ' : '、')}`
        );
      }
      if (digest.viewStates.length > 0) {
        lines.push(
          `- **${isEn ? 'View Lifecycle States Covered' : '已覆盖视图生命周期状态'}**: ${digest.viewStates
            .map((s) => `\`${s}\``)
            .join(', ')}`
        );
      }
      lines.push('');
    }
  }

  // Section 5: Design System Token Summary
  const coreTokens = extractCoreCssTokensSummary(opts.tokensCss);
  lines.push(
    isEn ? '## 5. Visual Design System Token Summary' : '## 5. 视觉设计规范 Token 摘要'
  );
  lines.push('');
  if (coreTokens.length === 0) {
    lines.push(`- **${isEn ? 'Active Design System' : '当前设计规范'}**: \`${dsLabel}\``);
  } else {
    lines.push(isEn ? '| CSS Variable | Value |' : '| CSS 变量名 | 取值 |');
    lines.push('| :--- | :--- |');
    for (const tk of coreTokens) {
      lines.push(`| \`${escapeMdTableCell(tk.name)}\` | \`${escapeMdTableCell(tk.value)}\` |`);
    }
  }
  lines.push('');

  // Section 6: Actionable Critiques & Comments Checklist (Feishu / Notion native task items)
  lines.push(
    isEn
      ? '## 6. Review Critiques & Team Comment Checklist'
      : '## 6. 设计审查结论与团队批注待办清单'
  );
  lines.push('');
  if (project.comments.length === 0 && project.critiques.length === 0) {
    lines.push(
      isEn
        ? '- [x] No unresolved team comments or design review findings.'
        : '- [x] 当前暂无未解决的团队批注或设计走查问题。'
    );
  } else {
    for (const c of project.comments) {
      const checked = c.status === 'resolved_by_agent' ? 'x' : ' ';
      const author = formatCollaboratorDisplayName(c.author, locale);
      const elemLabel = formatCommentElementLabel(c.elementLabel, locale);
      const target = [c.filePath, elemLabel].filter(Boolean).join(' · ');
      lines.push(`- [${checked}] **[${author}]** (${target}): ${c.body.replace(/\r?\n/g, ' ').trim()}`);
    }
    for (const cr of project.critiques) {
      const checked = cr.resolved ? 'x' : ' ';
      const loc = cr.filePath ? ` (${cr.filePath})` : ` [${cr.stage}]`;
      lines.push(
        `- [${checked}] **[${cr.severity.toUpperCase()} · ${cr.title}]**${loc}: ${cr.comment
          .replace(/\r?\n/g, ' ')
          .trim()}`
      );
    }
  }
  lines.push('');

  if (opts.closureResources && opts.closureResources.length > 0) {
    lines.push(
      buildAssetBomMarkdownSection(
        opts.closureResources,
        opts.effectiveResourceLock || project.resourceLock || {},
        locale
      )
    );
    lines.push('');
  }

  return lines.join('\n');
}

function buildPrintSafePrototypeSrcDoc(
  rawHtml: string,
  tokensCss: string,
  tweaks: ProjectRecord['productGraph']['tweaks'],
  polarity: 'light' | 'dark',
  filePath: string,
  locale: UiLocale,
  brandAssets?: readonly WorkspaceBrandAssetRecord[],
  designSystemOverride?: boolean,
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>,
  resourceLock?: Record<string, string>
): string {
  // Render inside an opaque null-origin `sandbox="allow-scripts"` iframe using the unified
  // pre-author <head> runtime parity shim + strict `connect-src 'none'` CSP (further locked down
  // by Headless Chromium's CDP Fetch SSRF firewall in pdfRenderer.ts) so JS-driven prototypes
  // initialize their populated DOM faithfully in both Light and Dark viewports.
  return buildPrototypeThumbnailSrcDoc({
    html: rawHtml || '',
    tokensCss,
    tweaks: {
      ...tweaks,
      darkMode: polarity === 'dark',
      themePolarity: polarity,
    },
    themePolarity: polarity,
    filePath,
    brandAssets,
    locale,
    allowExternalAssets: false,
    designSystemOverride,
    renderProfile: 'pdf',
    resourceInlineMap,
    resourceLock,
    extraCspOrigins: ['https://hidesign-pdf.invalid'],
    extraCss:
      'html,body{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important;}',
  });
}

export interface MergedProductSpecDocument {
  html: string;
  documentTitle: string;
  subtitle: string;
  sections: FallbackPdfSection[];
}

/**
 * Builds the merged multi-page Product Specification HTML document (Cover + Bookmarked TOC +
 * Stage 1 Product Brief & Scope + Stage 2 Vector Wireframe + Stage 3 All Screens in Light & Dark
 * Theme Polarity + Team Comments & Review Findings) alongside structured fallback PDF sections.
 */
export function buildMergedProductSpecDocument(
  rawProject: ProjectRecord,
  opts: ProductSpecBuildOptions
): MergedProductSpecDocument {
  const locale: UiLocale = opts.locale === 'en' ? 'en' : 'zh';
  const isEn = locale === 'en';
  const project = coerceSafeProjectShape(rawProject);
  const statusLabel = getProjectLifecycleStatusLabel(project.lifecycleStatus, locale);
  const dsLabel = opts.designSystemLabel || project.productGraph.designSystemSlug || 'claude';
  const entryScreen = resolveEntryScreenFilePath(project);
  const linkScan = scanPrototypeScreenLinks(project.files);
  const sketchSvg = buildStandaloneSketchSvgMarkup(project.sketchSceneJson, {
    maxDimension: 1080,
    svgPrefix: 'spec-pdf-',
  });
  const sketchSummary = summarizeSketchSceneForPrd(project.sketchSceneJson);
  const coreTokens = extractCoreCssTokensSummary(opts.tokensCss);
  const activeTension = project.productGraph.tensionCards.find(
    (t) => t.id === project.productGraph.activeTensionId
  );
  const resolvedDecisions = project.productGraph.genuiSurfaces.filter(
    (s) => Array.isArray(s.resolvedValue) && s.resolvedValue.length > 0
  );

  const documentTitle = `${project.name} — ${
    isEn ? 'Product Design Specification' : '产品设计规格说明书'
  }`;
  const subtitle = isEn
    ? `Status: ${statusLabel} · System: ${dsLabel} · ${project.productGraph.screens.length} Screen(s) · ${project.comments.length} Comment(s)`
    : `状态：${statusLabel} · 设计规范：${dsLabel} · ${project.productGraph.screens.length} 个页面 · ${project.comments.length} 条批注`;

  // Build fallback sections for pure-Node PDF renderer parity & bookmark verification
  const fallbackSections: FallbackPdfSection[] = [
    {
      id: 'brief',
      title: isEn ? 'Product Brief & Scope' : '产品简报与功能范围',
      lines: [
        project.productGraph.brief || (isEn ? 'No product brief provided.' : '暂未填写产品简报。'),
        ...(activeTension
          ? [
              '',
              `### ${activeTension.title} — ${activeTension.tagline}`,
              `${isEn ? 'Persona' : '目标用户'}: ${activeTension.persona}`,
              `${isEn ? 'Differentiator' : '差异化特征'}: ${activeTension.differentiator}`,
            ]
          : []),
        ...resolvedDecisions.map((s) => {
          const vals = (s.resolvedValue || []).map(
            (id) => s.options.find((o) => o.id === id)?.label || id
          );
          return `• ${s.title}: ${vals.join(', ')}`;
        }),
      ],
    },
    {
      id: 'wireframe',
      title: isEn ? 'Wireframe & Navigation Architecture' : '线框全图与页面跳转架构',
      lines: [
        isEn
          ? `Wireframe Elements: ${sketchSummary.elementCount} (${sketchSummary.frames.length} frames, ${sketchSummary.arrowCount} connectors)`
          : `线框图元总数：${sketchSummary.elementCount}（${sketchSummary.frames.length} 个画框，${sketchSummary.arrowCount} 条流转连线）`,
        ...(sketchSummary.frames.length > 0
          ? [`${isEn ? 'Frames' : '画框'}: ${sketchSummary.frames.join(' / ')}`]
          : []),
        ...project.productGraph.screens.map((s) => {
          const out = linkScan.outgoingByFile[s.filePath] || [];
          return `• [${s.code}] ${s.title} (${s.filePath}) -> ${out.length > 0 ? out.join(', ') : isEn ? 'terminal' : '无跳出'}`;
        }),
        ...linkScan.brokenLinks.map(
          (b) => `• [BROKEN LINK] ${b.fromFilePath} -> ${b.targetFilePath} (${b.source})`
        ),
      ],
    },
    ...project.productGraph.screens.map((scr) => {
      const digest = analyzeScreenHtmlDigest(project.files[scr.filePath] || '');
      return {
        id: `screen-${scr.code}`,
        title: `${isEn ? 'Screen' : '原型页面'} ${scr.code}: ${scr.title} (${scr.filePath})`,
        lines: [
          ...(scr.purpose ? [`${isEn ? 'Purpose' : '核心职责'}: ${scr.purpose}`] : []),
          ...(digest.headings.length > 0
            ? [`${isEn ? 'Headings' : '标题层级'}: ${digest.headings.join(' / ')}`]
            : []),
          ...(digest.ctas.length > 0
            ? [`${isEn ? 'Actions' : '交互操作'}: ${digest.ctas.join(', ')}`]
            : []),
          ...(digest.tabs.length > 0
            ? [`${isEn ? 'Tabs' : '标签页'}: ${digest.tabs.join(' | ')}`]
            : []),
          ...(digest.overlays.length > 0
            ? [`${isEn ? 'Dialogs/Drawers' : '弹窗/抽屉'}: ${digest.overlays.join(', ')}`]
            : []),
          isEn
            ? 'Rendered in Light & Dark theme polarity viewports.'
            : '已包含浅色（Light）与深色（Dark）双主题对照视口。',
        ],
      };
    }),
    {
      id: 'tokens',
      title: isEn ? 'Design System Tokens' : '视觉设计规范 Token',
      lines:
        coreTokens.length > 0
          ? coreTokens.map((t) => `${t.name}: ${t.value}`)
          : [`Design System: ${dsLabel}`],
    },
    {
      id: 'comments',
      title: isEn ? 'Comments & Review Checklist' : '批注清单与走查结论',
      lines:
        project.comments.length === 0 && project.critiques.length === 0
          ? [isEn ? 'No comments or review critiques recorded.' : '当前暂无批注或走查记录。']
          : [
              ...project.comments.map(
                (c) =>
                  `[${c.status === 'resolved_by_agent' ? 'RESOLVED' : 'OPEN'}] ${formatCollaboratorDisplayName(c.author, locale)} (${c.filePath} · ${formatCommentElementLabel(c.elementLabel, locale)}): ${c.body}`
              ),
              ...project.critiques.map(
                (cr) =>
                  `[${cr.resolved ? 'RESOLVED' : cr.severity.toUpperCase()}] ${cr.title}: ${cr.comment}`
              ),
            ],
    },
  ];

  // Assemble print-engineered multi-page HTML with h1/h2 PDF outline bookmarks
  const tocItems: Array<{ href: string; label: string }> = [
    { href: '#sec-brief', label: isEn ? '1. Product Brief & Scope' : '1. 产品简报与功能范围' },
    {
      href: '#sec-wireframe',
      label: isEn ? '2. Wireframe & Navigation Flow' : '2. 线框全图与跳转矩阵',
    },
    ...project.productGraph.screens.map((scr, idx) => ({
      href: `#sec-screen-${idx + 1}`,
      label: `3.${idx + 1} ${scr.title} (${scr.filePath})`,
    })),
    {
      href: '#sec-comments',
      label: isEn ? '4. Team Comments & Review Summary' : '4. 批注清单与审查结论',
    },
  ];

  const naturalViewport = detectPrototypeNaturalViewport(project);
  const specVirtualW =
    naturalViewport.device === 'mobile' ? naturalViewport.virtualWidth : 1280;
  const specVirtualH =
    naturalViewport.device === 'mobile' ? naturalViewport.virtualHeight : 800;
  const specScale =
    naturalViewport.device === 'mobile'
      ? Number((338 / specVirtualW).toFixed(4))
      : 0.265;
  const specFrameHeightPx =
    naturalViewport.device === 'mobile'
      ? Math.min(540, Math.round(specVirtualH * specScale))
      : 220;

  const dsOverride = isPrototypeDesignSystemOverridden(project);
  const screenBlocksHtml = project.productGraph.screens
    .map((scr, idx) => {
      const rawHtml = project.files[scr.filePath] || '';
      const lightSrcDoc = escapeSrcDocAttr(
        buildPrintSafePrototypeSrcDoc(
          rawHtml,
          opts.tokensCss,
          project.productGraph.tweaks,
          'light',
          scr.filePath,
          locale,
          opts.brandAssets,
          dsOverride,
          opts.resourceInlineMap,
          opts.effectiveResourceLock || project.resourceLock
        )
      );
      const darkSrcDoc = escapeSrcDocAttr(
        buildPrintSafePrototypeSrcDoc(
          rawHtml,
          opts.tokensCss,
          project.productGraph.tweaks,
          'dark',
          scr.filePath,
          locale,
          opts.brandAssets,
          dsOverride,
          opts.resourceInlineMap,
          opts.effectiveResourceLock || project.resourceLock
        )
      );
      const digest = analyzeScreenHtmlDigest(rawHtml);
      const outgoing = linkScan.outgoingByFile[scr.filePath] || [];
      return `
      <section class="spec-page-break" id="sec-screen-${idx + 1}">
        <div class="sec-kicker">${isEn ? 'STAGE 3 PROTOTYPE SCREEN' : 'STAGE 3 原型页面双主题视口'} · ${escapeHtml(scr.code)}</div>
        <h2>3.${idx + 1} ${escapeHtml(scr.title)} <span class="mono-pill">${escapeHtml(scr.filePath)}</span>${
          scr.filePath === entryScreen
            ? ` <span class="status-pill">${isEn ? 'Entry' : '主入口'}</span>`
            : ''
        }</h2>
        ${scr.purpose ? `<p class="lead-p">${escapeHtml(scr.purpose)}</p>` : ''}
        <div class="dual-viewport-grid">
          <div class="viewport-card">
            <div class="viewport-bar"><span>☀️ ${isEn ? 'Light Polarity' : '浅色主题视口 (Light)'}</span><span>${specVirtualW} × ${specVirtualH}</span></div>
            <div class="viewport-frame-scale${naturalViewport.device === 'mobile' ? ' viewport-frame-mobile' : ''}" style="height:${specFrameHeightPx}px">
              <iframe sandbox="allow-scripts" onload="this.dataset.hdLoaded='1'" title="${escapeHtml(scr.title)}-light" srcdoc="${lightSrcDoc}" style="width:${specVirtualW}px;height:${specVirtualH}px;transform:translateX(-50%) scale(${specScale})"></iframe>
            </div>
          </div>
          <div class="viewport-card viewport-card-dark">
            <div class="viewport-bar viewport-bar-dark"><span>🌙 ${isEn ? 'Dark Polarity' : '深色主题视口 (Dark)'}</span><span>${specVirtualW} × ${specVirtualH}</span></div>
            <div class="viewport-frame-scale${naturalViewport.device === 'mobile' ? ' viewport-frame-mobile' : ''}" style="height:${specFrameHeightPx}px">
              <iframe sandbox="allow-scripts" onload="this.dataset.hdLoaded='1'" title="${escapeHtml(scr.title)}-dark" srcdoc="${darkSrcDoc}" style="width:${specVirtualW}px;height:${specVirtualH}px;transform:translateX(-50%) scale(${specScale})"></iframe>
            </div>
          </div>
        </div>
        <div class="meta-strip">
          <div><strong>${isEn ? 'Outgoing Links' : '跳转目标'}:</strong> ${
            outgoing.length > 0 ? outgoing.map((f) => `<code>${escapeHtml(f)}</code>`).join(', ') : '-'
          }</div>
          ${
            digest.ctas.length > 0
              ? `<div><strong>${isEn ? 'Key Actions' : '核心交互操作'}:</strong> ${escapeHtml(digest.ctas.join(' · '))}</div>`
              : ''
          }
          ${
            digest.viewStates.length > 0
              ? `<div><strong>${isEn ? 'Lifecycle States' : '覆盖状态'}:</strong> ${digest.viewStates
                  .map((s) => `<code>${escapeHtml(s)}</code>`)
                  .join(' ')}</div>`
              : ''
          }
        </div>
      </section>`;
    })
    .join('\n');

  const commentsRowsHtml =
    project.comments.length === 0 && project.critiques.length === 0
      ? `<p class="muted-note">${isEn ? 'No team comments or design review findings.' : '暂无批注或设计走查记录。'}</p>`
      : `<table class="spec-table">
          <thead>
            <tr>
              <th>${isEn ? 'Status' : '状态'}</th>
              <th>${isEn ? 'Source / Author' : '来源 / 作者'}</th>
              <th>${isEn ? 'Screen / Target' : '页面 / 锚点'}</th>
              <th>${isEn ? 'Detail' : '详情内容'}</th>
            </tr>
          </thead>
          <tbody>
            ${project.comments
              .map(
                (c) => `<tr>
                  <td><span class="badge ${c.status === 'resolved_by_agent' ? 'badge-done' : 'badge-open'}">${
                    c.status === 'resolved_by_agent'
                      ? isEn
                        ? 'Resolved'
                        : '已解决'
                      : isEn
                        ? 'Open'
                        : '待处理'
                  }</span></td>
                  <td>${escapeHtml(formatCollaboratorDisplayName(c.author, locale))}</td>
                  <td><code>${escapeHtml(c.filePath)}</code> · ${escapeHtml(formatCommentElementLabel(c.elementLabel, locale))}</td>
                  <td>${escapeHtml(c.body)}</td>
                </tr>`
              )
              .join('')}
            ${project.critiques
              .map(
                (cr) => `<tr>
                  <td><span class="badge ${cr.resolved ? 'badge-done' : 'badge-open'}">${
                    cr.resolved ? (isEn ? 'Resolved' : '已解决') : escapeHtml(cr.severity.toUpperCase())
                  }</span></td>
                  <td>${escapeHtml(cr.personaName)}</td>
                  <td><code>${escapeHtml(cr.filePath || cr.stage)}</code></td>
                  <td><strong>${escapeHtml(cr.title)}</strong> — ${escapeHtml(cr.comment)}</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>`;

  const html = `<!doctype html>
<html lang="${isEn ? 'en' : 'zh-CN'}">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(documentTitle)}</title>
  <style>
    @page { size: A4 portrait; margin: 14mm 12mm 16mm 12mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif;
      color: #181715;
      background: #ffffff;
      font-size: 12px;
      line-height: 1.6;
    }
    @media screen {
      html { background: #f3f2ee; }
      body {
        max-width: 920px;
        margin: 24px auto 48px;
        padding: 28px 32px 40px;
        border-radius: 12px;
        box-shadow: 0 12px 36px rgba(24, 23, 21, 0.08);
      }
    }
    .cover-banner {
      background: #181715;
      color: #faf9f6;
      border-radius: 10px;
      padding: 24px 26px;
      margin-bottom: 18px;
    }
    .cover-banner h1 {
      margin: 6px 0 8px;
      font-size: 22px;
      line-height: 1.25;
      letter-spacing: -0.02em;
    }
    .cover-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 11px;
      color: #d5d3cc;
    }
    .cover-chip {
      background: rgba(255,255,255,0.12);
      border-radius: 999px;
      padding: 2px 10px;
    }
    .toc-box {
      border: 1px solid #e6e4dd;
      background: #faf9f6;
      border-radius: 8px;
      padding: 14px 18px;
      margin-bottom: 20px;
    }
    .toc-title {
      font-weight: 600;
      font-size: 12px;
      margin-bottom: 8px;
      color: #3d3c37;
    }
    .toc-list {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 4px 16px;
      list-style: none;
      padding: 0;
      margin: 0;
    }
    .toc-list a {
      color: #181715;
      text-decoration: none;
      font-size: 11.5px;
    }
    .sec-kicker {
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.08em;
      color: #7c7a72;
      text-transform: uppercase;
    }
    h2 {
      margin: 4px 0 10px;
      font-size: 16px;
      border-bottom: 1px solid #eceae4;
      padding-bottom: 6px;
    }
    .lead-p { margin: 0 0 12px; color: #3d3c37; white-space: pre-wrap; }
    .spec-page-break { page-break-before: always; break-before: page; padding-top: 4px; }
    .card-box {
      border: 1px solid #e6e4dd;
      border-radius: 8px;
      padding: 12px 14px;
      background: #fcfbf9;
      margin-bottom: 12px;
    }
    .mono-pill {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      font-weight: 400;
      background: #f3f2ee;
      padding: 2px 7px;
      border-radius: 5px;
      color: #57554e;
    }
    .status-pill {
      font-size: 10.5px;
      font-weight: 600;
      background: #181715;
      color: #ffffff;
      padding: 2px 7px;
      border-radius: 5px;
    }
    .wireframe-svg-wrap {
      border: 1px solid #e6e4dd;
      border-radius: 8px;
      padding: 12px;
      background: #ffffff;
      text-align: center;
      margin-bottom: 14px;
    }
    .wireframe-svg-wrap svg {
      max-width: 100%;
      max-height: 440px;
      height: auto;
    }
    .spec-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 11px;
      margin-bottom: 14px;
    }
    .spec-table th, .spec-table td {
      border: 1px solid #e6e4dd;
      padding: 6px 8px;
      text-align: left;
      vertical-align: top;
    }
    .spec-table th {
      background: #f6f5f1;
      font-weight: 600;
      color: #3d3c37;
    }
    .dual-viewport-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
      margin: 10px 0;
    }
    .viewport-card {
      border: 1px solid #dfddd5;
      border-radius: 8px;
      overflow: hidden;
      background: #ffffff;
    }
    .viewport-card-dark { background: #141416; border-color: #2c2c30; }
    .viewport-bar {
      display: flex;
      justify-content: space-between;
      padding: 5px 10px;
      font-size: 10px;
      background: #f4f3ef;
      color: #57554e;
      border-bottom: 1px solid #e6e4dd;
    }
    .viewport-bar-dark {
      background: #1e1e22;
      color: #b8b6ae;
      border-bottom-color: #2c2c30;
    }
    .viewport-frame-scale {
      position: relative;
      width: 100%;
      height: 220px;
      overflow: hidden;
      background: #f6f5f2;
    }
    .viewport-card-dark .viewport-frame-scale {
      background: #0d0d10;
    }
    .viewport-frame-scale iframe {
      position: absolute;
      top: 0;
      left: 50%;
      width: 1280px;
      height: 800px;
      border: 0;
      transform: translateX(-50%) scale(0.265);
      transform-origin: top center;
      pointer-events: none;
    }
    .viewport-frame-mobile iframe {
      box-shadow: 0 8px 24px rgba(24, 23, 21, 0.12);
    }
    .viewport-card-dark .viewport-frame-mobile iframe {
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.48);
    }
    .meta-strip {
      border: 1px solid #eceae4;
      background: #faf9f6;
      border-radius: 6px;
      padding: 8px 10px;
      font-size: 10.5px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      background: #f2f1ed;
      padding: 1px 5px;
      border-radius: 4px;
      font-size: 10.5px;
    }
    .badge {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 600;
    }
    .badge-open { background: #fef3c7; color: #92400e; }
    .badge-done { background: #ecfdf5; color: #065f46; }
    .muted-note { color: #7c7a72; font-style: italic; }
  </style>
</head>
<body>
  <header class="cover-banner">
    <div style="font-size:10.5px;letter-spacing:0.08em;text-transform:uppercase;color:#b8b6ae;">HiDesign · ${
      isEn ? 'Product Specification Package' : '产品设计规格说明书'
    }</div>
    <h1>${escapeHtml(project.name)}</h1>
    <div class="cover-meta">
      <span class="cover-chip">${isEn ? 'Status' : '状态'}: ${escapeHtml(statusLabel)}</span>
      <span class="cover-chip">${isEn ? 'System' : '设计规范'}: ${escapeHtml(dsLabel)}</span>
      ${project.folder ? `<span class="cover-chip">${isEn ? 'Folder' : '文件夹'}: ${escapeHtml(project.folder)}</span>` : ''}
      <span class="cover-chip">${project.productGraph.screens.length} ${isEn ? 'Screens' : '个原型页'}</span>
      <span class="cover-chip">${project.comments.length} ${isEn ? 'Comments' : '条批注'}</span>
    </div>
  </header>

  <nav class="toc-box" aria-label="${isEn ? 'Table of Contents' : '目录'}">
    <div class="toc-title">${isEn ? 'Contents' : '文档目录'}</div>
    <ul class="toc-list">
      ${tocItems.map((it) => `<li><a href="${it.href}">${escapeHtml(it.label)}</a></li>`).join('')}
    </ul>
  </nav>

  <section id="sec-brief">
    <div class="sec-kicker">${isEn ? 'STAGE 1 IDEA & BRIEF' : 'STAGE 1 产品简报与范围'}</div>
    <h2>${isEn ? '1. Product Brief & Scope' : '1. 产品简报与功能范围'}</h2>
    <p class="lead-p">${escapeHtml(
      project.productGraph.brief || (isEn ? 'No product brief recorded.' : '暂未填写产品简报。')
    )}</p>
    ${
      activeTension
        ? `<div class="card-box">
            <strong>${escapeHtml(activeTension.title)}</strong> — ${escapeHtml(activeTension.tagline)}
            <div style="margin-top:4px;font-size:11px;color:#57554e;">
              ${isEn ? 'Persona' : '目标用户'}: ${escapeHtml(activeTension.persona)} · ${
                isEn ? 'Differentiator' : '差异化'
              }: ${escapeHtml(activeTension.differentiator)}
            </div>
          </div>`
        : ''
    }
    ${
      resolvedDecisions.length > 0
        ? `<div class="card-box">
            <div style="font-weight:600;margin-bottom:6px;">${
              isEn ? 'Confirmed Scope &amp; Functional Decisions' : '已确认功能范围与关键决策'
            }</div>
            <ul style="margin:0;padding-left:18px;">
              ${resolvedDecisions
                .map((s) => {
                  const labels = (s.resolvedValue || []).map(
                    (valId) => s.options.find((o) => o.id === valId)?.label || valId
                  );
                  return `<li><strong>${escapeHtml(s.title)}:</strong> ${escapeHtml(
                    labels.join(isEn ? ', ' : '、')
                  )}</li>`;
                })
                .join('')}
            </ul>
          </div>`
        : ''
    }
    ${
      coreTokens.length > 0
        ? `<div class="card-box">
            <div style="font-weight:600;margin-bottom:6px;">${
              isEn ? 'Active Design System Tokens' : '核心视觉规范变量'
            } (${escapeHtml(dsLabel)})</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;">
              ${coreTokens
                .slice(0, 10)
                .map((tk) => `<code>${escapeHtml(tk.name)}: ${escapeHtml(tk.value)}</code>`)
                .join('')}
            </div>
          </div>`
        : ''
    }
  </section>

  <section class="spec-page-break" id="sec-wireframe">
    <div class="sec-kicker">${isEn ? 'STAGE 2 WIREFRAME & FLOW' : 'STAGE 2 线框全图与流转矩阵'}</div>
    <h2>${isEn ? '2. Wireframe Overview & Screen Matrix' : '2. 线框全图与页面跳转矩阵'}</h2>
    ${
      sketchSvg
        ? `<div class="wireframe-svg-wrap">${sketchSvg.svgMarkup}</div>`
        : `<p class="muted-note">${
            isEn ? 'No wireframe canvas shapes recorded.' : '当前项目暂无 Stage 2 线框图元。'
          }</p>`
    }
    ${
      project.productGraph.screens.length > 0
        ? `<table class="spec-table">
            <thead>
              <tr>
                <th>#</th>
                <th>${isEn ? 'Screen' : '页面名称'}</th>
                <th>${isEn ? 'File' : '文件'}</th>
                <th>${isEn ? 'Purpose' : '核心职责'}</th>
                <th>${isEn ? 'Outgoing' : '跳转目标'}</th>
              </tr>
            </thead>
            <tbody>
              ${project.productGraph.screens
                .map((s) => {
                  const out = linkScan.outgoingByFile[s.filePath] || [];
                  return `<tr>
                    <td>${escapeHtml(s.code)}</td>
                    <td><strong>${escapeHtml(s.title)}</strong></td>
                    <td><code>${escapeHtml(s.filePath)}</code></td>
                    <td>${escapeHtml(s.purpose || '-')}</td>
                    <td>${out.length > 0 ? out.map((f) => `<code>${escapeHtml(f)}</code>`).join(', ') : '-'}</td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>`
        : ''
    }
  </section>

  ${screenBlocksHtml}

  <section class="spec-page-break" id="sec-comments">
    <div class="sec-kicker">${isEn ? 'COLLABORATION & CRITIQUE' : '协作批注与设计审查'}</div>
    <h2>${isEn ? '4. Team Comments & Design Review Summary' : '4. 批注清单与设计审查结论'}</h2>
    ${commentsRowsHtml}
  </section>
  ${(() => {
    const bom = buildAssetBomHtmlSection(
      opts.closureResources || [],
      opts.effectiveResourceLock || project.resourceLock || {},
      locale
    );
    if (bom.fallbackLines.length > 0) {
      fallbackSections.push({
        id: 'asset-bom',
        title: bom.title,
        lines: bom.fallbackLines,
      });
    }
    return bom.html;
  })()}
</body>
</html>`;

  return {
    html,
    documentTitle,
    subtitle,
    sections: fallbackSections,
  };
}

// ============================================================================
// Single-Project `.hidesign.json` Offline Bundle Export & Cross-Instance Import
// ============================================================================

export function buildHiDesignProjectArchiveJson(
  rawProject: ProjectRecord,
  opts?: {
    appVersion?: string;
    exportedAt?: string;
    customDesignSystem?: HiDesignEmbeddedCustomDesignSystem;
    resourceBundle?: HiDesignEmbeddedResourceBundle;
  }
): string {
  const normalized = coerceSafeProjectShape(rawProject);
  const {
    workspaceId: _ignoreWs,
    deletedAt: _ignoreDeletedAt,
    listSummaryOnly: _ignoreSummaryOnly,
    screenCount: _ignoreScreenCount,
    messageCount: _ignoreMsgCount,
    hasSketchSummary: _ignoreHasSketch,
    sketchElementCountSummary: _ignoreSketchCount,
    versionCountSummary: _ignoreVerCount,
    openCritiqueCountSummary: _ignoreCritCount,
    shareConfig: _ignoreShareConfig,
    ...portableProject
  } = normalized;

  // Never export public share slugs or share secrets into portable offline archives
  portableProject.shareSlug = '';
  portableProject.shareEnabled = false;

  const archive: HiDesignProjectArchiveV1 = {
    format: 'hidesign-project-archive/v1',
    appVersion: opts?.appVersion || '0.3.1',
    exportedAt: opts?.exportedAt || new Date().toISOString(),
    project: portableProject,
    ...(opts?.customDesignSystem ? { customDesignSystem: opts.customDesignSystem } : {}),
    ...(opts?.resourceBundle ? { resourceBundle: opts.resourceBundle } : {}),
  };
  return JSON.stringify(archive, null, 2);
}

export interface ParsedHiDesignProjectArchive {
  project: Omit<ProjectRecord, 'workspaceId' | 'deletedAt' | 'listSummaryOnly'>;
  customDesignSystem?: HiDesignEmbeddedCustomDesignSystem;
  resourceBundle?: HiDesignEmbeddedResourceBundle;
}

function sanitizeArchivedResourceLock(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [rawUri, rawSha] of Object.entries(raw as Record<string, unknown>).slice(0, 500)) {
    if (typeof rawUri !== 'string' || typeof rawSha !== 'string') continue;
    const parsedUri = parseResourceUri(rawUri);
    const cleanSha = rawSha.trim().toLowerCase();
    if (parsedUri && /^[a-f0-9]{16,64}$/.test(cleanSha)) {
      out[parsedUri.raw] = cleanSha;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeArchivedLinkedResources(raw: unknown): DesignSystemLinkedResources | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: DesignSystemLinkedResources = {};
  const checkUri = (v: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined;
    return parseResourceUri(v)?.raw;
  };
  const fd = checkUri(rec.fontDisplayUri);
  const fb = checkUri(rec.fontBodyUri);
  const fm = checkUri(rec.fontMonoUri);
  const lg = checkUri(rec.logoUri);
  const iconPacks = Array.isArray(rec.iconPackUris)
    ? Array.from(
        new Set(
          rec.iconPackUris
            .map((u) => checkUri(u))
            .filter((u): u is string => Boolean(u))
        )
      ).slice(0, 32)
    : [];
  const bk = typeof rec.brandKitId === 'string' && rec.brandKitId.trim() ? rec.brandKitId.trim().slice(0, 120) : undefined;
  if (fd) out.fontDisplayUri = fd;
  if (fb) out.fontBodyUri = fb;
  if (fm) out.fontMonoUri = fm;
  if (lg) out.logoUri = lg;
  if (iconPacks.length > 0) out.iconPackUris = iconPacks;
  if (bk) out.brandKitId = bk;
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeCustomFontName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/["'\\;\r\n{}]/g, '').trim().slice(0, 96);
  return cleaned || undefined;
}

export function parseHiDesignProjectArchive(rawInput: unknown): ParsedHiDesignProjectArchive {
  let obj: Record<string, unknown>;
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      throw new Error('导入的 .hidesign.json 文件内容为空');
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('invalid-root');
      }
      obj = parsed as Record<string, unknown>;
    } catch {
      throw new Error('导入文件不是合法的 .hidesign.json JSON 格式');
    }
  } else if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    obj = rawInput as Record<string, unknown>;
  } else {
    throw new Error('导入文件不是合法的 .hidesign.json JSON 格式');
  }

  // Reject Design System / W3C DTCG token files mistakenly uploaded to Project Import
  if (
    typeof obj.$schema === 'string' ||
    (obj.tokens && !obj.project && !obj.productGraph)
  ) {
    throw new Error('该文件看起来是设计规范 Token 文件，请在「设计规范库 → 导入」中导入');
  }

  let rawProj: Record<string, unknown>;
  if (obj.format !== undefined) {
    if (obj.format !== 'hidesign-project-archive/v1') {
      throw new Error(`不支持的 .hidesign.json 归档版本：${String(obj.format)}`);
    }
    if (!obj.project || typeof obj.project !== 'object' || Array.isArray(obj.project)) {
      throw new Error('.hidesign.json 缺少有效的 project 数据对象');
    }
    rawProj = obj.project as Record<string, unknown>;
  } else if (obj.productGraph && typeof obj.productGraph === 'object') {
    rawProj = obj;
  } else {
    throw new Error('.hidesign.json 缺少有效的 project 与 productGraph 结构');
  }

  const rawGraph =
    rawProj.productGraph && typeof rawProj.productGraph === 'object' && !Array.isArray(rawProj.productGraph)
      ? (rawProj.productGraph as Record<string, unknown>)
      : null;
  if (!rawGraph) {
    throw new Error('.hidesign.json 缺少有效的 productGraph 数据');
  }

  const cleanName =
    (typeof rawProj.name === 'string' ? rawProj.name : '')
      .replace(/[\0-\x1f\x7f]+/g, ' ')
      .trim()
      .slice(0, 80) || 'Imported Project';

  const activeStage =
    rawProj.activeStage === 'idea' ||
    rawProj.activeStage === 'sketch' ||
    rawProj.activeStage === 'prototype'
      ? rawProj.activeStage
      : 'idea';

  // Sanitize prototype files map (strictly normalized `.html` screen keys)
  const cleanFiles: Record<string, string> = {};
  if (rawProj.files && typeof rawProj.files === 'object' && !Array.isArray(rawProj.files)) {
    const entries = Object.entries(rawProj.files as Record<string, unknown>).slice(0, 64);
    for (const [rawKey, rawVal] of entries) {
      if (typeof rawVal !== 'string') continue;
      const normKey = normalizeScreenFilePath(rawKey);
      if (!normKey) continue;
      cleanFiles[normKey] = rawVal;
    }
  }

  const rawTweaks =
    rawGraph.tweaks && typeof rawGraph.tweaks === 'object' && !Array.isArray(rawGraph.tweaks)
      ? (rawGraph.tweaks as Record<string, unknown>)
      : {};

  const rawGraphDsInput =
    typeof rawGraph.designSystemSlug === 'string' ? rawGraph.designSystemSlug.trim() : '';
  const cleanDesignSystemSlug =
    rawGraphDsInput
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64)
      .replace(/-+$/g, '') || 'claude';

  const rawScreens = Array.isArray(rawGraph.screens) ? rawGraph.screens.slice(0, 64) : [];
  const cleanScreens = rawScreens
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
    .map((s, idx) => {
      const fp =
        normalizeScreenFilePath(typeof s.filePath === 'string' ? s.filePath : '') ||
        `screen-${idx + 1}.html`;
      return {
        id: typeof s.id === 'string' && s.id.trim() ? s.id.trim().slice(0, 64) : `scr-${idx + 1}`,
        code:
          typeof s.code === 'string' && s.code.trim()
            ? s.code.trim().slice(0, 8)
            : String(idx + 1).padStart(2, '0'),
        title:
          typeof s.title === 'string' && s.title.trim()
            ? s.title.trim().slice(0, 80)
            : fp.replace(/\.html$/i, ''),
        route:
          typeof s.route === 'string' && s.route.trim()
            ? s.route.trim().slice(0, 120)
            : `/${fp.replace(/\.html$/i, '')}`,
        filePath: fp,
        purpose: typeof s.purpose === 'string' ? s.purpose.slice(0, 400) : '',
      };
    });

  const cleanSketchJson =
    typeof rawProj.sketchSceneJson === 'string' && rawProj.sketchSceneJson.trim()
      ? sanitizeExcalidrawSceneJson(rawProj.sketchSceneJson).json
      : JSON.stringify({ elements: [], appState: null, files: {} });

  const cleanVersions: ArtifactVersionRecord[] = Array.isArray(rawProj.versions)
    ? (rawProj.versions as Array<Record<string, unknown>>)
        .filter(
          (v) =>
            v &&
            typeof v === 'object' &&
            typeof v.id === 'string' &&
            (v.kind === 'excalidraw_scene' || v.kind === 'prototype_html') &&
            typeof v.content === 'string'
        )
        .slice(0, 300)
        .map((v) => {
          const stage: StageMode =
            v.stage === 'idea' || v.stage === 'sketch' || v.stage === 'prototype'
              ? v.stage
              : 'prototype';
          return {
            id: String(v.id).slice(0, 80),
            projectId: '',
            parentVersionId: typeof v.parentVersionId === 'string' ? v.parentVersionId : null,
            branchName: typeof v.branchName === 'string' && v.branchName ? v.branchName : 'main',
            stage,
            kind: v.kind as 'excalidraw_scene' | 'prototype_html',
            filePath:
              v.kind === 'excalidraw_scene'
                ? 'sketch'
                : normalizeScreenFilePath(typeof v.filePath === 'string' ? v.filePath : '') ||
                  'index.html',
            label: typeof v.label === 'string' ? v.label.slice(0, 160) : 'Imported Snapshot',
            content: String(v.content),
            createdAt:
              typeof v.createdAt === 'string' && Number.isFinite(Date.parse(v.createdAt))
                ? new Date(Date.parse(v.createdAt)).toISOString()
                : new Date().toISOString(),
            ...(typeof v.pinned === 'boolean' ? { pinned: v.pinned } : {}),
            ...(typeof v.note === 'string' ? { note: v.note.slice(0, 400) } : {}),
            ...(typeof v.groupId === 'string' ? { groupId: v.groupId.slice(0, 80) } : {}),
            ...(typeof v.groupLabel === 'string' ? { groupLabel: v.groupLabel.slice(0, 160) } : {}),
            ...(sanitizeArchivedResourceLock(v.resourceLock)
              ? { resourceLock: sanitizeArchivedResourceLock(v.resourceLock)! }
              : {}),
          };
        })
    : [];

  const cleanComments = Array.isArray(rawProj.comments)
    ? (rawProj.comments as Array<Record<string, unknown>>)
        .filter((c) => c && typeof c === 'object' && typeof c.body === 'string')
        .slice(0, 500)
        .map((c, idx) => ({
          id:
            typeof c.id === 'string' && c.id.trim()
              ? c.id.trim().slice(0, 80)
              : `cmt-imp-${idx + 1}`,
          projectId: '',
          filePath:
            normalizeScreenFilePath(typeof c.filePath === 'string' ? c.filePath : '') ||
            'index.html',
          author:
            typeof c.author === 'string' && c.author.trim()
              ? c.author.trim().slice(0, 80)
              : 'Member',
          role: typeof c.role === 'string' ? c.role.slice(0, 60) : 'Reviewer',
          elementId: typeof c.elementId === 'string' ? c.elementId.slice(0, 120) : '',
          elementLabel: typeof c.elementLabel === 'string' ? c.elementLabel.slice(0, 160) : '',
          ...(typeof c.selector === 'string' ? { selector: c.selector.slice(0, 200) } : {}),
          ...(typeof c.xPct === 'number' && Number.isFinite(c.xPct) ? { xPct: c.xPct } : {}),
          ...(typeof c.yPct === 'number' && Number.isFinite(c.yPct) ? { yPct: c.yPct } : {}),
          body: String(c.body).slice(0, 2000),
          visibility: c.visibility === 'public' ? ('public' as const) : ('internal' as const),
          status:
            c.status === 'resolved_by_agent'
              ? ('resolved_by_agent' as const)
              : ('open' as const),
          createdAt:
            typeof c.createdAt === 'string' && Number.isFinite(Date.parse(c.createdAt))
              ? new Date(Date.parse(c.createdAt)).toISOString()
              : new Date().toISOString(),
        }))
    : [];

  const cleanCritiques: CritiqueItemRecord[] = Array.isArray(rawProj.critiques)
    ? (rawProj.critiques as Array<Record<string, unknown>>)
        .filter((cr) => cr && typeof cr === 'object' && typeof cr.title === 'string')
        .slice(0, 200)
        .map((cr, idx) => {
          const stage: StageMode =
            cr.stage === 'idea' || cr.stage === 'sketch' || cr.stage === 'prototype'
              ? cr.stage
              : 'prototype';
          const severity: CritiqueItemRecord['severity'] =
            cr.severity === 'warning' || cr.severity === 'opportunity' ? cr.severity : 'insight';
          return {
            id:
              typeof cr.id === 'string' && cr.id.trim()
                ? cr.id.trim().slice(0, 80)
                : `crit-imp-${idx + 1}`,
            stage,
            ...(typeof cr.filePath === 'string' && normalizeScreenFilePath(cr.filePath)
              ? { filePath: normalizeScreenFilePath(cr.filePath)! }
              : {}),
            personaName:
              typeof cr.personaName === 'string' ? cr.personaName.slice(0, 80) : 'Design Reviewer',
            personaRole:
              typeof cr.personaRole === 'string' ? cr.personaRole.slice(0, 80) : 'Reviewer',
            severity,
            title: String(cr.title).slice(0, 160),
            comment: typeof cr.comment === 'string' ? cr.comment.slice(0, 2000) : '',
            fixPrompt: typeof cr.fixPrompt === 'string' ? cr.fixPrompt.slice(0, 2000) : '',
            resolved: Boolean(cr.resolved),
          };
        })
    : [];

  const cleanMessages: ChatTurnRecord[] = Array.isArray(rawProj.messages)
    ? (rawProj.messages as Array<Record<string, unknown>>)
        .filter(
          (m) =>
            m &&
            typeof m === 'object' &&
            (m.role === 'user' || m.role === 'assistant') &&
            typeof m.content === 'string'
        )
        .slice(0, 400)
        .map((m, idx) => {
          const stage: StageMode =
            m.stage === 'idea' || m.stage === 'sketch' || m.stage === 'prototype'
              ? m.stage
              : 'idea';
          const rawContextRefs = Array.isArray(m.contextRefs)
            ? (m.contextRefs as Array<Record<string, unknown>>)
                .filter(
                  (cr) =>
                    cr &&
                    typeof cr === 'object' &&
                    typeof cr.kind === 'string' &&
                    typeof cr.label === 'string' &&
                    typeof cr.value === 'string'
                )
                .slice(0, 24)
                .map((cr, crIdx): ContextChipRef => {
                  const kind: ContextChipRef['kind'] =
                    cr.kind === 'design-system' ||
                    cr.kind === 'sketch' ||
                    cr.kind === 'resource' ||
                    cr.kind === 'brand-kit'
                      ? cr.kind
                      : 'file';
                  return {
                    id:
                      typeof cr.id === 'string' && cr.id.trim()
                        ? cr.id.trim().slice(0, 80)
                        : `ctx-imp-${idx + 1}-${crIdx + 1}`,
                    kind,
                    label: String(cr.label).slice(0, 120),
                    value: String(cr.value).slice(0, 180),
                    ...(typeof cr.resourceKind === 'string' && cr.resourceKind.trim()
                      ? { resourceKind: cr.resourceKind.trim().slice(0, 40) }
                      : {}),
                  };
                })
            : undefined;
          return {
            id:
              typeof m.id === 'string' && m.id.trim()
                ? m.id.trim().slice(0, 80)
                : `msg-imp-${idx + 1}`,
            role: m.role as 'user' | 'assistant',
            stage,
            content: String(m.content),
            ...(typeof m.displayContent === 'string' ? { displayContent: m.displayContent } : {}),
            ...(rawContextRefs && rawContextRefs.length > 0 ? { contextRefs: rawContextRefs } : {}),
            createdAt:
              typeof m.createdAt === 'string' && Number.isFinite(Date.parse(m.createdAt))
                ? new Date(Date.parse(m.createdAt)).toISOString()
                : new Date().toISOString(),
          };
        })
    : [];

  const rawProtoCfg =
    rawGraph.prototypeConfig &&
    typeof rawGraph.prototypeConfig === 'object' &&
    !Array.isArray(rawGraph.prototypeConfig)
      ? (rawGraph.prototypeConfig as Record<string, unknown>)
      : undefined;

  const rawTensionCardsSource = Array.isArray(rawGraph.tensionCards)
    ? rawGraph.tensionCards
    : Array.isArray((rawGraph as Record<string, unknown>).designTensions)
      ? ((rawGraph as Record<string, unknown>).designTensions as unknown[])
      : [];
  const cleanTensionCards: ProjectRecord['productGraph']['tensionCards'] = rawTensionCardsSource
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
    .slice(0, 12)
    .map((item, idx) => ({
      id:
        typeof item.id === 'string' && item.id.trim()
          ? item.id.trim().slice(0, 80)
          : `dir-imp-${idx + 1}`,
      title:
        typeof item.title === 'string' && item.title.trim()
          ? item.title.trim().slice(0, 120)
          : `Direction ${idx + 1}`,
      tagline: typeof item.tagline === 'string' ? item.tagline.slice(0, 400) : '',
      persona: typeof item.persona === 'string' ? item.persona.slice(0, 240) : '',
      differentiator:
        typeof item.differentiator === 'string' ? item.differentiator.slice(0, 400) : '',
      accentHint:
        typeof item.accentHint === 'string' && item.accentHint.trim()
          ? item.accentHint.trim().slice(0, 32)
          : '#181715',
      recommendedDesignSystem:
        typeof item.recommendedDesignSystem === 'string' && item.recommendedDesignSystem.trim()
          ? item.recommendedDesignSystem
              .trim()
              .toLowerCase()
              .replace(/[^a-z0-9-]+/g, '-')
              .replace(/-+/g, '-')
              .replace(/^-+|-+$/g, '')
              .slice(0, 64) || 'claude'
          : 'claude',
    }));

  const cleanGenuiSurfaces: ProjectRecord['productGraph']['genuiSurfaces'] = Array.isArray(
    rawGraph.genuiSurfaces
  )
    ? rawGraph.genuiSurfaces
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item && typeof item === 'object' && !Array.isArray(item))
        )
        .slice(0, 24)
        .map((item, idx) => {
          const kind: 'choice' | 'multi-choice' | 'confirmation' =
            item.kind === 'multi-choice' || item.kind === 'confirmation' ? item.kind : 'choice';
          const stage: StageMode | undefined =
            item.stage === 'idea' || item.stage === 'sketch' || item.stage === 'prototype'
              ? item.stage
              : undefined;
          const options = Array.isArray(item.options)
            ? item.options
                .filter(
                  (o): o is Record<string, unknown> =>
                    Boolean(o && typeof o === 'object' && !Array.isArray(o))
                )
                .slice(0, 24)
                .map((o, oIdx) => ({
                  id:
                    typeof o.id === 'string' && o.id.trim()
                      ? o.id.trim().slice(0, 80)
                      : `opt-${oIdx + 1}`,
                  label:
                    typeof o.label === 'string' && o.label.trim()
                      ? o.label.trim().slice(0, 160)
                      : `Option ${oIdx + 1}`,
                  ...(typeof o.description === 'string'
                    ? { description: o.description.slice(0, 300) }
                    : {}),
                  ...(typeof o.tag === 'string' ? { tag: o.tag.slice(0, 48) } : {}),
                }))
            : [];
          return {
            id:
              typeof item.id === 'string' && item.id.trim()
                ? item.id.trim().slice(0, 80)
                : `surf-imp-${idx + 1}`,
            ...(stage ? { stage } : {}),
            kind,
            title:
              typeof item.title === 'string' && item.title.trim()
                ? item.title.trim().slice(0, 160)
                : `Decision ${idx + 1}`,
            ...(typeof item.description === 'string'
              ? { description: item.description.slice(0, 400) }
              : {}),
            options,
            ...(Array.isArray(item.defaultSelected)
              ? {
                  defaultSelected: item.defaultSelected
                    .filter((v): v is string => typeof v === 'string')
                    .slice(0, 24),
                }
              : {}),
            ...(Array.isArray(item.resolvedValue)
              ? {
                  resolvedValue: item.resolvedValue
                    .filter((v): v is string => typeof v === 'string')
                    .slice(0, 24),
                }
              : {}),
          };
        })
    : [];

  const survivingVersionIds = new Set(cleanVersions.map((v) => v.id));
  const cleanActiveVersionByKey = ((): Record<string, string> | undefined => {
    if (
      !rawProj.activeVersionByKey ||
      typeof rawProj.activeVersionByKey !== 'object' ||
      Array.isArray(rawProj.activeVersionByKey)
    ) {
      return undefined;
    }
    const out: Record<string, string> = {};
    for (const [k, vid] of Object.entries(rawProj.activeVersionByKey as Record<string, unknown>).slice(0, 64)) {
      if (typeof k !== 'string' || typeof vid !== 'string') continue;
      const cleanK = k === 'sketch' ? 'sketch' : normalizeScreenFilePath(k);
      if (cleanK && survivingVersionIds.has(vid.trim())) {
        out[cleanK] = vid.trim();
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  })();

  const cleanProjectResourceLock = sanitizeArchivedResourceLock(rawProj.resourceLock);

  const cleanStageSync =
    rawProj.stageSync &&
    typeof rawProj.stageSync === 'object' &&
    !Array.isArray(rawProj.stageSync)
      ? (rawProj.stageSync as StageSyncState)
      : undefined;

  const cleanBrandKitId =
    typeof rawGraph.brandKitId === 'string' && rawGraph.brandKitId.trim()
      ? rawGraph.brandKitId.trim().slice(0, 120)
      : undefined;

  const cleanBoundResourceUris = Array.isArray(rawGraph.boundResourceUris)
    ? Array.from(
        new Set(
          rawGraph.boundResourceUris
            .map((u) => (typeof u === 'string' ? parseResourceUri(u)?.raw : undefined))
            .filter((u): u is string => Boolean(u))
        )
      ).slice(0, 200)
    : [];

  const rawWfCfg =
    rawGraph.wireframeConfig &&
    typeof rawGraph.wireframeConfig === 'object' &&
    !Array.isArray(rawGraph.wireframeConfig)
      ? (rawGraph.wireframeConfig as Record<string, unknown>)
      : undefined;
  const cleanWireframeConfig = rawWfCfg
    ? {
        ...(rawWfCfg.device ? { device: normalizeWireframeDevice(rawWfCfg.device) } : {}),
        ...(rawWfCfg.layout ? { layout: normalizeWireframeLayout(rawWfCfg.layout) } : {}),
      }
    : undefined;

  const cleanCustomFontDisplay = sanitizeCustomFontName(rawTweaks.customFontDisplay);
  const cleanCustomFontDisplayUri =
    typeof rawTweaks.customFontDisplayUri === 'string'
      ? parseResourceUri(rawTweaks.customFontDisplayUri)?.raw
      : undefined;
  const cleanCustomFontBody = sanitizeCustomFontName(rawTweaks.customFontBody);
  const cleanCustomFontBodyUri =
    typeof rawTweaks.customFontBodyUri === 'string'
      ? parseResourceUri(rawTweaks.customFontBodyUri)?.raw
      : undefined;

  const project: Omit<ProjectRecord, 'workspaceId' | 'deletedAt' | 'listSummaryOnly'> = {
    id: 'proj-imported',
    name: cleanName,
    slug: 'imported',
    activeStage,
    activeScreenFilePath:
      normalizeScreenFilePath(
        typeof rawProj.activeScreenFilePath === 'string' ? rawProj.activeScreenFilePath : ''
      ) || 'index.html',
    sketchSceneJson: cleanSketchJson,
    files: cleanFiles,
    versions: cleanVersions,
    ...(cleanActiveVersionByKey ? { activeVersionByKey: cleanActiveVersionByKey } : {}),
    ...(cleanProjectResourceLock ? { resourceLock: cleanProjectResourceLock } : {}),
    comments: cleanComments,
    critiques: cleanCritiques,
    messages: cleanMessages,
    ...(cleanStageSync ? { stageSync: cleanStageSync } : {}),
    shareSlug: '',
    shareEnabled: false,
    ...(rawProj.lifecycleStatus !== undefined
      ? { lifecycleStatus: normalizeProjectLifecycleStatus(rawProj.lifecycleStatus) }
      : {}),
    ...(normalizeProjectFolder(rawProj.folder)
      ? { folder: normalizeProjectFolder(rawProj.folder) }
      : {}),
    ...(normalizeProjectTags(rawProj.tags)?.length
      ? { tags: normalizeProjectTags(rawProj.tags) }
      : {}),
    productGraph: {
      brief: typeof rawGraph.brief === 'string' ? rawGraph.brief.slice(0, 20000) : '',
      activeTensionId:
        typeof rawGraph.activeTensionId === 'string' ? rawGraph.activeTensionId.slice(0, 80) : '',
      tensionCards: cleanTensionCards,
      genuiSurfaces: cleanGenuiSurfaces,
      designSystemSlug: cleanDesignSystemSlug,
      ...(typeof rawGraph.designSystemLocked === 'boolean'
        ? { designSystemLocked: rawGraph.designSystemLocked }
        : {}),
      ...(cleanBrandKitId ? { brandKitId: cleanBrandKitId } : {}),
      ...(cleanBoundResourceUris.length > 0 ? { boundResourceUris: cleanBoundResourceUris } : {}),
      wireframeTemplateSlug:
        typeof rawGraph.wireframeTemplateSlug === 'string' && rawGraph.wireframeTemplateSlug.trim()
          ? rawGraph.wireframeTemplateSlug.trim()
          : 'wireframe-sketch',
      ...(cleanWireframeConfig && Object.keys(cleanWireframeConfig).length > 0
        ? { wireframeConfig: cleanWireframeConfig }
        : {}),
      prototypeTemplateSlug:
        typeof rawGraph.prototypeTemplateSlug === 'string' && rawGraph.prototypeTemplateSlug.trim()
          ? rawGraph.prototypeTemplateSlug.trim()
          : 'web-prototype',
      ...(rawProtoCfg
        ? {
            prototypeConfig: {
              architecture: normalizePrototypeArchitecture(rawProtoCfg.architecture),
              ...(typeof rawProtoCfg.entryFilePath === 'string' &&
              normalizeScreenFilePath(rawProtoCfg.entryFilePath)
                ? { entryFilePath: normalizeScreenFilePath(rawProtoCfg.entryFilePath)! }
                : {}),
              // Never auto-enable external network CSP bypass on untrusted imported archives
              allowExternalAssets: false,
            },
          }
        : {}),
      tweaks: {
        densityScale:
          typeof rawTweaks.densityScale === 'number' && Number.isFinite(rawTweaks.densityScale)
            ? Math.max(0.75, Math.min(1.35, rawTweaks.densityScale))
            : 1,
        fontMood:
          rawTweaks.fontMood === 'sans' ||
          rawTweaks.fontMood === 'editorial' ||
          rawTweaks.fontMood === 'mono' ||
          rawTweaks.fontMood === 'rounded' ||
          rawTweaks.fontMood === 'artistic'
            ? rawTweaks.fontMood
            : 'design-system',
        ...(cleanCustomFontDisplay ? { customFontDisplay: cleanCustomFontDisplay } : {}),
        ...(cleanCustomFontDisplayUri ? { customFontDisplayUri: cleanCustomFontDisplayUri } : {}),
        ...(cleanCustomFontBody ? { customFontBody: cleanCustomFontBody } : {}),
        ...(cleanCustomFontBodyUri ? { customFontBodyUri: cleanCustomFontBodyUri } : {}),
        darkMode: Boolean(rawTweaks.darkMode),
        ...(typeof rawTweaks.accentColor === 'string' && /^#[0-9a-f]{3,8}$/i.test(rawTweaks.accentColor.trim())
          ? { accentColor: rawTweaks.accentColor.trim() }
          : {}),
        ...(typeof rawTweaks.radiusPx === 'number' && Number.isFinite(rawTweaks.radiusPx)
          ? { radiusPx: Math.max(0, Math.min(32, Math.round(rawTweaks.radiusPx))) }
          : {}),
        ...(rawTweaks.themePolarity === 'light' ||
        rawTweaks.themePolarity === 'dark' ||
        rawTweaks.themePolarity === 'auto'
          ? { themePolarity: rawTweaks.themePolarity }
          : {}),
      },
      screens: cleanScreens,
    },
    updatedAt: new Date().toISOString(),
  };

  let customDesignSystem: HiDesignEmbeddedCustomDesignSystem | undefined = undefined;
  if (
    obj.customDesignSystem &&
    typeof obj.customDesignSystem === 'object' &&
    !Array.isArray(obj.customDesignSystem)
  ) {
    const rawDs = obj.customDesignSystem as Record<string, unknown>;
    const rawDsSlugInput = typeof rawDs.slug === 'string' ? rawDs.slug.trim() : '';
    const rawDsSlug = rawDsSlugInput
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64)
      .replace(/-+$/g, '');
    const reservedBuiltins = new Set(
      'airbnb,airtable,ant,apple,arc,atelier-zero,bento,brutalism,cal,claude,claymorphism,clean,clickhouse,cloudflare-kumo,cohere,coinbase,cursor,discord,duolingo,editorial,elevenlabs,figma,framer,github,glassmorphism,linear,minimal,notion,openai,raycast,shopify,slack,spotify,stripe,supabase,vercel'.split(
        ','
      )
    );
    const rawManifest =
      rawDs.manifest && typeof rawDs.manifest === 'object' && !Array.isArray(rawDs.manifest)
        ? (rawDs.manifest as Partial<DesignSystemCatalogItem>)
        : null;
    if (rawManifest && typeof rawDs.tokensCss === 'string') {
      // Prevent untrusted `.hidesign.json` archives from shadowing built-in design systems,
      // and preserve embedded custom DS even when source slug was empty or non-ASCII (e.g. CJK).
      const dsSlug = !rawDsSlug
        ? 'custom-imported'
        : reservedBuiltins.has(rawDsSlug)
          ? `custom-${rawDsSlug}`.slice(0, 64).replace(/-+$/g, '')
          : rawDsSlug;
      const projectReferencedEmbeddedDs =
        (Boolean(rawDsSlug) && project.productGraph.designSystemSlug === rawDsSlug) ||
        (Boolean(rawDsSlugInput) &&
          rawGraphDsInput.toLowerCase() === rawDsSlugInput.toLowerCase());
      if (projectReferencedEmbeddedDs && project.productGraph.designSystemSlug !== dsSlug) {
        project.productGraph.designSystemSlug = dsSlug;
      }
      customDesignSystem = {
        slug: dsSlug,
        manifest: {
          id: dsSlug,
          slug: dsSlug,
          name:
            typeof rawManifest.name === 'string' && rawManifest.name.trim()
              ? rawManifest.name.trim().slice(0, 80)
              : dsSlug,
          category:
            typeof rawManifest.category === 'string' && rawManifest.category.trim()
              ? rawManifest.category.trim().slice(0, 48)
              : '品牌规范',
          description:
            typeof rawManifest.description === 'string'
              ? rawManifest.description.slice(0, 300)
              : '',
          swatch: {
            accent:
              typeof rawManifest.swatch?.accent === 'string' ? rawManifest.swatch.accent : '#181715',
            bg: typeof rawManifest.swatch?.bg === 'string' ? rawManifest.swatch.bg : '#faf9f6',
            ink: typeof rawManifest.swatch?.ink === 'string' ? rawManifest.swatch.ink : '#181715',
          },
          files: ['DESIGN.md', 'tokens.css'],
          isCustom: true,
          ...(sanitizeArchivedLinkedResources(rawManifest.linkedResources)
            ? { linkedResources: sanitizeArchivedLinkedResources(rawManifest.linkedResources)! }
            : {}),
        },
        designMd: typeof rawDs.designMd === 'string' ? rawDs.designMd.slice(0, 100_000) : '',
        tokensCss: String(rawDs.tokensCss).slice(0, 100_000),
        componentsHtml:
          typeof rawDs.componentsHtml === 'string' ? rawDs.componentsHtml.slice(0, 150_000) : '',
      };
    }
  }

  let resourceBundle: HiDesignEmbeddedResourceBundle | undefined = undefined;
  if (
    obj.resourceBundle &&
    typeof obj.resourceBundle === 'object' &&
    !Array.isArray(obj.resourceBundle)
  ) {
    const rawBundle = obj.resourceBundle as Record<string, unknown>;
    const cleanBlobs: HiDesignEmbeddedCasBlob[] = Array.isArray(rawBundle.blobs)
      ? (rawBundle.blobs as Array<Record<string, unknown>>)
          .filter(
            (b) =>
              b &&
              typeof b === 'object' &&
              typeof b.sha256 === 'string' &&
              /^[a-f0-9]{64}$/i.test(b.sha256.trim()) &&
              typeof b.base64 === 'string' &&
              b.base64.trim().length > 0
          )
          .slice(0, 500)
          .map((b) => ({
            sha256: String(b.sha256).trim().toLowerCase(),
            mimeType:
              typeof b.mimeType === 'string' && b.mimeType.trim()
                ? b.mimeType.trim().slice(0, 120)
                : 'application/octet-stream',
            byteSize:
              typeof b.byteSize === 'number' && Number.isFinite(b.byteSize) && b.byteSize >= 0
                ? Math.floor(b.byteSize)
                : 0,
            base64: String(b.base64).trim(),
          }))
      : [];

    const cleanResources: HiDesignEmbeddedResource[] = Array.isArray(rawBundle.resources)
      ? (rawBundle.resources as Array<Record<string, unknown>>)
          .filter(
            (r) =>
              r &&
              typeof r === 'object' &&
              isWorkspaceResourceKind(r.kind) &&
              typeof r.sha256 === 'string' &&
              /^[a-f0-9]{64}$/i.test(r.sha256.trim())
          )
          .slice(0, 500)
          .map((r, idx) => {
            const kind = r.kind as HiDesignEmbeddedResource['kind'];
            const slug =
              (typeof r.slug === 'string' ? r.slug : '')
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9-]+/g, '-')
                .replace(/-+/g, '-')
                .replace(/^-+|-+$/g, '')
                .slice(0, 48) || `${kind}-${idx + 1}`;
            const parsedUri = typeof r.uri === 'string' ? parseResourceUri(r.uri) : null;
            const uri = parsedUri ? parsedUri.raw : `res://${kind}/${slug}`;
            const cleanHist: WorkspaceResourceHistoryEntry[] = Array.isArray(r.history)
              ? (r.history as Array<Record<string, unknown>>)
                  .filter(
                    (h) =>
                      h &&
                      typeof h === 'object' &&
                      typeof h.sha256 === 'string' &&
                      /^[a-f0-9]{64}$/i.test(h.sha256.trim())
                  )
                  .slice(0, 64)
                  .map((h, hIdx) => ({
                    version:
                      typeof h.version === 'number' && Number.isFinite(h.version) && h.version >= 1
                        ? Math.floor(h.version)
                        : hIdx + 1,
                    sha256: String(h.sha256).trim().toLowerCase(),
                    mimeType:
                      typeof h.mimeType === 'string' && h.mimeType.trim()
                        ? h.mimeType.trim().slice(0, 120)
                        : 'application/octet-stream',
                    byteSize:
                      typeof h.byteSize === 'number' && Number.isFinite(h.byteSize) && h.byteSize >= 0
                        ? Math.floor(h.byteSize)
                        : 0,
                    ...(typeof h.darkVariantSha256 === 'string' &&
                    /^[a-f0-9]{64}$/i.test(h.darkVariantSha256.trim())
                      ? {
                          darkVariantSha256: h.darkVariantSha256.trim().toLowerCase(),
                          ...(typeof h.darkVariantMimeType === 'string' && h.darkVariantMimeType.trim()
                            ? { darkVariantMimeType: h.darkVariantMimeType.trim().slice(0, 120) }
                            : {}),
                          ...(typeof h.darkVariantByteSize === 'number' &&
                          Number.isFinite(h.darkVariantByteSize)
                            ? { darkVariantByteSize: Math.floor(h.darkVariantByteSize) }
                            : {}),
                        }
                      : {}),
                    updatedAt:
                      typeof h.updatedAt === 'string' && Number.isFinite(Date.parse(h.updatedAt))
                        ? new Date(Date.parse(h.updatedAt)).toISOString()
                        : new Date().toISOString(),
                  }))
              : [];
            const metaJson: WorkspaceResourceMeta =
              r.metaJson && typeof r.metaJson === 'object' && !Array.isArray(r.metaJson)
                ? (r.metaJson as WorkspaceResourceMeta)
                : ({ kind } as WorkspaceResourceMeta);
            return {
              id:
                typeof r.id === 'string' && r.id.trim()
                  ? r.id.trim().slice(0, 120)
                  : `res-arch-${idx + 1}`,
              ...(r.projectScoped === true ? { projectScoped: true } : {}),
              kind,
              name:
                typeof r.name === 'string' && r.name.trim()
                  ? r.name.trim().slice(0, 96)
                  : slug,
              slug,
              uri,
              mimeType:
                typeof r.mimeType === 'string' && r.mimeType.trim()
                  ? r.mimeType.trim().slice(0, 120)
                  : 'application/octet-stream',
              byteSize:
                typeof r.byteSize === 'number' && Number.isFinite(r.byteSize) && r.byteSize >= 0
                  ? Math.floor(r.byteSize)
                  : 0,
              sha256: String(r.sha256).trim().toLowerCase(),
              ...(typeof r.darkVariantSha256 === 'string' &&
              /^[a-f0-9]{64}$/i.test(r.darkVariantSha256.trim())
                ? {
                    darkVariantSha256: r.darkVariantSha256.trim().toLowerCase(),
                    ...(typeof r.darkVariantMimeType === 'string' && r.darkVariantMimeType.trim()
                      ? { darkVariantMimeType: r.darkVariantMimeType.trim().slice(0, 120) }
                      : {}),
                    ...(typeof r.darkVariantByteSize === 'number' &&
                    Number.isFinite(r.darkVariantByteSize)
                      ? { darkVariantByteSize: Math.floor(r.darkVariantByteSize) }
                      : {}),
                  }
                : {}),
              ...(typeof r.posterDataUrl === 'string' && r.posterDataUrl.startsWith('data:image/')
                ? { posterDataUrl: r.posterDataUrl.slice(0, 128 * 1024) }
                : {}),
              licenseType: normalizeResourceLicenseType(r.licenseType),
              ...(typeof r.licenseNote === 'string' && r.licenseNote.trim()
                ? { licenseNote: r.licenseNote.trim().slice(0, 240) }
                : {}),
              ...(typeof r.version === 'number' && Number.isFinite(r.version) && r.version >= 1
                ? { version: Math.floor(r.version) }
                : {}),
              ...(cleanHist.length > 0 ? { history: cleanHist } : {}),
              metaJson,
            };
          })
      : [];

    let cleanBrandKit: HiDesignEmbeddedBrandKit | undefined = undefined;
    if (
      rawBundle.brandKit &&
      typeof rawBundle.brandKit === 'object' &&
      !Array.isArray(rawBundle.brandKit)
    ) {
      const bk = rawBundle.brandKit as Record<string, unknown>;
      const bkUris = Array.isArray(bk.resourceUris)
        ? Array.from(
            new Set(
              bk.resourceUris
                .map((u) => (typeof u === 'string' ? parseResourceUri(u)?.raw : undefined))
                .filter((u): u is string => Boolean(u))
            )
          ).slice(0, 200)
        : [];
      const bkTags = Array.isArray(bk.tags)
        ? bk.tags
            .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            .map((t) => t.trim().slice(0, 40))
            .slice(0, 12)
        : undefined;
      cleanBrandKit = {
        id:
          typeof bk.id === 'string' && bk.id.trim()
            ? bk.id.trim().slice(0, 120)
            : 'kit-archived',
        name:
          typeof bk.name === 'string' && bk.name.trim()
            ? bk.name.trim().slice(0, 80)
            : 'Imported Brand Kit',
        slug:
          (typeof bk.slug === 'string' ? bk.slug : '')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/-+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 48) || 'imported-brand-kit',
        description:
          typeof bk.description === 'string' ? bk.description.trim().slice(0, 280) : '',
        ...(typeof bk.designSystemSlug === 'string' && bk.designSystemSlug.trim()
          ? { designSystemSlug: bk.designSystemSlug.trim().slice(0, 64) }
          : {}),
        resourceUris: bkUris,
        ...(bkTags && bkTags.length > 0 ? { tags: bkTags } : {}),
      };
    }

    if (cleanResources.length > 0 || cleanBrandKit) {
      resourceBundle = {
        resources: cleanResources,
        blobs: cleanBlobs,
        ...(cleanBrandKit ? { brandKit: cleanBrandKit } : {}),
      };
    }
  }

  return {
    project,
    ...(customDesignSystem ? { customDesignSystem } : {}),
    ...(resourceBundle ? { resourceBundle } : {}),
  };
}

/**
 * Applies cross-workspace resource URI, icon-pack prefix, SHA-256, and Brand Kit ID rewrites
 * consistently across an imported `project` and embedded `customDesignSystem`.
 */
export function applyArchiveResourceRewrites(
  parsed: ParsedHiDesignProjectArchive,
  rewrites: {
    uriRewriteMap: Record<string, string>;
    iconPackSlugRewriteMap: Record<string, string>;
    shaRewriteMap: Record<string, string>;
    restoredBrandKitId?: string;
    downgradedBrandKitUris?: string[];
    clearUnresolvedBrandKitId?: boolean;
  }
): ParsedHiDesignProjectArchive {
  const sortedUriEntries = Object.entries(rewrites.uriRewriteMap)
    .filter(([oldU, newU]) => Boolean(oldU && newU && oldU !== newU))
    .sort((a, b) => b[0].length - a[0].length);
  const iconPackEntries = Object.entries(rewrites.iconPackSlugRewriteMap).filter(
    ([oldP, newP]) => Boolean(oldP && newP && oldP !== newP)
  );
  const shaEntries = Object.entries(rewrites.shaRewriteMap).filter(
    ([oldS, newS]) => Boolean(oldS && newS && oldS !== newS)
  );

  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const rewriteText = (text: string): string => {
    if (!text) return text;
    let out = text;
    for (const [oldU, newU] of sortedUriEntries) {
      if (out.includes(oldU)) {
        out = out.split(oldU).join(newU);
      }
    }
    for (const [oldPack, newPack] of iconPackEntries) {
      const re = new RegExp(`res://icon/${escapeRe(oldPack)}/`, 'gi');
      out = out.replace(re, `res://icon/${newPack}/`);
    }
    for (const [oldSha, newSha] of shaEntries) {
      if (out.includes(oldSha)) {
        out = out.split(oldSha).join(newSha);
      }
    }
    return out;
  };

  const rewriteUri = (uri: string | undefined): string | undefined => {
    if (!uri) return undefined;
    const trimmed = uri.trim();
    if (!trimmed) return undefined;
    if (rewrites.uriRewriteMap[trimmed]) return rewrites.uriRewriteMap[trimmed];
    const lower = trimmed.toLowerCase();
    const ciHit = sortedUriEntries.find(([k]) => k.toLowerCase() === lower);
    if (ciHit) return ciHit[1];
    for (const [oldPack, newPack] of iconPackEntries) {
      const prefix = `res://icon/${oldPack}/`;
      if (lower.startsWith(prefix.toLowerCase())) {
        return `res://icon/${newPack}/${trimmed.slice(prefix.length)}`;
      }
    }
    return trimmed;
  };

  const rewriteLock = (
    lock: Record<string, string> | undefined
  ): Record<string, string> | undefined => {
    if (!lock) return undefined;
    const next: Record<string, string> = {};
    for (const [u, sha] of Object.entries(lock)) {
      const mappedU = rewriteUri(u) || u;
      const mappedSha = rewrites.shaRewriteMap[sha.toLowerCase()] || sha;
      next[mappedU] = mappedSha;
    }
    return Object.keys(next).length > 0 ? next : undefined;
  };

  const nextFiles: Record<string, string> = {};
  for (const [fp, html] of Object.entries(parsed.project.files || {})) {
    nextFiles[fp] = rewriteText(html);
  }

  const nextVersions = (parsed.project.versions || []).map((v) => {
    const nextVerLock = rewriteLock(v.resourceLock);
    return {
      ...v,
      content: rewriteText(v.content),
      ...(nextVerLock ? { resourceLock: nextVerLock } : {}),
    };
  });

  const nextMessages = (parsed.project.messages || []).map((m) => {
    if (!m.contextRefs || m.contextRefs.length === 0) return m;
    return {
      ...m,
      contextRefs: m.contextRefs.map((cr) => {
        if (cr.kind === 'resource') {
          return { ...cr, value: rewriteUri(cr.value) || cr.value };
        }
        if (cr.kind === 'brand-kit' && rewrites.restoredBrandKitId) {
          return { ...cr, value: rewrites.restoredBrandKitId };
        }
        return cr;
      }),
    };
  });

  const mappedBoundUris = Array.from(
    new Set([
      ...(parsed.project.productGraph.boundResourceUris || [])
        .map((u) => rewriteUri(u))
        .filter((u): u is string => Boolean(u)),
      ...(rewrites.downgradedBrandKitUris || []),
    ])
  );

  const nextTweaks = { ...parsed.project.productGraph.tweaks };
  if (nextTweaks.customFontDisplayUri) {
    nextTweaks.customFontDisplayUri = rewriteUri(nextTweaks.customFontDisplayUri);
  }
  if (nextTweaks.customFontBodyUri) {
    nextTweaks.customFontBodyUri = rewriteUri(nextTweaks.customFontBodyUri);
  }

  const nextGraph = {
    ...parsed.project.productGraph,
    tweaks: nextTweaks,
  };
  if (rewrites.restoredBrandKitId) {
    nextGraph.brandKitId = rewrites.restoredBrandKitId;
  } else if (rewrites.downgradedBrandKitUris || rewrites.clearUnresolvedBrandKitId) {
    delete nextGraph.brandKitId;
  }
  if (mappedBoundUris.length > 0) {
    nextGraph.boundResourceUris = mappedBoundUris;
  } else {
    delete nextGraph.boundResourceUris;
  }

  const nextProjectLock = rewriteLock(parsed.project.resourceLock);
  const nextProject = {
    ...parsed.project,
    sketchSceneJson: rewriteText(parsed.project.sketchSceneJson),
    files: nextFiles,
    versions: nextVersions,
    messages: nextMessages,
    productGraph: nextGraph,
  };
  if (nextProjectLock) {
    nextProject.resourceLock = nextProjectLock;
  } else {
    delete nextProject.resourceLock;
  }

  let nextCustomDs = parsed.customDesignSystem;
  if (nextCustomDs) {
    const prevLinks = nextCustomDs.manifest.linkedResources;
    let nextLinks: DesignSystemLinkedResources | undefined;
    if (prevLinks) {
      const mappedIconPacks = Array.isArray(prevLinks.iconPackUris)
        ? Array.from(
            new Set(
              prevLinks.iconPackUris
                .map((u) => rewriteUri(u))
                .filter((u): u is string => Boolean(u))
            )
          )
        : [];
      const candidate: DesignSystemLinkedResources = {
        ...(prevLinks.fontDisplayUri ? { fontDisplayUri: rewriteUri(prevLinks.fontDisplayUri) } : {}),
        ...(prevLinks.fontBodyUri ? { fontBodyUri: rewriteUri(prevLinks.fontBodyUri) } : {}),
        ...(prevLinks.fontMonoUri ? { fontMonoUri: rewriteUri(prevLinks.fontMonoUri) } : {}),
        ...(prevLinks.logoUri ? { logoUri: rewriteUri(prevLinks.logoUri) } : {}),
        ...(mappedIconPacks.length > 0 ? { iconPackUris: mappedIconPacks } : {}),
        ...(rewrites.restoredBrandKitId
          ? { brandKitId: rewrites.restoredBrandKitId }
          : !rewrites.downgradedBrandKitUris &&
              !rewrites.clearUnresolvedBrandKitId &&
              prevLinks.brandKitId
            ? { brandKitId: prevLinks.brandKitId }
            : {}),
      };
      nextLinks = Object.keys(candidate).length > 0 ? candidate : undefined;
    }
    const nextManifest = { ...nextCustomDs.manifest };
    if (nextLinks) {
      nextManifest.linkedResources = nextLinks;
    } else {
      delete nextManifest.linkedResources;
    }
    nextCustomDs = {
      ...nextCustomDs,
      manifest: nextManifest,
      designMd: rewriteText(nextCustomDs.designMd),
      tokensCss: rewriteText(nextCustomDs.tokensCss),
      componentsHtml: rewriteText(nextCustomDs.componentsHtml),
    };
  }

  return {
    ...parsed,
    project: nextProject,
    ...(nextCustomDs ? { customDesignSystem: nextCustomDs } : {}),
  };
}
