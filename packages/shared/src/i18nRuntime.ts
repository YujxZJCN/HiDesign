import type { NotificationRecord } from './collabCrdt';

let activeExactCatalog: Readonly<Record<string, string>> = {};
let exactCatalogLoaded = false;
let exactCatalogLoadPromise: Promise<Readonly<Record<string, string>>> | null = null;
const defaultCatalogImporter = () => import('./i18nCatalog');
let activeCatalogImporter: () => Promise<{ ZH_TO_EN_EXACT: Readonly<Record<string, string>> }> =
  defaultCatalogImporter;

export function registerEnglishExactCatalog(
  catalog: Readonly<Record<string, string>>
): void {
  activeExactCatalog = catalog;
  exactCatalogLoaded = Object.keys(catalog).length > 0;
  exactCatalogLoadPromise = null;
}

/** @internal Test-only hook to simulate offline dynamic chunk failure and subsequent recovery. */
export function setEnglishExactCatalogImporterForTests(
  importer: (() => Promise<{ ZH_TO_EN_EXACT: Readonly<Record<string, string>> }>) | null
): void {
  activeCatalogImporter = importer ?? defaultCatalogImporter;
  exactCatalogLoadPromise = null;
}

export function isEnglishExactCatalogLoaded(): boolean {
  return exactCatalogLoaded;
}

export function ensureEnglishExactCatalogLoaded(): Promise<Readonly<Record<string, string>>> {
  if (exactCatalogLoaded) {
    return Promise.resolve(activeExactCatalog);
  }
  if (!exactCatalogLoadPromise) {
    exactCatalogLoadPromise = activeCatalogImporter()
      .then((mod) => {
        registerEnglishExactCatalog(mod.ZH_TO_EN_EXACT);
        return mod.ZH_TO_EN_EXACT;
      })
      .catch((err) => {
        exactCatalogLoadPromise = null;
        throw err;
      });
  }
  return exactCatalogLoadPromise;
}

export type UiLocale = 'zh' | 'en';

export const DEFAULT_UI_LOCALE: UiLocale = 'zh';
export const UI_LOCALE_COOKIE_NAME = 'hidesign_locale';
export const UI_LOCALE_STORAGE_KEY = 'hidesign_locale';
export const UI_LOCALE_HEADER_NAME = 'x-hidesign-locale';

const CJK_OR_FULLWIDTH_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;

export function normalizeUiLocale(raw?: unknown): UiLocale {
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === 'en' || trimmed.startsWith('en-') || trimmed.startsWith('en_')) {
      return 'en';
    }
  }
  return 'zh';
}

export function parseCookieHeaderLocale(cookieHeader?: string | null): UiLocale | null {
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx < 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key !== UI_LOCALE_COOKIE_NAME) continue;
    const val = part.slice(eqIdx + 1).trim();
    if (!val) return null;
    try {
      const decoded = decodeURIComponent(val).trim().toLowerCase();
      if (decoded === 'en' || decoded.startsWith('en-') || decoded.startsWith('en_')) return 'en';
      if (decoded === 'zh' || decoded.startsWith('zh-') || decoded.startsWith('zh_')) return 'zh';
    } catch {
      return null;
    }
  }
  return null;
}

export function resolveRequestUiLocale(
  headers?: Headers | Record<string, string | string[] | undefined> | null,
  explicitLocale?: unknown
): UiLocale {
  if (typeof explicitLocale === 'string' && explicitLocale.trim()) {
    return normalizeUiLocale(explicitLocale);
  }
  if (!headers) return DEFAULT_UI_LOCALE;

  const readHeader = (name: string): string | null => {
    if (typeof (headers as Headers).get === 'function') {
      return (headers as Headers).get(name);
    }
    const rec = headers as Record<string, string | string[] | undefined>;
    const v = rec[name] ?? rec[name.toLowerCase()];
    if (Array.isArray(v)) return v[0] ?? null;
    return typeof v === 'string' ? v : null;
  };

  const hdrLocale = readHeader(UI_LOCALE_HEADER_NAME);
  if (hdrLocale && hdrLocale.trim()) {
    return normalizeUiLocale(hdrLocale);
  }
  const cookieLocale = parseCookieHeaderLocale(readHeader('cookie'));
  if (cookieLocale) return cookieLocale;

  return DEFAULT_UI_LOCALE;
}

export function pluralEn(
  count: number | string,
  singular: string,
  pluralForm = `${singular}s`
): string {
  const n = typeof count === 'number' ? count : Number(String(count).trim());
  return `${count} ${n === 1 ? singular : pluralForm}`;
}

type PatternRule = [RegExp, (...args: string[]) => string];

function trSub(s: string): string {
  return translateUiText(s, 'en');
}

function trBranchName(b: string): string {
  const clean = b.trim();
  if (clean === 'main') return 'Main';
  if (clean === 'sketch') return 'Sketch';
  if (clean === 'manual-edit') return 'Direct Edit';
  if (clean === 'backup') return 'Auto Backup';
  const m = /^方案-([0-9a-zA-Z_-]+)$/.exec(clean);
  if (m) return `branch-${m[1]}`;
  return b;
}

const MONTH_ABBR = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

const ZH_TO_EN_PATTERNS: readonly PatternRule[] = [
  // --- Counts, Badges & Relative Timestamps ---
  [/^(\d+)\s*分钟前$/, (_m, n) => `${n}m ago`],
  [/^(\d+)\s*小时前$/, (_m, n) => `${n}h ago`],
  [/^(\d+)\s*天前$/, (_m, n) => `${n}d ago`],
  [/^昨天\s+(.+)$/, (_m, hm) => `Yesterday ${hm}`],
  [
    /^修改于\s+(.+)$/,
    (_m, rest) => {
      const tr = trSub(rest);
      if (tr === 'Just now') return 'Updated just now';
      if (tr.startsWith('Yesterday ')) return `Updated yesterday ${tr.slice('Yesterday '.length)}`;
      const isoDateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(tr);
      if (isoDateMatch) {
        const mName = MONTH_ABBR[Math.max(0, Math.min(11, Number(isoDateMatch[2]) - 1))] || isoDateMatch[2];
        return `Updated ${mName} ${Number(isoDateMatch[3])}, ${isoDateMatch[1]}`;
      }
      return `Updated ${tr}`;
    },
  ],
  [/^最新修改：(.+)$/, (_m, exact) => `Last modified: ${exact}`],
  [
    /^(\d{1,2})月(\d{1,2})日(?:\s+(.+))?$/,
    (_m, mo, day, hm) => {
      const mName = MONTH_ABBR[Math.max(0, Math.min(11, Number(mo) - 1))] || `${mo}/`;
      return hm ? `${mName} ${Number(day)}, ${hm}` : `${mName} ${Number(day)}`;
    },
  ],
  [/^(\d+)\s*页$/, (_m, n) => pluralEn(n, 'screen')],
  [/^·\s*(\d+)\s*页$/, (_m, n) => `· ${pluralEn(n, 'screen')}`],
  [/^(\d+)\s*个?项目$/, (_m, n) => pluralEn(n, 'project')],
  [/^全部\s*(\d+)\s*个$/, (_m, n) => `View all ${n}`],
  [/^全部\s*\((\d+)\)$/, (_m, n) => `All (${n})`],
  [/^项目\s*\((\d+)\)$/, (_m, n) => `Projects (${n})`],
  [/^设计规范\s*\((\d+)\)$/, (_m, n) => `Design Systems (${n})`],
  [/^自建\s*\((\d+)\)$/, (_m, n) => `Custom (${n})`],
  [/^工作区自建\s*\((\d+)\)$/, (_m, n) => `Workspace Custom (${n})`],
  [/^工作区自定义\s*\/\s*提取\s*\/\s*订阅\s*\((\d+)\)$/, (_m, n) => `Workspace Custom / Extracted / Subscribed (${n})`],
  [/^(\d+)\s*个?元素$/, (_m, n) => pluralEn(n, 'element')],
  [/^草图\s*·\s*(\d+)\s*元素$/, (_m, n) => `Sketch · ${pluralEn(n, 'element')}`],
  [/^草图画布\s*\((\d+)(?:\s*元素)?\)$/, (_m, n) => `Sketch Canvas (${n})`],
  [/^草图快照\s*\((\d+)\s*元素\)$/, (_m, n) => `Sketch Snapshot (${pluralEn(n, 'element')})`],
  [/^(\d+)\s*个?快照$/, (_m, n) => pluralEn(n, 'snapshot')],
  [/^(\d+)\s*套规范$/, (_m, n) => pluralEn(n, 'system')],
  [/^展开全部\s*(\d+)\s*套设计规范$/, (_m, n) => `Show all ${pluralEn(n, 'design system')}`],
  [/^展开全部\s*\((\d+)\s*项\)$/, (_m, n) => `Expand all (${pluralEn(n, 'item')})`],
  [/^展开其余\s*(\d+)\s*行差异$/, (_m, n) => `Expand remaining ${pluralEn(n, 'diff line')}`],
  [/^（上方省略\s*(\d+)\s*行未改动）$/, (_m, n) => `(${pluralEn(n, 'unchanged line')} hidden above)`],
  [/^·\s*(\d+)\s*处改动区块$/, (_m, n) => `· ${pluralEn(n, 'changed hunk')}`],
  [/^(\d+)\s*待处理$/, (_m, n) => `${n} open`],
  [/^(\d+)\s*未读$/, (_m, n) => `${n} unread`],
  [/^站内通知\s*[（(](\d+)\s*条未读[）)]$/, (_m, n) => `Notifications (${n} unread)`],
  [/^访客批注\s*\((\d+)\)$/, (_m, n) => `Guest Comments (${n})`],
  [/^(\d+)\s*条待处理(?:图钉评论|批注)$/, (_m, n) => `${pluralEn(n, 'open comment')}`],
  [/^本页\s*(\d+)\s*条\s*·\s*其他页\s*(\d+)\s*条待处理批注$/, (_m, a, b) => `${a} on this screen · ${b} open on other screens`],
  [/^当前页\s*[（(](.+?)\s*·\s*(\d+)(?:\s*条)?[）)]$/, (_m, title, n) => `Current screen (${title} · ${n})`],
  [/^其他页面\s*[（(](\d+)\s*·\s*点击跳转[）)]$/, (_m, n) => `Other screens (${n} · click to open)`],
  [/^已选\s*(\d+)\s*项$/, (_m, n) => `${n} selected`],
  [/^已框选\s*(\d+)\s*项\s*·\s*对话优先局部精修$/, (_m, n) => `${n} selected · Targeted refine`],
  [/^规整选中笔迹\s*\((\d+)\)$/, (_m, n) => `Tidy Selected Strokes (${n})`],
  [/^规整手绘\s*\((\d+)\)$/, (_m, n) => `Tidy Freedraw (${n})`],
  [/^规整手绘线框[（(](\d+)\s*处笔迹[）)]$/, (_m, n) => `Tidied ${pluralEn(n, 'freehand stroke')}`],
  [/^已将\s*(\d+)\s*处手绘笔迹规整为对齐线框$/, (_m, n) => `Normalized ${pluralEn(n, 'freehand stroke')} into aligned wireframe shapes`],
  [/^局部精修线框[（(](.+?)[）)]$/, (_m, detail) => {
    const parts = detail
      .split(/[、，,]\s*/)
      .map((seg) => {
        const s = seg.trim();
        const upd = /^更新\s*(\d+)$/.exec(s);
        if (upd) return `${upd[1]} updated`;
        const add = /^新增\s*(\d+)$/.exec(s);
        if (add) return `+${add[1]} added`;
        const rem = /^移除\s*(\d+)$/.exec(s);
        if (rem) return `-${rem[1]} removed`;
        const tidy = /^规整手绘\s*(\d+)$/.exec(s);
        if (tidy) return `${tidy[1]} tidied`;
        const tot = /^共\s*(\d+)\s*个?元素$/.exec(s);
        if (tot) return `${tot[1]} total`;
        return trSub(s);
      });
    return `Refined wireframe (${parts.join(', ')})`;
  }],
  [/^首帧自检发现\s*(\d+)\s*项体验\/可访问性问题，正在自动修补\s*(.+)$/, (_m, n, fp) => `Auto-healing ${pluralEn(n, 'first-frame runtime / a11y / 390px layout issue')} in ${fp}`],
  [/^从最新原型[（(](\d+)\s*个页面[）)]逆向同步简报与功能清单$/, (_m, n) => `Reverse-sync product brief & feature checklist from ${pluralEn(n, 'prototype screen')}`],
  [/^从最新原型[（(](\d+)\s*个页面[）)]逆向同步线框流转结构$/, (_m, n) => `Reverse-sync wireframe flow from ${pluralEn(n, 'prototype screen')}`],
  [/^提示：模型「(.+?)」触发限流或上游繁忙，已自动切换至备用模型「(.+?)」继续执行。$/, (_m, a, b) => `Note: Model "${a}" hit a rate limit or upstream 5xx error; automatically failing over to backup model "${b}".`],
  [/^已确认\s*(\d+)\s*项决策$/, (_m, n) => `Confirmed ${pluralEn(n, 'decision')}`],
  [/^确认导入\s*\((\d+)\s*套\)$/, (_m, n) => `Import (${pluralEn(n, 'system')})`],
  [/^已识别\s*(\d+)\s*套设计规范$/, (_m, n) => `Detected ${pluralEn(n, 'design system')}`],
  [/^已添加的模型\s*\((\d+)\)$/, (_m, n) => `Saved Models (${n})`],
  [/^已配置模型\s*\((\d+)\)$/, (_m, n) => `Configured Models (${n})`],
  [/^我的工作空间\s*\((\d+)\)$/, (_m, n) => `My Workspaces (${n})`],
  [/^空间成员\s*[（(](\d+)[）)]$/, (_m, n) => `Members (${n})`],
  [/^全部成员\s*\((\d+)\)$/, (_m, n) => `All Members (${n})`],
  [/^(.+?)\s*\(我\)\s*\((\d+)\)$/, (_m, name, n) => `${formatCollaboratorDisplayName(name, 'en')} (You) (${n})`],
  [/^(.+?)\s*\(我\)$/, (_m, name) => `${formatCollaboratorDisplayName(name, 'en')} (You)`],
  [/^(\d+)\s*位成员$/, (_m, n) => pluralEn(n, 'member')],
  [/^内部元素\s*\((\d+)\)$/, (_m, n) => `Child Elements (${n})`],
  [/^全部页面\s*[（(](\d+)(?:\s*页)?[）)]$/, (_m, n) => `All Screens (${n})`],
  [/^隐藏自动备份\s*\((\d+)\)$/, (_m, n) => `Hide Auto-Backups (${n})`],
  [/^已隐藏备份\s*\((\d+)\)$/, (_m, n) => `Backups Hidden (${n})`],
  [/^恢复整组\s*\((\d+)\s*页\)$/, (_m, n) => `Restore Batch (${pluralEn(n, 'screen')})`],
  [/^含找回\s*(\d+)\s*页$/, (_m, n) => `Recovers ${pluralEn(n, 'screen')}`],
  [/^(?:一键)?恢复本组全部\s*(\d+)\s*个页面（恢复前自动备份未归档改动）$/, (_m, n) => `Restore all ${pluralEn(n, 'screen')} in this batch (auto-backups unsaved changes)`],
  [/^多页联动快照[（(](\d+)\s*页[）)]$/, (_m, n) => `Multi-Screen Batch (${pluralEn(n, 'screen')})`],
  [/^全站里程碑快照[（(](\d+)\s*页[）)]$/, (_m, n) => `Project Milestone (${pluralEn(n, 'screen')})`],
  [/^卷帘\s*(\d+)%$/, (_m, p) => `Curtain ${p}%`],
  [/^B\s*叠层\s*(\d+)%$/, (_m, p) => `B Overlay ${p}%`],
  [/^A:\s*(\d+)\s*元素\s*·\s*B:\s*(\d+)\s*元素$/, (_m, a, b) => `A: ${pluralEn(a, 'element')} · B: ${pluralEn(b, 'element')}`],
  [/^今日运行次数：(\d+)\s*\/\s*(\d+)$/, (_m, used, limit) => `Today’s runs: ${used} / ${limit}`],
  [/^今日运行：(\d+)\s*次$/, (_m, used) => `Today’s runs: ${used}`],
  [/^连接成功\s*·\s*(\d+)ms\s*·\s*(.*)$/, (_m, ms, rest) => `Connected · ${ms}ms · ${trSub(rest.trim())}`],
  [/^圆角\s+(.+)$/, (_m, r) => `Radius ${r}`],
  [/^默认\s+(.+)$/, (_m, m) => `Default: ${m}`],
  [/^留空使用 CLI 默认[（(](.+)[）)]$/, (_m, m) => `Leave blank for CLI default (${m})`],
  [/^归类：(.+)$/, (_m, c) => `Category: ${trSub(c)}`],
  [/^适合：(.+)$/, (_m, b) => `Best for: ${trSub(b)}`],
  [/^规范：(.+)$/, (_m, s) => `System: ${trSub(s)}`],
  [/^推荐规范：(.+)$/, (_m, s) => `Suggested system: ${trSub(s)}`],
  [/^应用规范：(.+)$/, (_m, s) => `Apply System: ${trSub(s)}`],
  [/^编辑当前设计规范：(.+)$/, (_m, s) => `Edit Active System: ${s}`],
  [/^编辑自建规范：(.+)$/, (_m, s) => `Edit Custom System: ${s}`],
  [/^编辑「(.+)」规范$/, (_m, s) => `Edit "${s}" system`],
  [/^预览「(.+)」规范$/, (_m, s) => `Preview "${s}" system`],
  [/^预览设计规范[（(](.+)[）)]$/, (_m, s) => `Preview design system (${s})`],
  [/^(.+?)\s*设计规范预览$/, (_m, s) => `${s} Design System Preview`],
  [/^(.+?)色值$/, (_m, l) => `${trSub(l)} color value`],
  [/^(.+?)取色器$/, (_m, l) => `${trSub(l)} color picker`],
  [/^(.+?)色值格式无效\s*[（(]支持\s*(.+?)[）)]$/, (_m, l) => `Invalid ${trSub(l).toLowerCase()} color format (supports #RGB / #RRGGBB, rgb()/rgba(), hsl(), or oklch())`],
  [/^将\s+(.+?)\s+设为主强调色$/, (_m, hex) => `Set ${hex} as primary accent`],
  [/^提炼自\s+(.+?)\s+的视觉规范$/, (_m, host) => `Visual design system extracted from ${host}`],
  [/^导入来源：(.+?)(?:[（(](.+?)[）)])?$/, (_m, fmt, host) => `Imported from: ${fmt === '外部规范' ? 'External spec' : trSub(fmt)}${host ? ` (${host})` : ''}`],
  [/^(.+?)\s+视觉(?:与组件)?设计规范$/, (_m, name) => `${name} visual design system`],
  [/^切换或预览设计规范\s*[（(](.+)[）)]$/, (_m, s) => `Switch or preview design system (${s})`],
  [/^复制「(.+)」为自建规范$/, (_m, s) => `Clone "${s}" as custom system`],
  [/^(.+?)\s*·\s*自建$/, (_m, s) => `${trSub(s)} · Custom`],
  [/^(.+?)\s*[（(]副本(?:\s*(\d+))?[）)]$/, (_m, name, n) => `${name} (Copy${n ? ` ${n}` : ''})`],
  [/^(.+?)\s+副本$/, (_m, name) => `${name} (Copy)`],
  [/^方案-([0-9a-zA-Z_-]+)$/, (_m, n) => `branch-${n}`],
  [/^·\s*(.+?)\s*分支$/, (_m, b) => `· ${trBranchName(b)} branch`],

  // --- Chrome, Workspace & Role Labels ---
  [
    /^(.+?)（((?:问答|生成)：.+)）$/,
    (_m, base, detail) => {
      const trSegments = detail.split('；').map((seg) => {
        const trimmedSeg = seg.trim();
        if (trimmedSeg.startsWith('问答：')) {
          return `Q&A: ${trSub(trimmedSeg.slice(3).trim())}`;
        }
        if (trimmedSeg.startsWith('生成：')) {
          return `Build: ${trSub(trimmedSeg.slice(3).trim())}`;
        }
        return trSub(trimmedSeg);
      });
      return `${trSub(base.trim())} (${trSegments.join('; ')})`;
    },
  ],
  [/^(.+?)\s*\(官方直连\)$/, (_m, m) => `${trSub(m)} (Official)`],
  [/^当前模型：(.+)$/, (_m, m) => `Active model: ${trSub(m)}`],
  [/^本地接入：(.+)$/, (_m, p) => `Local CLI: ${trSub(p)}`],
  [/^已加密托管：(.+)$/, (_m, p) => `Encrypted Vault: ${trSub(p)}`],
  [/^已启用本地 CLI：(.+)$/, (_m, p) => `Enabled Local CLI: ${trSub(p)}`],
  [/^已保存模型配置：(.+)$/, (_m, p) => `Saved model settings: ${trSub(p)}`],
  [/^已切换模型：(.+)$/, (_m, m) => `Switched model: ${trSub(m)}`],
  [/^空间：(.+)$/, (_m, w) => `Workspace: ${formatSystemWorkspaceDisplayName(w, 'en')}`],
  [/^当前空间：(.+)$/, (_m, w) => `Current workspace: ${formatSystemWorkspaceDisplayName(w, 'en')}`],
  [/^切换空间：(.+)$/, (_m, w) => `Switch Workspace: ${formatSystemWorkspaceDisplayName(w, 'en')}`],
  [/^(.+?)（只读模式）$/, (_m, x) => `${trSub(x)} (Read-only)`],
  [/^(.+?)（只读）$/, (_m, x) => `${trSub(x)} (Read-only)`],
  [/^(.+?)（(.+?)\s*·\s*只读模式）$/, (_m, a, b) => `${a} (${trSub(b)} · Read-only)`],
  [/^当前角色为「(.+?)」，仅空间所有者或管理员可新增、切换或清除工作区模型与密钥配置。$/, (_m, r) => `Your role is "${trSub(r)}". Only Owners or Admins can add, switch, or clear workspace models and API keys.`],
  [/^当前角色[（(](.+?)[）)]无权执行此操作$/, (_m, r) => `Your current role (${trSub(r)}) does not have permission for this action`],
  [/^修改\s+(.+?)\s+的角色$/, (_m, name) => `Change role for ${name}`],
  [/^成员角色已更新为「(.+?)」$/, (_m, r) => `Member role updated to "${trSub(r)}"`],
  [/^创建者：(.+?)（(.+?)）$/, (_m, name, role) => `Author: ${formatCollaboratorDisplayName(name, 'en')} (${trSub(role)})`],
  [/^创建者：(.+)$/, (_m, name) => `Author: ${formatCollaboratorDisplayName(name, 'en')}`],
  [/^当前有\s*(\d+)\s*位协作者同时在线[（(](.+)[）)]$/, (_m, n, mode) => `${pluralEn(n, 'collaborator')} online (${trSub(mode)})`],

  // --- Theme, State & Screen Tooltips ---
  [/^主题：(.+?)（只读角色不可修改）$/, (_m, t) => `Theme: ${trSub(t)} (read-only)`],
  [/^主题：(.+)$/, (_m, t) => `Theme: ${trSub(t)}`],
  [/^(.+?)（当前规范默认：?(.+?)）$/, (_m, a, b) => `${trSub(a)} (System default: ${trSub(b)})`],
  [/^查看(.+?)（快照含原生业务态）$/, (_m, s) => `View ${trSub(s)} (native state)`],
  [/^查看(.+?)（当前快照将使用系统兜底预览）$/, (_m, s) => `View ${trSub(s)} (runtime fallback)`],
  [/^打开页面：(.+)$/, (_m, s) => `Open Screen: ${s}`],
  [/^当前编辑页面：(.+)$/, (_m, s) => `Editing screen: ${s}`],
  [/^上一页：(.+?)\s*\(←\)$/, (_m, s) => `Previous: ${s} (←)`],
  [/^下一页：(.+?)\s*\(→\)$/, (_m, s) => `Next: ${s} (→)`],
  [/^页面与链接(?:面板)?\s*[（(](?!\d+[）)]$)(.+)[）)]$/, (_m, s) => `Screens & Links (${trSub(s)})`],
  [/^线框样式：(.+)$/, (_m, s) => `Wireframe style: ${trSub(s)}`],
  [/^线框设备：(.+)$/, (_m, s) => `Target device: ${trSub(s)}`],
  [/^线框布局：(.+)$/, (_m, s) => `Flow scope: ${trSub(s)}`],
  [/^没有找到与「(.+?)」匹配的项目$/, (_m, q) => `No projects matching "${q}"`],
  [/^确认删除「(.+?)」？$/, (_m, name) => `Delete "${name}"?`],
  [/^确认退出「(.+?)」？退出后将无法访问该空间项目。$/, (_m, name) => `Leave "${name}"? You will lose access to its projects.`],
  [/^请输入完整空间名称「(.+?)」以确认删除$/, (_m, name) => `Type the exact workspace name "${name}" to confirm deletion`],
  [/^取消订阅「(.+?)」：$/, (_m, name) => `Unsubscribe from "${name}":`],
  [/^删除\s+(.+?)\s+的快照？$/, (_m, name) => `Delete snapshot for ${name}?`],
  [/^删除\s+(.+?)\s+的里程碑？$/, (_m, name) => `Delete milestone for ${name}?`],

  // --- Toasts, Action Notifications & Statuses ---
  [/^已保存：(.+)$/, (_m, s) => `Saved: ${trSub(s)}`],
  [/^已自动保存：(.+)$/, (_m, s) => `Auto-saved: ${trSub(s)}`],
  [/^已保存源码\s*\((.+)\)$/, (_m, fp) => `Saved source (${fp})`],
  [/^手写源码更新\s*\((.+)\)$/, (_m, fp) => `Edited HTML source (${fp})`],
  [/^已保存快照「(.+?)」$/, (_m, l) => `Saved snapshot "${l}"`],
  [/^已保存分支快照「(.+?)」$/, (_m, l) => `Saved branch snapshot "${l}"`],
  [/^已保存全站快照「(.+?)」（共\s*(\d+)\s*页）$/, (_m, l, n) => `Saved project snapshot "${l}" (${pluralEn(n, 'screen')})`],
  [/^已切换至分支「(.+?)」$/, (_m, b) => `Switched to branch "${trBranchName(b)}"`],
  [/^已创建并切换至分支「(.+?)」$/, (_m, b) => `Created & switched to branch "${trBranchName(b)}"`],
  [/^已创建项目「(.+?)」$/, (_m, n) => `Created project "${n}"`],
  [/^已复制项目「(.+?)」$/, (_m, n) => `Duplicated project "${n}"`],
  [/^已创建并切换至(?:空间)?「(.+?)」$/, (_m, n) => `Created & switched to "${formatSystemWorkspaceDisplayName(n, 'en')}"`],
  [/^已加入(?:并切换至空间)?「(.+?)」$/, (_m, n) => `Joined "${formatSystemWorkspaceDisplayName(n, 'en')}"`],
  [/^已切换至空间「(.+?)」$/, (_m, n) => `Switched to workspace "${formatSystemWorkspaceDisplayName(n, 'en')}"`],
  [/^空间已重命名为「(.+?)」$/, (_m, n) => `Workspace renamed to "${formatSystemWorkspaceDisplayName(n, 'en')}"`],
  [/^(?:已永久删除空间|已删除空间)「(.+?)」$/, (_m, n) => `Deleted workspace "${formatSystemWorkspaceDisplayName(n, 'en')}"`],
  [/^已退出空间「(.+?)」$/, (_m, n) => `Left workspace "${formatSystemWorkspaceDisplayName(n, 'en')}"`],
  [/^已登录「(.+?)」$/, (_m, n) => `Signed in as "${formatSystemWorkspaceDisplayName(n, 'en')}"`],
  [/^已选定主方向「(.+?)」$/, (_m, t) => `Selected primary direction "${t}"`],
  [/^已更新方向「(.+?)」$/, (_m, t) => `Updated direction "${t}"`],
  [/^已换为新方向「(.+?)」$/, (_m, t) => `Shuffled to new direction "${t}"`],
  [/^重新生成方向「(.+?)」$/, (_m, t) => `Shuffle direction "${t}"`],
  [/^编辑方向「(.+?)」$/, (_m, t) => `Edit direction "${t}"`],
  [/^在「(.+?)」方向下勾选核心功能模块，支持直接编辑或新增模块。$/, (_m, t) => `Select core feature modules under "${t}". Edit inline or add custom modules anytime.`],
  [/^已新增模块「(.+?)」$/, (_m, t) => `Added module "${t}"`],
  [/^已更新模块「(.+?)」$/, (_m, t) => `Updated module "${t}"`],
  [/^已移除模块「(.+?)」$/, (_m, t) => `Removed module "${t}"`],
  [/^按「(.+?)」设计规范重绘原型$/, (_m, s) => `Restyle prototype screens with "${s}"`],
  [/^已应用设计规范：(.+?)（原型配色与字体已实时生效）$/, (_m, s) => `Applied design system: ${s} (colors & fonts live on prototype)`],
  [/^已应用设计规范：(.+)$/, (_m, s) => `Applied design system: ${s}`],
  [/^已选中「(.+?)」$/, (_m, s) => `Selected "${s}"`],
  [/^已保存自定义规范「(.+?)」$/, (_m, s) => `Saved custom design system "${s}"`],
  [/^已生成品牌设计规范「(.+?)」$/, (_m, s) => `Created brand design system "${s}"`],
  [/^已复制为自建规范「(.+?)」$/, (_m, s) => `Cloned as custom system "${s}"`],
  [/^已从网址提炼设计规范「(.+?)」$/, (_m, s) => `Extracted design system "${s}" from URL`],
  [/^已提炼设计规范与品牌套装草稿「(.+?)」$/, (_m, s) => `Extracted design system & draft Brand Kit "${s}"`],
  [/^检索设计资源「(.+?)」$/, (_m, q) => `Searched design resources "${q}"`],
  [/^检索「(.+?)」类别设计资源$/, (_m, k) => `Searched "${k}" design resources`],
  [/^查看设计资源详情（(.+?)）$/, (_m, u) => `Inspected design resource (${u === '未指定' ? 'unspecified' : u})`],
  [/^挂载品牌套装（(.+?)）$/, (_m, k) => `Mounted Brand Kit (${k})`],
  [/^挂载品牌套装「(.+?)」$/, (_m, k) => `Mounted Brand Kit "${k}"`],
  [/^保存设计资源「(.+?)」（(.+?)）$/, (_m, n, k) => `Saving design resource "${n}" (${k})`],
  [/^已入库设计资源「(.+?)」（(.+?)）$/, (_m, n, u) => `Saved design resource "${n}" (${u})`],
  [/^已更新设计资源「(.+?)」（(.+?)）$/, (_m, n, u) => `Updated design resource "${n}" (${u})`],
  [/^入库并挂载设计资源「(.+?)」（(.+?)）$/, (_m, n, u) => `Saved & bound design resource "${n}" (${u})`],
  [/^更新并挂载设计资源「(.+?)」（(.+?)）$/, (_m, n, u) => `Updated & bound design resource "${n}" (${u})`],
  [/^保存品牌套装「(.+?)」$/, (_m, k) => `Saving Brand Kit "${k}"`],
  [/^已更新品牌套装「(.+?)」$/, (_m, k) => `Updated Brand Kit "${k}"`],
  [/^创建并挂载品牌套装「(.+?)」$/, (_m, k) => `Created & mounted Brand Kit "${k}"`],
  [/^更新并挂载品牌套装「(.+?)」$/, (_m, k) => `Updated & mounted Brand Kit "${k}"`],
  [/^更新项目挂载资源（(\d+)\s*项）$/, (_m, n) => `Updated bound project resources (${pluralEn(n, 'item')})`],
  [/^已订阅品牌套装「(.+?)」$/, (_m, k) => `Subscribed to Brand Kit "${k}"`],
  [/^订阅总部或外部套装\s*\((\d+)\)$/, (_m, n) => `Subscribe to Feeds (${n})`],
  [/^发布本空间套装源\s*\((\d+)\)$/, (_m, n) => `Publish Workspace Feeds (${n})`],
  [/^(\d+)\s*项资产$/, (_m, n) => pluralEn(n, 'asset')],
  [/^品牌套装订阅源请求失败（HTTP\s*(.+?)）$/, (_m, code) => `Brand Kit feed request failed (HTTP ${code})`],
  [/^拉取订阅资源\s*"(.+?)"\s*失败（HTTP\s*(.+?)）$/, (_m, name, code) => `Failed to download subscribed resource "${name}" (HTTP ${code})`],
  [/^订阅资源\s*"(.+?)"\s*SHA-256\s*校验不一致（期望\s*(.+?)，实测\s*(.+?)）$/, (_m, name, exp, act) => `SHA-256 integrity mismatch for subscribed resource "${name}" (expected ${exp}, got ${act})`],
  [/^已导入设计规范「(.+?)」$/, (_m, s) => `Imported design system "${s}"`],
  [/^已批量导入\s*(\d+)\s*套设计规范$/, (_m, n) => `Imported ${pluralEn(n, 'design system')}`],
  [/^已订阅「(.+?)」，同步\s*(\d+)\s*套设计规范(.*)$/, (_m, name, n, rest) => `Subscribed to "${name}" · synced ${pluralEn(n, 'system')}${rest ? ` ${trSub(rest)}` : ''}`],
  [/^已同步「(.+?)」（新增\s*(\d+)\s*套，更新\s*(\d+)\s*套）$/, (_m, name, c, u) => `Synced "${name}" (+${c} added, ${u} updated)`],
  [/^已同步全部订阅（新增\s*(\d+)\s*·\s*更新\s*(\d+)）$/, (_m, c, u) => `Synced all subscriptions (+${c} added · ${u} updated)`],
  [/^已同步订阅（新增\s*(\d+)\s*·\s*更新\s*(\d+)\s*·\s*(\d+)\s*个源失败）$/, (_m, c, u, f) => `Synced subscriptions (+${c} added · ${u} updated · ${f} failed)`],
  [/^已完成全部订阅同步（(\d+)\/(\d+)\s*个订阅源成功）$/, (_m, ok, total) => `Completed feed sync (${ok}/${total} succeeded)`],
  [/^已订阅：(.+)$/, (_m, s) => `Subscribed: ${s === '远程订阅' ? 'Remote feed' : trSub(s)}`],
  [/^来自订阅源：(.+)$/, (_m, s) => `From subscription: ${s === '远程订阅' ? 'Remote feed' : trSub(s)}`],
  [/^提炼自网站：(.+)$/, (_m, s) => `Extracted from: ${s}`],
  [/^已载入三阶段交互示范「(.+?)」$/, (_m, n) => `Loaded 3-stage interactive showcase "${n}"`],
  [/^已恢复版本「(.+?)」（原内容已自动备份）$/, (_m, l) => `Restored "${localizeSystemVersionLabel(l, 'en')}" (previous canvas backed up)`],
  [/^已恢复版本「(.+?)」$/, (_m, l) => `Restored "${localizeSystemVersionLabel(l, 'en')}"`],
  [/^已找回页面「(.+?)」$/, (_m, l) => `Recovered screen "${l}"`],
  [/^已新建空白页\s+(.+)$/, (_m, fp) => `Created blank screen ${fp}`],
  [/^已创建\s+(.+?)，正在填充页面内容\.\.\.$/, (_m, fp) => `Created ${fp}, populating screen content...`],
  [/^已复制页面为\s+(.+)$/, (_m, fp) => `Duplicated screen as ${fp}`],
  [/^已将\s+(.+?)\s+设为默认入口页$/, (_m, fp) => `Set ${fp} as entry screen`],
  [/^已更新页面标题为「(.+?)」$/, (_m, t) => `Updated screen title to "${t}"`],
  [/^已重命名为「(.+?)」\((.+?)\)，同步更新\s*(\d+)\s*处跨页链接$/, (_m, t, fp, n) => `Renamed to "${t}" (${fp}) · updated ${pluralEn(n, 'link')}`],
  [/^已重命名为「(.+?)」\((.+?)\)$/, (_m, t, fp) => `Renamed to "${t}" (${fp})`],
  [/^已重命名为「(.+?)」$/, (_m, t) => `Renamed to "${t}"`],
  [/^已删除页面\s+(.+?)，并清理\s*(\d+)\s*条关联批注（可在版本树找回）$/, (_m, fp, n) => `Deleted ${fp} and cleared ${pluralEn(n, 'comment')} (recoverable in Version History)`],
  [/^已删除页面\s+(.+?)（可在版本树找回）$/, (_m, fp) => `Deleted ${fp} (recoverable in Version History)`],
  [/^已切为单页模式（(.+?)）$/, (_m, fp) => `Switched to Single-Page SPA (${fp})`],
  [/^已切回单页模式，保留\s+(.+?)（其余\s*(\d+)\s*页已备份至版本树，清理\s*(\d+)\s*条关联批注）$/, (_m, fp, n, c) => `Switched to Single SPA keeping ${fp} (${pluralEn(n, 'other screen')} backed up, ${pluralEn(c, 'comment')} cleared)`],
  [/^已切回单页模式，保留\s+(.+?)（其余\s*(\d+)\s*页已备份至版本树，可随时找回）$/, (_m, fp, n) => `Switched to Single SPA keeping ${fp} (${pluralEn(n, 'other screen')} backed up in Version History)`],
  [/^已切至「(.+?)」，正在执行\.\.\.$/, (_m, s) => `Switched to "${trSub(s)}", running...`],
  [/^正在后台更新「(.+?)」·\s*点击切回查看$/, (_m, s) => `Updating "${trSub(s)}" in background · click to view`],
  [/^处理中，可继续输入下一条（按「(.+?)」排队）\.\.\.$/, (_m, s) => `Working — type next prompt to queue under "${trSub(s)}"...`],
  [/^正在按已选\s*(\d+)\s*项功能深化简报\.\.\.$/, (_m, n) => `Refining brief with ${pluralEn(n, 'selected feature')}...`],
  [/^切至「(.+?)」（有上游待同步变更\s*·\s*仅切换视图）$/, (_m, s) => `Switch to "${trSub(s)}" (upstream changes pending · view only)`],
  [/^查看「(.+?)」（(.+?)\s*·\s*仅切换视图）$/, (_m, s, info) => `View "${trSub(s)}" (${trSub(info)} · switch view only)`],
  [/^切至「(.+?)」$/, (_m, s) => `Switch to "${trSub(s)}"`],
  [/^切换到\s+(.+)$/, (_m, s) => `Switch to ${trSub(s)}`],
  [/^「(.+?)」已有内容，但上游「想法」已修改（(.+?)）·\s*点击查看（不会自动覆盖）$/, (_m, st, ch) => `"${trSub(st)}" has content while upstream Idea changed (${trSub(ch)}) · click to view (won’t overwrite)`],
  [/^「(.+?)」已有内容，但上游已有新修改\s*·\s*点击查看（不会自动覆盖）$/, (_m, st) => `"${trSub(st)}" has upstream updates · click to view (won’t overwrite)`],
  [/^已同步团队最新快照（(.+?)）$/, (_m, info) => `Synced latest team snapshots (${trSub(info)})`],
  [/^已切至同组页面：(.+)$/, (_m, fp) => `Switched to batch screen: ${fp}`],
  [/^已切至最新快照：(.+)$/, (_m, fp) => `Switched to latest snapshot: ${fp}`],
  [/^目标页「(.+?)」暂无历史快照$/, (_m, fp) => `No snapshot found for target screen "${fp}"`],
  [/^目标页面「(.+?)」尚未创建，无法跳转。$/, (_m, fp) => `Target screen "${fp}" has not been created yet.`],
  [/^目标页面「(.+?)」尚未创建，可在左侧「页面与链接」(?:一键)?补建$/, (_m, fp) => `Target screen "${fp}" does not exist yet — create it in "Screens & Links"`],
  [/^目标页面「(.+?)」不存在（当前为单页模式，可在左侧「页面与链接」改为页内交互或补建页面）$/, (_m, fp) => `Target screen "${fp}" missing (currently in Single SPA mode — convert link or add screen in "Screens & Links")`],
  [/^目标页面「(.+?)」尚未创建$/, (_m, fp) => `Target screen "${fp}" not created yet`],
  [/^链接指定的页面「(.+?)」不存在，已自动打开入口页。$/, (_m, fp) => `Requested screen "${fp}" was not found — opened the entry screen instead.`],
  [/^密码已修改，并已强制退出其他\s*(\d+)\s*台设备$/, (_m, n) => `Password updated · signed out ${pluralEn(n, 'other device')}`],
  [/^已退出其他\s*(\d+)\s*个登录会话$/, (_m, n) => `Signed out ${pluralEn(n, 'other session')}`],

  // --- Tool Execution Step & Manual Edit Labels ---
  [/^读取项目方案与设计规范「(.+?)」$/, (_m, ds) => `Loaded project spec & design system "${trSub(ds)}"`],
  [/^读取设计规范「(.+?)」与工艺细则$/, (_m, ds) => `Loaded design system "${trSub(ds)}" & craft rules`],
  [/^更新想法方案与产品图谱$/, () => `Updated Idea spec & product graph`],
  [/^新建并应用视觉设计规范「(.+?)」$/, (_m, n) => `Created & applied design system "${n}"`],
  [/^新建视觉设计规范「(.+?)」（已加入第 04 步可选列表）$/, (_m, n) => `Created design system "${n}" (added to Step 04)`],
  [/^新建视觉设计规范「(.+?)」$/, (_m, n) => `Created design system "${n}"`],
  [/^更新并应用自定义视觉规范「(.+?)」$/, (_m, n) => `Updated & applied custom design system "${n}"`],
  [/^更新自定义视觉规范「(.+?)」$/, (_m, n) => `Updated custom design system "${n}"`],
  [/^从网址\s+(.+?)\s+提炼并挂载品牌套装与设计规范「(.+?)」$/, (_m, host, n) => `Extracted & mounted Brand Kit and design system "${n}" from ${host}`],
  [/^从网址\s+(.+?)\s+提炼并应用设计规范「(.+?)」$/, (_m, host, n) => `Extracted & applied design system "${n}" from ${host}`],
  [/^从网址\s+(.+?)\s+提炼设计规范「(.+?)」（已加入第 04 步可选列表）$/, (_m, host, n) => `Extracted design system "${n}" from ${host} (added to Step 04)`],
  [/^从网址提炼设计规范[（(](.+?)[）)]$/, (_m, u) => `Extracting design system (${u})`],
  [/^追加线框元素\s*[（(]\+(\d+)，共\s*(\d+)\s*个(?:，(\d+)\s*个待续画)?[）)]$/, (_m, add, tot, trunc) => `Appended wireframe elements (+${add}, ${tot} total${trunc ? `, ${trunc} pending` : ''})`],
  [/^追加线框元素\s*[（(]\+(\d+)\s*个[）)]$/, (_m, add) => `Appended wireframe elements (+${add})`],
  [/^绘制线框草图\s*[（(](\d+)\s*个元素(?:，(\d+)\s*个待续画)?[）)]$/, (_m, n, trunc) => `Drew wireframe sketch (${pluralEn(n, 'element')}${trunc ? `, ${trunc} pending` : ''})`],
  [/^读取页面源码\s+(.+)$/, (_m, fp) => `Read screen source ${fp}`],
  [/^编写页面\s+(.+)$/, (_m, fp) => `Wrote screen ${fp}`],
  [/^写入\s+([^\s（(]+)[（(](.+)[）)]$/, (_m, fp, lbl) => `Wrote ${fp} (${trSub(lbl)})`],
  [/^生成\/更新\s+([^\s（(]+)[（(](.+)[）)]$/, (_m, fp, lbl) => `Updated ${fp} (${trSub(lbl)})`],
  [/^局部修补\s+([^\s（(]+)[（(](.+)[）)]$/, (_m, fp, lbl) => `Patched ${fp} (${trSub(lbl)})`],
  [/^删除页面\s+([^\s（(]+)(?:[（(](.+)[）)])?$/, (_m, fp, r) => `Deleted screen ${fp}${r ? ` (${trSub(r)})` : ''}`],
  [/^重命名页面\s+(.+)$/, (_m, rest) => `Renamed screen ${rest}`],
  [/^调整页面顺序[（(](\d+)\s*页[）)]$/, (_m, n) => `Reordered screens (${pluralEn(n, 'screen')})`],
  [/^调整页面顺序(?:[（(]入口页：(.+?)[）)])?$/, (_m, ep) => `Reordered screens${ep ? ` (entry: ${ep})` : ''}`],
  [/^切换页面架构策略[：:]\s*(.+)$/, (_m, a) => `Set screen architecture: ${trSub(a)}`],
  [/^(?:切换|已同步)页面架构策略为「(.+?)」$/, (_m, a) => `Set screen architecture to "${trSub(a)}"`],
  [/^推送决策确认卡[：:]\s*(.+)$/, (_m, t) => `Emitted decision card: ${t}`],
  [/^生成跨阶段执行建议[：:]\s*(.+)$/, (_m, s) => `Proposed next stage action: ${trSub(s)}`],
  [/^建议切至「(.+?)」[：:]\s*(.+)$/, (_m, s, b) => `Suggested "${trSub(s)}": ${trSub(b)}`],
  [/^执行设计审查[（(]输出\s*(\d+)\s*条可执行建议[）)]$/, (_m, n) => `Ran design critique (${pluralEn(n, 'actionable finding')})`],
  [/^写入\s*(\d+)\s*条结构化设计审查建议$/, (_m, n) => `Recorded ${pluralEn(n, 'design critique finding')}`],
  [/^同步标记全部审查意见为已处理$/, () => `Marked all critique items resolved`],
  [/^同步标记\s*(\d+)\s*条审查意见为已处理$/, (_m, n) => `Marked ${pluralEn(n, 'critique item')} resolved`],
  [/^(?:已将|已同步将)\s*(\d+)\s*条(?:设计)?审查意见标为已处理(.*)$/, (_m, n) => `Marked ${pluralEn(n, 'critique item')} resolved`],
  [/^同步标记全部画布批注为已处理$/, () => `Marked all canvas comments resolved`],
  [/^同步标记\s*(\d+)\s*条画布批注为已处理$/, (_m, n) => `Marked ${pluralEn(n, 'canvas comment')} resolved`],
  [/^(?:已将|已同步将)\s*(\d+)\s*条画布批注标为已处理$/, (_m, n) => `Marked ${pluralEn(n, 'canvas comment')} resolved`],
  [/^更新\s+([^\s]+\.html)$/i, (_m, fp) => `Updated ${fp}`],
  [/^更新：(.+)$/, (_m, p) => `Update: ${p}`],
  [/^更新产品功能[：:]\s*(.+)$/, (_m, t) => `Updated Product Features: ${t}`],
  [/^更新产品功能\s*[（(](\d+)\s*项[）)]$/, (_m, n) => `Updated Product Features (${pluralEn(n, 'item')})`],
  [/^产品功能\s*[（(](\d+)\s*项[）)]$/, (_m, n) => `Product Features (${pluralEn(n, 'item')})`],
  [/^设计规范「(.+?)」$/, (_m, n) => `Design system "${n}"`],
  [/^项目名称「(.+?)」$/, (_m, n) => `Project name "${n}"`],
  [/^更新项目名称「(.+?)」(.*)$/, (_m, name, rest) => `Updated project name "${name}"${rest ? `, ${rest.replace(/^[、，,\s]+/, '').split(/[、，,]\s*/).map(trSub).join(', ')}` : ''}`],
  [/^更新((?:项目名称「.+?」|产品简报|设计规范「.+?」|产品方向|主方向选择|产品功能\s*[（(]\d+\s*项[）)]|[、，,\s])+)$/, (_m, list) => `Updated ${list.split(/[、，,]\s*/).filter(Boolean).map(trSub).join(', ')}`],
  [/^检测到\s*(\d+)\s*处未创建的跨页跳转\s*[（(](.+)[）)]$/, (_m, n, list) => `Detected ${pluralEn(n, 'broken screen link')} (${list.replace(/、/g, ', ')})`],
  [/^直改(.+)$/, (_m, parts) => `Direct edit: ${parts.split(/\s*\+\s*/).map(trSub).join(' + ')}`],
  [/^链接\s*\((.+)\)$/, (_m, tag) => `link (${tag})`],
  [/^链接地址\s*\((.+)\)$/, (_m, tag) => `href (${tag})`],
  [/^文字\s*\((.+)\)$/, (_m, tag) => `text (${tag})`],
  [/^文本片段\s*\((.+)\)$/, (_m, tag) => `text segment (${tag})`],
  [/^占位提示\s*\((.+)\)$/, (_m, tag) => `placeholder (${tag})`],
  [/^图片\s*\((.+)\)$/, (_m, tag) => `image (${tag})`],
  [/^样式\s*\((.+)\)$/, (_m, prop) => `style (${prop})`],
  [/^重置元素\s*\(<(.+)>\)$/, (_m, tag) => `Reset element (<${tag}>)`],
  [/^移除元素\s*<(.+)>$/, (_m, tag) => `Removed element <${tag}>`],
  [/^选中外层\s*<(.+?)>\s*\((.+)\)$/, (_m, tag, lbl) => `Select ancestor <${tag}> (${lbl})`],
  [/^选中父级元素\s*<(.+?)>\s*\(Shift\+Enter\)$/, (_m, tag) => `Select parent <${tag}> (Shift+Enter)`],
  [/^修改文案\s*\((.+)\)$/, (_m, tag) => `Edited text (${tag})`],
  [/^还原文案\s*\((.+)\)$/, (_m, tag) => `Restored text (${tag})`],
  [/^调整位移\s*\((.+)\)$/, (_m, tag) => `Moved element (${tag})`],

  // --- Version Studio Diffs & Snapshot Labels ---
  [/^较上一版：(.+)$/, (_m, rest) => `vs prev: ${rest.split(/\s*·\s*/).map(trSub).join(' · ')}`],
  [/^新增\s*(\d+)\s*(?:处|个)(?:草图)?元素$/, (_m, n) => `+${pluralEn(n, 'element')}`],
  [/^调整\s*(\d+)\s*处(?:元素|位置\/文案)$/, (_m, n) => `${pluralEn(n, 'element')} updated`],
  [/^移除\s*(\d+)\s*(?:处|个)元素$/, (_m, n) => `-${pluralEn(n, 'element')}`],
  [/^新增\s*(\d+)\s*处文案$/, (_m, n) => `+${pluralEn(n, 'copy change')}`],
  [/^调整\s*(\d+)\s*处文案$/, (_m, n) => `${pluralEn(n, 'copy change')}`],
  [/^页面文案\s*(\d+)\s*处变更$/, (_m, n) => `${pluralEn(n, 'screen copy change')}`],
  [/^(?:调整\s*)?(\d+)\s*处配色$/, (_m, n) => `${pluralEn(n, 'color')} updated`],
  [/^色板变化\s*(\d+)\s*色$/, (_m, n) => `Palette: ${pluralEn(n, 'color')} changed`],
  [/^(?:调整\s*)?(\d+)\s*处设计变量$/, (_m, n) => `${pluralEn(n, 'token')} updated`],
  [/^设计变量\s*(\d+)\s*处调整$/, (_m, n) => `${pluralEn(n, 'design token')} adjusted`],
  [/^更新\s*(\d+)\s*处视图态$/, (_m, n) => `${pluralEn(n, 'view state')} updated`],
  [/^原生业务态\s*(.+)$/, (_m, s) => `Native states ${s}`],
  [/^跨页跳转\s*(.+)$/, (_m, s) => `Nav links ${s}`],
  [/^交互按钮\s*(.+)$/, (_m, s) => `Buttons ${s}`],
  [/^响应式断点\s*(.+)$/, (_m, s) => `Breakpoints ${s}`],
  [/^样式规则\s*(.+)$/, (_m, s) => `CSS rules ${s}`],
  [/^质感 P0:\s*(\d+)\s*→\s*(\d+)$/, (_m, a, b) => `Craft P0: ${a} → ${b}`],
  [/^质感自检：(\d+)\s*项\s*P0\s*问题$/, (_m, n) => `Craft audit: ${pluralEn(n, 'P0 issue')}`],
  [/^质感自检：(\d+)\s*项\s*P1\s*优化项$/, (_m, n) => `Craft audit: ${pluralEn(n, 'P1 suggestion')}`],
  [/^质感自检结果未发生变化（当前 P0:\s*(\d+)，P1:\s*(\d+)）。$/, (_m, p0, p1) => `Craft audit unchanged (P0: ${p0}, P1: ${p1}).`],
  [/^设计审查清单（当前页检测到\s*(\d+)\s*项\s*P0\s*质感问题）$/, (_m, n) => `Design Critique (${pluralEn(n, 'P0 craft issue')} on active screen)`],
  [/^覆盖前自动备份[（(]草图\s*·\s*(\d+)\s*元素[）)]$/, (_m, n) => `Auto-backup before overwrite (Sketch · ${pluralEn(n, 'element')})`],
  [/^覆盖前自动备份[（(](.+?)\s*·\s*并发改动[）)]$/, (_m, fp) => `Auto-backup before overwrite (${localizeBackupTargetName(fp)} · concurrent edit)`],
  [/^覆盖前自动备份[（(](.+?)[）)]$/, (_m, fp) => `Auto-backup before overwrite (${trSub(fp)})`],
  [/^AI 覆盖前自动备份[（(](.+?)\s*·\s*并发改动[）)]$/, (_m, fp) => `Auto-backup before AI overwrite (${localizeBackupTargetName(fp)} · concurrent edit)`],
  [/^删除页面前自动备份[（(](.+?)\s*·\s*并发改动[）)]$/, (_m, fp) => `Auto-backup before screen delete (${localizeBackupTargetName(fp)} · concurrent edit)`],
  [/^删除页面前自动备份[（(](.+?)[）)]$/, (_m, fp) => `Auto-backup before screen delete (${localizeBackupTargetName(fp)})`],
  [/^并发编辑自动备份[（(](.+?)[）)]$/, (_m, fp) => `Concurrent edit backup (${localizeBackupTargetName(fp)})`],
  [/^恢复历史版本前自动备份[（(](.+?)[）)]$/, (_m, fp) => `Auto-backup before version restore (${trSub(fp)})`],
  [/^恢复整组快照前自动备份[（(](.+?)[）)]$/, (_m, fp) => `Auto-backup before batch restore (${trSub(fp)})`],
  [/^创建分支前自动备份[（(](.+?)[）)]$/, (_m, fp) => `Auto-backup before branching (${trSub(fp)})`],
  [/^手动编辑前自动备份[（(](.+?)[）)]$/, (_m, fp) => `Auto-backup before manual edit (${trSub(fp)})`],
  [/^当前画布[（(](.+?)[）)]$/, (_m, x) => `Live Canvas (${trSub(x)})`],
  [/^当前画布中已移除页面「(.+?)」，点击右上角「找回此页面」即可完整找回。$/, (_m, fp) => `"${fp}" was removed from the live canvas. Click "Recover Screen" at top-right to restore it.`],
  [/^当前画布中已移除页面「(.+?)」（当前为只读权限，可浏览或对比此历史快照）。$/, (_m, fp) => `"${fp}" was removed from the live canvas (read-only mode: preview or compare this snapshot).`],
  [/^将当前画布基线切换至方案「(.+?)」$/, (_m, b) => `Switch live canvas baseline to branch "${trBranchName(b)}"`],
  [/^当前分支：(.+?)\s*·\s*点击打开版本树与快照（视觉对比、分支与回溯）$/, (_m, b) => `Active branch: ${trBranchName(b)} · Open Version History (visual diff, branches & rollback)`],
  [/^对比上一版「(.+?)」→「(.+?)」$/, (_m, a, b) => `Compare "${a}" → "${b}"`],
  [/^历史预览\s*·\s*(.+)$/, (_m, l) => `Snapshot Preview · ${localizeSystemVersionLabel(l, 'en')}`],
  [/^草图快照预览\s*·\s*(.+)$/, (_m, l) => `Sketch Snapshot · ${localizeSystemVersionLabel(l, 'en')}`],
  [/^里程碑快照\s*·\s*(.+)$/, (_m, l) => `Milestone · ${localizeSystemVersionLabel(l, 'en')}`],
  [/^可见文案与界面标签变化\s*\((\d+)\)$/, (_m, n) => `Visible Copy & Label Changes (${n})`],
  [/^(.+?)\s*·\s*修改$/, (_m, r) => `${trSub(r)} · Updated`],
  [/^文案「(.+?)」→「(.+?)」$/, (_m, a, b) => `Copy "${a}" → "${b}"`],
  [/^尺寸\s*(.+?)\s*→\s*(.+)$/, (_m, a, b) => `Size ${a} → ${b}`],
  [/^位移\s*\((.+)\)$/, (_m, d) => `Moved (${d})`],
  [/^新增：(.+)$/, (_m, x) => `Added: ${trSub(x)}`],
  [/^已移除：(.+)$/, (_m, x) => `Removed: ${trSub(x)}`],
  [/^新增\s*(\d+)\s*个$/, (_m, n) => `+${n} added`],
  [/^更新\s*(\d+)\s*个$/, (_m, n) => `${n} updated`],
  [/^移除\s*(\d+)\s*个$/, (_m, n) => `-${n} removed`],
  [/^(\d+)\s*→\s*(\d+)\s*处$/, (_m, a, b) => `${a} → ${b}`],
  [/^已消除\s*\[(.+?)\]\s*(.+)$/, (_m, sev, t) => `Resolved [${sev}] ${trSub(t)}`],
  [/^指标变化\s*\[(.+?)\]\s*(.+)$/, (_m, sev, t) => `Changed [${sev}] ${trSub(t)}`],
  [/^新增\s*\[(.+?)\]\s*(.+?)：(.+)$/, (_m, sev, t, msg) => `Added [${sev}] ${trSub(t)}: ${trSub(msg)}`],
  [/^基准 A：(.+)$/, (_m, s) => `Base A: ${s}`],
  [/^对比 B：(.+)$/, (_m, s) => `Compare B: ${s}`],
  [/^切换显示基准 A：(.+)$/, (_m, s) => `Show Base A: ${s}`],
  [/^切换显示对比 B：(.+)$/, (_m, s) => `Show Compare B: ${s}`],
  [/^复制基准源码\s*\((.+)\)$/, (_m, s) => `Copy Base A source (${s})`],
  [/^复制对比源码\s*\((.+)\)$/, (_m, s) => `Copy Compare B source (${s})`],

  // --- Notifications (greedy outer 「...」 spans so nested 「」 inside project/workspace titles never truncate) ---
  [/^(.+?)（公开评审）在「([\s\S]+)」中 @提到了你$/, (_m, author, proj) => `${author} (Public Review) mentioned you in "${proj}"`],
  [/^(.+?)\s*在「([\s\S]+)」中 @提到了你$/, (_m, author, proj) => `${author} mentioned you in "${proj}"`],
  [/^(.+?)\s*将你加入了空间「([\s\S]+)」$/, (_m, actor, ws) => `${actor} added you to workspace "${ws}"`],
  [/^你在「([\s\S]+)」的角色已调整为「([^「」]+)」$/, (_m, ws, role) => `Your role in "${ws}" was updated to "${trSub(role)}"`],
  [/^(.+?)\s*更新了你的空间权限角色。$/, (_m, actor) => `${actor} updated your workspace role.`],
  [/^(.+?)\s*已将空间「([\s\S]+)」的所有权转让给你$/, (_m, actor, ws) => `${actor} transferred ownership of "${ws}" to you`],
  [/^你的空间角色为「([^「」]+)」，可在右上角账户与空间管理中随时切换进入。$/, (_m, role) => `Your role is "${trSub(role)}". Switch workspaces anytime from the top-right Account menu.`],

  // --- API, Auth, Quota, Rate-Limit, CLI & SSRF Errors ---
  [/^已达到今日额度上限\s*\((\d+)\s*次\)$/, (_m, n) => `Daily run limit reached (${n} runs)`],
  [/^(?:请求|连通性测试|测试连接)过于频繁，请\s*(\d+)\s*秒后再试$/, (_m, s) => `Too many requests — please retry in ${s}s`],
  [/^单张图片不能超过\s*(\d+)MB$/, (_m, mb) => `Each image must be under ${mb}MB`],
  [/^文件「(.+?)」超过 1\.5MB 限制$/, (_m, name) => `File "${name}" exceeds the 1.5MB limit`],
  [/^批注内容不能超过\s*(\d+)\s*字$/, (_m, n) => `Comment cannot exceed ${n} characters`],
  [/^每个账号最多可创建\s*(\d+)\s*个工作空间$/, (_m, n) => `Each account can create up to ${n} workspaces`],
  [/^每个工作空间最多添加\s*(\d+)\s*个设计规范订阅$/, (_m, n) => `Each workspace supports up to ${n} design system subscriptions`],
  [/^单个空间最多保留\s*(\d+)\s*个有效邀请码，请先撤销旧邀请码$/, (_m, n) => `Maximum ${n} active invite codes per workspace — revoke an older code first`],
  [/^请先转让以下共享空间的所有权或移除其他成员后再注销账号：(.+)$/, (_m, list) => `Transfer ownership or remove other members from these shared workspaces before deleting your account: ${list.split(/[、，,]\s*/).map((w) => formatSystemWorkspaceDisplayName(w.trim(), 'en')).join(', ')}`],
  [/^当前角色为只读权限（查看者），无权(.+)$/, (_m, act) => `Read-only Viewer role cannot perform this action (${trSub(act)})`],
  [/^请先登录工作空间后再(.+)$/, (_m, act) => `Please sign in to a workspace first (${trSub(act)})`],
  [/^请先配置模型或启用本地 CLI 后再(.+)$/, (_m, act) => `Configure a cloud model or enable Local CLI first`],
  [/^已有任务正在运行，请等待完成后再(.+)$/, () => `An AI run is currently active — please wait for it to finish`],
  [/^(.+?)\s*尚未登录或本地授权已过期$/, (_m, cli) => `${trSub(cli)} is not signed in or its local session expired`],
  [/^(.+?)\s*尚未登录$/, (_m, cli) => `${trSub(cli)} is not signed in`],
  [/^API Key 认证失败（(.+?)\s*拒绝了当前密钥）$/, (_m, p) => `API key authentication failed (${trSub(p)} rejected the key)`],
  [/^模型「(.+?)」不存在或当前 Key 无权访问$/, (_m, m) => `Model "${m}" was not found or your key lacks access`],
  [/^当前模型「(.+?)」不支持图片输入$/, (_m, m) => `Active model "${m}" does not support image input`],
  [/^模型账户余额不足或配额耗尽（(.+?)）$/, (_m, p) => `Insufficient balance or quota exhausted (${trSub(p)})`],
  [/^上游模型服务暂时异常\s*\((.+)\)$/, (_m, code) => `Upstream model service temporarily unavailable (${code})`],
  [/^模型接口请求失败\s*\(HTTP\s*(\d+)\)$/, (_m, s) => `Model API request failed (HTTP ${s})`],
  [/^(?:保存|加载|更新|删除|创建|复制|导入|解析|网址解析|同步|批量同步|同步订阅|添加订阅|取消订阅|测试|请求|提交|换方向|复制设计规范|加载设计规范)失败\s*\((?:HTTP\s*)?(.+?)\)(?:[，,]\s*请检查网络或重新登录)?$/, (_m, code) => `Request failed (${code})`],
  [/^重连流中断：(.+?)｜请刷新页面或点击重试。$/, (_m, err) => `Stream interrupted: ${trSub(err)} — reload or click Retry.`],
  [/^重连流中断：(.+)$/, (_m, err) => `Stream interrupted: ${trSub(err)}`],
  [/^网络连接中断：(.+?)｜请检查服务或网络状态后点击重试。$/, (_m, err) => `Connection interrupted: ${trSub(err)} — check your network and click Retry.`],
  [/^网络连接中断：(.+)$/, (_m, err) => `Connection interrupted: ${trSub(err)}`],
  [/^重连进行中的任务失败\s*\(HTTP\s*(\d+)\)｜请点击重试继续生成。$/, (_m, s) => `Failed to reattach to running task (HTTP ${s}) — click Retry.`],
  [/^重连进行中的任务失败\s*\(HTTP\s*(\d+)\)$/, (_m, s) => `Failed to reattach to running task (HTTP ${s})`],
  [/^(.+?)｜请打开右上角「模型配置」切换至云端 API。$/, (_m, reason) => `${trSub(reason)} — open "Model Settings" at top-right to switch to a Cloud API.`],
  [/^请打开右上角「模型配置」检查\s*(.+?)\s*登录状态并(?:运行连通性测试|点击「测试连接」排查)。$/, (_m, p) => `Open "Model Settings" at top-right to check ${trSub(p)} sign-in status and click "Test Connection".`],

  // --- Additional Dynamic Interpolated Phrases Across Modals, Critique, Workspace & Version Studio ---
  [
    /^共\s*(\d+)\s*套规范。单击选用.*?(；已有原型的色彩与字体变量会实时生效)?。$/,
    (_m, n, live) =>
      `${pluralEn(n, 'design system')} available. Click to apply, filter by category or keyword, or expand via URL extract, file import, feed subscription, or AI chat${live ? '; color and typography tokens apply live to existing prototypes' : ''}.`,
  ],
  [/^其他页面[（(](\d+)\s*条[）)]$/, (_m, n) => `Other screens (${n})`],
  [
    /^(\d+)\s*页离线可跳转 HTML、React 组件(（含 AppRouter\.tsx）)?、DESIGN\.md 与 tokens\.css$/,
    (_m, n, router) =>
      `${pluralEn(n, 'offline navigable HTML screen')}, React components${router ? ' (incl. AppRouter.tsx)' : ''}, DESIGN.md & tokens.css`,
  ],
  [
    /^将全部\s*(\d+)\s*个页面打包为单个离线 HTML，直接双击即可交互演示与切换视图态$/,
    (_m, n) => `Bundle all ${pluralEn(n, 'screen')} into one offline HTML file — double-click to demo & switch view states`,
  ],
  [/^内联 tokens\.css 与离线导航脚本[（(](.+)[）)]$/, (_m, fp) => `Inlined tokens.css & offline navigation script (${fp})`],
  [/^全站\s*(\d+)\s*页$/, (_m, n) => `All ${pluralEn(n, 'screen')}`],
  [/^另有\s*(\d+)\s*项细节待优化$/, (_m, n) => `+${pluralEn(n, 'more craft suggestion')}`],
  [/^跳转至「(.+?)」并修正$/, (_m, s) => `Jump to "${s}" & Fix`],
  [/^跳转到\s+(.+)$/, (_m, fp) => `Jump to ${fp}`],
  [/^全部采纳并修改\s*\((\d+)\)$/, (_m, n) => `Apply & Fix All (${n})`],
  [/^全部\s*(\d+)\s*条意见已处理$/, (_m, n) => `All ${pluralEn(n, 'item')} resolved`],
  [/^待处理\s*\((\d+)\)$/, (_m, n) => `Open (${n})`],
  [/^清空已处理\s*\((\d+)\)$/, (_m, n) => `Clear Resolved (${n})`],
  [/^活跃登录会话\s*\((\d+)\)$/, (_m, n) => `Active Sessions (${n})`],
  [/^(\d+)\s*份样式表$/, (_m, n) => pluralEn(n, 'stylesheet')],
  [/^(\d+)\s*个 CSS 变量$/, (_m, n) => pluralEn(n, 'CSS variable')],
  [/^(?:正文)?对比度偏低\s*\((.+)\)$/, (_m, r) => `Low contrast (${r})`],
  [/^检测字体：(.+)$/, (_m, f) => `Detected fonts: ${f}`],
  [/^在线协作者\s*\((\d+)\)$/, (_m, n) => `Online Collaborators (${n})`],
  [/^页面与链接\s*\((\d+)\)$/, (_m, n) => `Screens & Links (${n})`],
  [/^当前仍有\s*(\d+)\s*个独立页面，可合并或精简为单页$/, (_m, n) => `${pluralEn(n, 'standalone screen')} remaining — merge or collapse to Single SPA`],
  [/^(\d+)\s*评$/, (_m, n) => `${n}c`],
  [/^检测到\s*(\d+)\s*处未创建(?:的跨页)?跳转$/, (_m, n) => `${pluralEn(n, 'broken screen link')} detected`],
  [
    /^页面架构已设为单页(?: SPA)?[，,]?\s*[（(]?当前仍有\s*(\d+)\s*(?:个独立页面|页).*?[）)]?$/,
    (_m, n) => `Architecture set to Single SPA (${pluralEn(n, 'screen')} still exist — merge or collapse in Screens & Links)`,
  ],
  [/^当前关联草图[（(](\d+)\s*屏[）)]：默认多页面流程$/, (_m, n) => `Linked wireframe (${pluralEn(n, 'screen')}): defaults to Multi-Page flow`],
  [/^版本树\s*\((\d+)\)$/, (_m, n) => `Version Tree (${n})`],
  [/^全部原型页面[（(]共\s*(\d+)\s*页[）)]$/, (_m, n) => `All Prototype Screens (${pluralEn(n, 'screen')})`],
  [/^里程碑\s*\((\d+)\)$/, (_m, n) => `Milestones (${n})`],
  [/^包含\s*(\d+)\s*个页面$/, (_m, n) => `Includes ${pluralEn(n, 'screen')}`],
  [/^主题明暗[（(]规范默认：?(.+?)[）)]$/, (_m, d) => `Theme Polarity (Default: ${trSub(d)})`],
  [/^当前显示：(.+)$/, (_m, s) => `Showing: ${trSub(s)}`],
  [/^新增\s*\((\d+)\)$/, (_m, n) => `Added (${n})`],
  [/^移除\s*\((\d+)\)$/, (_m, n) => `Removed (${n})`],
  [/^移动\s*\/\s*调整\s*\((\d+)\)$/, (_m, n) => `Moved / Edited (${n})`],
  [/^未变更\s*\((\d+)\)$/, (_m, n) => `Unchanged (${n})`],
  [/^位置、尺寸与文案调整\s*\((\d+)\)$/, (_m, n) => `Position, Size & Label Changes (${n})`],
  [/^新增草图元素\s*\((\d+)\)$/, (_m, n) => `Added Wireframe Elements (${n})`],
  [/^移除草图元素\s*\((\d+)\)$/, (_m, n) => `Removed Wireframe Elements (${n})`],
  [/^(\d+)\s*处$/, (_m, n) => pluralEn(n, 'change')],
  [/^基准 A\s*·\s*(.+)$/, (_m, r) => `Base A · ${trSub(r)}`],
  [/^对比 B\s*·\s*(.+)$/, (_m, r) => `Compare B · ${trSub(r)}`],
  [/^已自动备份\s*(\d+)\s*页改动$/, (_m, n) => `auto-backed up ${pluralEn(n, 'screen')}`],
  [/^已恢复整组快照(.*)（共\s*(\d+)\s*页(?:，(.+))?）$/, (_m, lbl, n, extra) => {
    const rawLbl = lbl ? lbl.trim().replace(/^[「"]|[」"]$/g, '') : '';
    const cleanLbl = rawLbl ? localizeSystemVersionLabel(rawLbl, 'en') : '';
    const extraEn = extra ? extra.split('，').map((x) => trSub(x.trim())).join(', ') : '';
    return `Restored batch snapshot${cleanLbl ? ` "${cleanLbl}"` : ''} (${pluralEn(n, 'screen')}${extraEn ? `, ${extraEn}` : ''})`;
  }],
  [/^(.+?)已更新完成$/, (_m, st) => `${trSub(st)} updated`],
  [/^展开「(.+?)」的\s*(\d+)\s*次(?:连续|过程)微调$/, (_m, name, n) => `Expand ${pluralEn(n, 'grouped edit')} under "${localizeSystemVersionLabel(name, 'en')}"`],
  [/^收起\s*(\d+)\s*次(?:连续|过程)微调$/, (_m, n) => `Collapse ${pluralEn(n, 'grouped edit')}`],
  [/^原型页面：(.+)$/, (_m, fp) => `Screen: ${fp}`],
  [/^查看\s+(.+)$/, (_m, x) => `View ${trSub(x)}`],
  [/^两个版本的(.+?)完全一致$/, (_m, k) => `${k === '结构清单' ? 'Wireframe structure' : 'Source code'} is identical between both snapshots`],
  [/^页面\s+(.+?)\s+不存在$/, (_m, fp) => `Screen ${fp} does not exist`],
  [/^无效的页面文件名[：:]\s*(.+)$/, (_m, fp) => `Invalid screen filename: ${fp}`],
  [/^文件名\s+(.+?)\s+已存在$/, (_m, fp) => `Filename ${fp} already exists`],
  [/^未找到 CSS 变量[：:]\s*(.+)$/, (_m, tok) => `CSS variable not found: ${tok}`],
  [/^未找到目标元素[：:]\s*(.+)$/, (_m, id) => `Target element not found: ${id}`],
  [/^单次最多导入\s*(\d+)\s*套规范，超出部分已截断$/, (_m, n) => `Imported up to ${n} systems per batch (excess truncated)`],
  [/^忽略格式异常的\s+(.+?)，已使用 CSS\/Markdown 内容组装规范$/, (_m, fn) => `Ignored malformed ${fn} and assembled system from CSS/Markdown`],
  [/^跳过(?:文件)?\s+(.+?)[：:]\s*(.+)$/, (_m, fn, r) => `Skipped ${fn}: ${trSub(r)}`],
  [/^订阅源(?:包含|共发现)\s*(\d+)\s*套规范(?:文件)?，已按上限同步前\s*(\d+)\s*套$/, (_m, tot, max) => `Feed contains ${tot} systems — synced first ${max} (limit)`],
  [/^有\s*(\d+)\s*个规范文件拉取失败已跳过$/, (_m, n) => `Skipped ${pluralEn(n, 'failed spec file')}`],
  [/^无法拉取(?:远程设计规范| GitHub Gist)\s*[（(]HTTP\s*(\d+)[）)]$/, (_m, s) => `Failed to fetch remote spec (HTTP ${s})`],
  [/^未在 GitHub 仓库\s+(.+?)\s+中发现可识别的设计规范文件.*$/, (_m, repo) => `No recognizable design system files found in GitHub repo ${repo}`],
  [/^已订阅该地址[（(](.+?)[）)]，.*$/, (_m, name) => `Already subscribed to this feed (${name})`],
  [/^无效的本地 CLI 模型名称[：:]「(.+?)」$/, (_m, m) => `Invalid Local CLI model ID: "${m}"`],
  [/^(.+?)\s*执行超时\s*[（(](\d+)s[）)]$/, (_m, cli, s) => `${trSub(cli)} timed out (${s}s)`],
  [/^未在系统 PATH 中找到\s+(.+?)\s+可执行文件$/, (_m, bin) => `Executable "${bin}" not found in system PATH`],
  [/^未检测到\s+(.+?)\s+可执行文件$/, (_m, cli) => `${trSub(cli)} executable not found`],
  [/^未检测到\s+(.+?)[（(]缺少\s+`(.+?)`\s*命令[）)]$/, (_m, lbl, bin) => `${trSub(lbl)} not detected (missing \`${bin}\` command)`],
  [/^请先在本机安装对应 CLI 并确保在 PATH 中可用，完成后在终端运行\s+`(.+?)`。$/, (_m, cmd) => `Install the CLI on your machine, ensure it is in PATH, and run \`${cmd}\` in your terminal.`],
  [/^请在终端运行\s+`(.+?)`\s+重新授权，然后返回重试。$/, (_m, cmd) => `Run \`${cmd}\` in your terminal to re-authenticate, then retry.`],
  [/^(.+?)\s*执行超时或网络连接异常$/, (_m, cli) => `${trSub(cli)} timed out or hit a network error`],
  [/^(.+?)\s*未能正常连接本地设计工具通道$/, (_m, cli) => `${trSub(cli)} failed to connect to the local design tool bridge`],
  [/^(.+?)\s*调用失败$/, (_m, cli) => `${trSub(cli)} invocation failed`],
  [/^目标地址返回的内容类型[（(](.+?)[）)]不是网页 HTML$/, (_m, ct) => `Target URL returned "${ct}" instead of an HTML webpage`],
  [/^目标网址访问失败[（(]HTTP\s*(\d+)[）)]，请确认页面可公开访问$/, (_m, s) => `Failed to access target URL (HTTP ${s}) — ensure the page is publicly accessible`],
  [/^请求(.+?)超时[（(]>(.+?)s[）)]，请检查网络或地址是否可访问$/, (_m, _l, s) => `Request timed out (>${s}s) — check your network or verify the URL is reachable`],
  [/^无法连接(.+?)[（(]网络请求失败(?:[：:](.+?))?[）)]，请检查网络连接或地址是否可访问$/, (_m, _l, d) => `Unable to connect${d ? ` (${trSub(d)})` : ''} — check your network or verify the URL`],
  [/^(.+?)域名解析到了本机或透明代理网关保留地址，已拦截（SSRF 防护）$/, () => `Hostname resolved to a loopback or reserved proxy address and was blocked (SSRF protection)`],
  [/^(.+?)(?:指向|域名解析到了)(?:受限的)?(.+?)，已拦截（SSRF 防护）$/, (_m, _l, r) => `URL resolved to a restricted network range (${trSub(r)}) and was blocked (SSRF protection)`],
  [/^受保护部署模式下不允许(.+?)指向(.+?)（SSRF 防护）$/, () => `Private or loopback endpoints are blocked in protected deployment mode (SSRF protection)`],
  [/^当前鉴权模式未开启多账号管理，无法执行(.+)$/, () => `Multi-user account mode is not enabled for this action`],
  [/^仅已登录的(?:团队|本地)账号(?:会话)?可执行(.+)$/, () => `Please sign in with a workspace account to perform this action`],
  [/^密码重置邮件发送失败[：:]\s*(.+)$/, (_m, e) => `Failed to send password reset email: ${trSub(e)}`],
  [/^(.+?)\s+的空间$/, (_m, u) => `${formatCollaboratorDisplayName(u, 'en')}'s Workspace`],
  [/^(\d+)\s*处片段$/, (_m, n) => pluralEn(n, 'snippet')],
  [/^正在流式输出\s*(.+)$/, (_m, sz) => `Streaming ${sz}`],
  [/^回收站\s*\((\d+)\)$/, (_m, n) => `Trash (${n})`],
  [/^全部状态\s*\((\d+)\)$/, (_m, n) => `All Statuses (${n})`],
  [/^(草稿|评审中|已定稿|归档)\s*\((\d+)\)$/, (_m, st, n) => `${trSub(st)} (${n})`],
  [/^已从回收站恢复「([\s\S]+)」$/, (_m, name) => `Restored "${name}" from Trash`],
  [/^已清空回收站[（(]共清理\s*(\d+)\s*个项目[）)]$/, (_m, n) => `Emptied Trash (${pluralEn(n, 'project')} purged)`],
  [/^已导入项目「([\s\S]+)」$/, (_m, name) => `Imported project "${name}"`],
  [/^不支持的 \.hidesign\.json 归档版本[：:]\s*(.+)$/, (_m, ver) => `Unsupported .hidesign.json archive format: ${ver}`],

  // --- Stage Proposals, Button-Triggered Prompts & Architecture Transitions ---
  [
    /^(?:立即)?(?:切至|切换到|前往)\s*[「"]?(1\s*想法|2\s*草图|3\s*原型|想法|草图|原型)[」"]?(?:\s*阶段)?(?:\s*(?:并|：|:|，|,)\s*|\s+)(.+)$/,
    (_m, st, act) => {
      const stageMap: Record<string, string> = {
        '1 想法': '1 Idea',
        '2 草图': '2 Sketch',
        '3 原型': '3 Prototype',
        '想法': 'Idea',
        '草图': 'Sketch',
        '原型': 'Prototype',
      };
      const stEn = stageMap[st.replace(/\s+/g, ' ').trim()] || trSub(st);
      const actClean = act.trim();
      const actEn = trSub(actClean);
      if (actEn !== actClean) return `Switch to ${stEn} & ${actEn}`;
      if (/^(?:绘制|生成|重绘|更新)(?:低保真)?线框(?:草图)?$/.test(actClean)) {
        return `Switch to ${stEn} & Draw Wireframe`;
      }
      if (/^(?:生成|构建)(?:可交互)?原型$/.test(actClean)) {
        return `Switch to ${stEn} & Build Prototype`;
      }
      if (/^同步(?:更新)?(?:可交互)?原型$/.test(actClean)) {
        return `Switch to ${stEn} & Sync Prototype`;
      }
      const modMatch = /^(?:更新|修改|优化|调整|新增|添加|补充)(.+)$/.exec(actClean);
      if (modMatch) {
        const obj = trSub(modMatch[1].trim());
        return obj !== modMatch[1].trim()
          ? `Switch to ${stEn} & Update ${obj}`
          : `Switch to ${stEn} (${actClean})`;
      }
      return `Switch to ${stEn}: ${actEn}`;
    },
  ],
  [
    /^(?:将(?:当前)?(?:\s*\d+\s*(?:个|页))?\s*多页(?:面)?(?:流程|原型|应用)?|把多页(?:面)?(?:流程|原型)?)合并为单页(?:\s*SPA|应用)?(?:[（(].*?[）)])?$/i,
    () => 'Consolidate multi-page flow into Single SPA',
  ],
  [
    /^合并(?:当前)?(?:\s*\d+\s*(?:个|页))?\s*多页(?:面)?(?:流程|原型|应用)?为单页(?:\s*SPA|应用)?$/i,
    () => 'Consolidate multi-page flow into Single SPA',
  ],
  [
    /^将(?:当前)?单页(?:\s*SPA|应用)?拆分为多页(?:面)?(?:流程|原型)?(?:[（(].*?[）)])?$/i,
    () => 'Split Single SPA into multi-page flow',
  ],
  [
    /^拆分(?:当前)?单页(?:\s*SPA|应用)?为多页(?:面)?(?:流程|原型)?$/i,
    () => 'Split Single SPA into multi-page flow',
  ],
  [
    /^按草图\s*[（(](\d+)\s*(?:屏|页|个?画框)[）)]\s*生成(?:可交互)?原型$/,
    (_m, n) => `Build interactive prototype from sketch (${pluralEn(n, 'screen')})`,
  ],
  [
    /^按草图\s*[（(](\d+)\s*个?元素[）)]\s*生成(?:可交互)?原型$/,
    (_m, n) => `Build interactive prototype from sketch (${pluralEn(n, 'element')})`,
  ],
  [
    /^按最新草图(?:\s*[（(](\d+)\s*(?:屏|页)[）)])?\s*同步更新(?:可交互)?原型$/,
    (_m, n) =>
      n
        ? `Sync prototype with latest sketch (${pluralEn(n, 'screen')})`
        : 'Sync prototype with latest sketch',
  ],
  [
    /^按最新草图\s*[（(](\d+)\s*个?元素[）)]\s*同步更新(?:可交互)?原型$/,
    (_m, n) => `Sync prototype from latest wireframe (${pluralEn(n, 'element')})`,
  ],
  [
    /^按最新想法与草图\s*[（(](\d+)\s*个?元素[）)]\s*同步更新(?:可交互)?原型$/,
    (_m, n) => `Sync prototype from latest Brief & wireframe (${pluralEn(n, 'element')})`,
  ],
  [
    /^按最新想法\s*[（(](.+?)[）)]\s*同步更新草图$/,
    (_m, ch) =>
      `Sync wireframe from updated Brief (${ch.split(/[、，,]\s*/).map((x) => trSub(x.trim())).join(', ')})`,
  ],
  [
    /^按最新想法\s*[（(](.+?)[）)]\s*同步更新(?:可交互)?原型$/,
    (_m, ch) =>
      `Sync prototype from updated Brief (${ch.split(/[、，,]\s*/).map((x) => trSub(x.trim())).join(', ')})`,
  ],
  [
    /^确认决策[：:]\s*(.+)$/,
    (_m, list) => `Confirmed selection: ${list.replace(/、/g, ', ')}`,
  ],
  [
    /^针对原型圈选区域进行局部修改[：:]\s*([\s\S]+)$/,
    (_m, note) => `Apply targeted changes to the annotated prototype region: ${note}`,
  ],
  [
    /^按「(.+?)」生成(?:低保真)?线框草图$/,
    (_m, cfg) => `Generate low-fidelity wireframe (${trSub(cfg)})`,
  ],
  [
    /^批量消化\s*(\d+)\s*条画布评审批注$/,
    (_m, n) => `Digest ${pluralEn(n, 'canvas review comment')}`,
  ],
  [
    /^自动填充新建页面「(.+?)」[（(](.+?)[）)]$/,
    (_m, title, fp) => `Auto-build new page "${title}" (${fp})`,
  ],
  [/^自动修复\s+(.+?)\s+运行时报错$/, (_m, fp) => `Auto-fix runtime error in ${fp}`],
  [
    /^为\s+(.+?)\s+补全原生业务态[（(](.+?)[）)]$/,
    (_m, fp, list) =>
      `Implement native view states for ${fp} (${list.split(/\s*\/\s*/).map((x) => trSub(x.trim())).join(' / ')})`,
  ],
  [
    /^将\s+(.+?)\s+中的跨页断链改为单页内交互[（(](.+?)[）)]$/,
    (_m, fp, list) => `Convert broken links in ${fp} to in-page interactions (${list})`,
  ],
  [
    /^按已选功能[（(](\d+)\s*项[）)]深化产品简报$/,
    (_m, n) => `Refine product brief around ${pluralEn(n, 'selected module')}`,
  ],
  [
    /^修正\s+(.+?)\s+的\s*(\d+)\s*项界面质感问题$/,
    (_m, fp, n) => `Fix ${pluralEn(n, 'UI craft issue')} in ${fp}`,
  ],
  [/^采纳审查建议[：:]\s*(.+)$/, (_m, t) => `Apply critique fix: ${trSub(t)}`],
  [
    /^采纳并修复全部\s*(\d+)\s*条设计审查意见$/,
    (_m, n) => `Apply & fix all ${pluralEn(n, 'design critique item')}`,
  ],
  [
    /^当前处于「?(.+?)」?阶段[，,]\s*(?:无法直接修改|需切至|需要切换到).*?[「"](.+?)[」"](?:阶段)?(?:执行|完成|操作).*$/,
    (_m, cur, tgt) => `Currently in ${trSub(cur)} — switch to ${trSub(tgt)} to run this update.`,
  ],

  // --- Anti-Slop Dynamic Findings ---
  [/^检测到紫\/靛蓝渐变[（(](.+?)[）)]，这是最典型的 AI 模板视觉特征。$/, (_m, hex) => `Detected purple/indigo gradient (${hex}), a classic AI-template cliché.`],
  [/^渐变中使用了 "(.+?)" 关键词，容易显得模板化。$/, (_m, kw) => `Gradient uses "${kw}" color keyword, giving a generic template look.`],
  [/^在(?:设计变量块外|行内样式中)直接硬编码了\s*(.+?)（Tailwind 默认 AI 紫\/靛蓝）。$/, (_m, hex) => `Hardcoded default AI indigo/purple (${hex}) outside design system tokens.`],
  [/^使用 Emoji[（(](.+?)[）)]充当界面图标$/, (_m, em) => `Emoji (${em}) used as UI icon`],
  [/^检测到常见编造指标「(.+?)」，缺乏真实业务依据。$/, (_m, m) => `Detected fabricated vanity metric "${m}".`],
  [/^检测到占位文案「(.+?)」，页面显得像未完工模板。$/, (_m, m) => `Detected placeholder copy "${m}".`],
  [/^检测到空洞宣传词「(.+?)」，容易产生浓重机器文案感。$/, (_m, m) => `Detected generic AI buzzword "${m}".`],
  [/^选择器\s*(.+?)\s*启用了 text-transform: uppercase，但未设置正向 letter-spacing。$/, (_m, sel) => `Selector ${sel} uses uppercase without positive letter-spacing.`],
  [/^中文主标题设置了西文紧凑行高 line-height:\s*(.+?)，多行换行时字形容易贴撞。$/, (_m, lh) => `CJK display heading uses tight Western line-height (${lh}), causing glyph collision.`],
  [/^中文标题\s*[（(]<(.+?)>[）)]\s*(?:使用|设置)了西文负字距(?:类|\s*letter-spacing:)?\s*(.+?)，汉字等宽方块容易显得拥挤。$/, (_m, tag, v) => `CJK heading (<${tag}>) uses negative tracking (${v}), cramping glyph spacing.`],
  [/^中文标题设置了负字距\s*(.+?)，汉字等宽方块容易显得拥挤。$/, (_m, v) => `CJK heading uses negative letter-spacing (${v}), cramping glyph spacing.`],
  [/^检测到\s*(.+?)，背景漂浮发光色块属于典型 AI 落地页装饰套路。$/, (_m, b) => `Detected ${b}; floating blurred glow blobs are a generic AI landing-page cliché.`],
  [/^在设计变量外发现了\s*(\d+)\s*种不同的硬编码色值，可能未遵循当前设计规范。$/, (_m, n) => `Found ${n} distinct hardcoded hex colors outside :root design tokens.`],
  [/^正文内联样式中出现\s*(\d+)\s*次 var\(--accent\)，会削弱主视觉焦点。$/, (_m, n) => `var(--accent) used ${n} times in inline styles, diluting visual hierarchy.`],

  // --- Extended Full-Stack URL Guard, Import, Vault, Mailer & Agent Runtime Diagnostics ---
  [
    /^提示：当前模型「(.+?)」不支持图片输入，已自动降级为纯文本与 DOM 结构上下文处理.*$/,
    (_m, m) =>
      `Note: Active model "${m}" does not support image input — automatically downgraded to text & DOM context (switch to a vision-capable model in "Model Settings" for multimodal input).`,
  ],
  [
    /^提示：上游模型「(.+?)」拒绝了图片输入，已自动降级为纯文本与 DOM 结构上下文重试。$/,
    (_m, m) =>
      `Note: Upstream model "${m}" rejected image input — automatically retried with text & DOM structure context.`,
  ],
  [
    /^部分工具调用因输出截断未完成[（(](.+?)[）)]$/,
    (_m, tools) => `Some tool calls were truncated before completion (${tools})`,
  ],
  [
    /^(.+?)｜请在右上角「模型配置」中切换云端 API 或启用本地 CLI 环境变量。$/,
    (_m, r) => `${trSub(r)} — open "Model Settings" at top-right to switch to a Cloud API or enable Local CLI.`,
  ],
  [/^请在终端运行\s+`(.+?)`\s+完成授权登录$/, (_m, cmd) => `Run \`${cmd}\` in your terminal to sign in`],
  [/^尚未登录\s+(.+)$/, (_m, cli) => `Not signed in to ${trSub(cli)}`],
  [/^请输入有效的(.+)$/, (_m, l) => `Please enter a valid ${trSub(l)}`],
  [/^(.+?)格式不正确，请填写完整的 http\(s\):\/\/ 地址$/, (_m, l) => `Invalid ${trSub(l)} format — enter a full http(s):// URL`],
  [/^(.+?)仅支持 http:\/\/ 或 https:\/\/ 协议$/, (_m, l) => `${trSub(l)} only supports http:// or https:// protocols`],
  [/^(.+?)不允许包含内嵌账号或密码凭据$/, (_m, l) => `${trSub(l)} must not contain embedded username or password credentials`],
  [/^(.+?)缺少有效主机名$/, (_m, l) => `${trSub(l)} is missing a valid hostname`],
  [/^(.+?)指向云元数据地址，已出于安全原因拦截（SSRF 防护）$/, () => `URL points to a cloud metadata endpoint and was blocked (SSRF protection)`],
  [/^受保护部署模式下不允许(.+?)使用单标签内网服务名（SSRF 防护）$/, () => `Single-label internal hostnames are blocked in protected deployment mode (SSRF protection)`],
  [/^(.+?)未通过安全校验$/, (_m, l) => `${trSub(l)} failed security validation`],
  [/^(.+?)重定向次数过多，已拦截（SSRF 防护）$/, () => `Too many redirects — request blocked (SSRF protection)`],
  [/^(.+?)返回了无效的重定向目标，已拦截（SSRF 防护）$/, () => `Invalid redirect target — request blocked (SSRF protection)`],
  [/^跳过无法拉取的引用文件\s+(.+)$/, (_m, ref) => `Skipped unreachable referenced file ${ref}`],
  [/^目录包含\s*(\d+)\s*个子目录，已按上限扫描前\s*(\d+)\s*个$/, (_m, tot, max) => `Directory contains ${tot} subdirectories — scanned first ${max} (limit)`],
  [/^跳过格式异常的 resolver 文件\s+(.+)$/, (_m, p) => `Skipped malformed resolver file ${p}`],
  [/^无头浏览器提前退出\s*\(code=(.+)\)$/, (_m, c) => `Headless browser exited prematurely (code=${c})`],
  [/^指定的历史版本快照不存在\s*\((.+)\)$/, (_m, id) => `Specified historical version snapshot does not exist (${id})`],
  [/^SMTP 连接超时\s*\((.+)\)$/, (_m, hp) => `SMTP connection timed out (${hp})`],
  [/^SMTP 错误\s*\((.+?)\):\s*(.+)$/, (_m, c, d) => `SMTP error (${c}): ${d}`],
  [/^SMTP 握手失败\s*\((.+?)\):\s*(.+)$/, (_m, c, d) => `SMTP handshake failed (${c}): ${d}`],
  [/^SMTP STARTTLS 握手超时\s*\((.+)\)$/, (_m, hp) => `SMTP STARTTLS handshake timed out (${hp})`],
  [/^SMTP 投递失败\s*\((.+?)\):\s*(.+)$/, (_m, c, d) => `SMTP delivery failed (${c}): ${d}`],
  [/^Resend 邮件发送失败\s*\((.+?)\):\s*(.+)$/, (_m, c, d) => `Resend email delivery failed (${c}): ${d}`],
  [
    /^无法使用旧密钥（或默认本地开发密钥）解密现有保险箱密文[（(](.+?)[）)]。如曾使用自定义旧密钥，请设置 HIDESIGN_OLD_ENCRYPTION_KEY。$/,
    (_m, d) =>
      `Unable to decrypt existing vault ciphertext with old key (${d}). Set HIDESIGN_OLD_ENCRYPTION_KEY if a custom key was previously used.`,
  ],

  // --- P1-B2 Dynamic Rules (Brand Assets, Flow Canvas, Direct Edit Structural Patches) ---
  [/^已上传品牌资产「(.+?)」$/, (_m, name) => `Uploaded brand asset "${name}"`],
  [/^每个工作空间最多保存\s*(\d+)\s*项品牌资产$/, (_m, n) => `Each workspace can store up to ${pluralEn(n, 'brand asset')}`],
  [/^配图\s*\((\d+)\)$/, (_m, n) => `Images (${n})`],
  [/^字体\s*\((\d+)\)$/, (_m, n) => `Fonts (${n})`],
  [/^资产库\s*\((\d+)\)$/, (_m, n) => `Assets (${n})`],
  [/^跳转连线\s*\((\d+)\)$/, (_m, n) => `Links (${n})`],
  [/^断链高亮\s*\((\d+)\)$/, (_m, n) => `Broken (${n})`],
  [/^(\d+)\s*处断链跳转$/, (_m, n) => `${pluralEn(n, 'broken navigation link')}`],
  [/^多页交互流画布\s*·\s*(\d+)\s*页$/, (_m, n) => `Flow Canvas · ${pluralEn(n, 'Screen')}`],
  [/^已多选\s*(\d+)\s*个元素\s*·\s*批量改样式$/, (_m, n) => `${pluralEn(n, 'element')} selected · Batch style edit`],
  [/^批量样式\s*\((\d+)\s*个元素\)$/, (_m, n) => `batch styles (${pluralEn(n, 'element')})`],
  [/^克隆元素\s*(<.+>|\(.+\)|[^\s]+)$/, (_m, tag) => `Duplicate ${tag}`],
  [/^同级前移\s*(<.+>|\(.+\)|[^\s]+)$/, (_m, tag) => `Move ${tag} earlier`],
  [/^同级后移\s*(<.+>|\(.+\)|[^\s]+)$/, (_m, tag) => `Move ${tag} later`],
  [/^流式同级换序\s*\((.+)\)$/, (_m, id) => `Reorder flow sibling (${id})`],
  [/^插入规范组件\s*\((.+)\)$/, (_m, c) => `Insert component (${trSub(c)})`],
  [/^拖入规范组件(?:\s*\((.+)\))?$/, (_m, c) => (c ? `Drop component (${trSub(c)})` : 'Drop component')],
  [/^应用品牌字体\s*\((.+)\)$/, (_m, f) => `Apply brand font (${f})`],
  [/^替换品牌图片\s*\((.+)\)$/, (_m, n) => `Replace brand image (${n})`],
  [/^插入品牌资产\s*\((.+)\)$/, (_m, n) => `Insert brand asset (${n})`],

  // --- P1-B3 Dynamic Rules (PATs & Live MCP Version Snapshots) ---
  [/^当前空间最多保留\s*(\d+)\s*个有效个人访问令牌$/, (_m, n) => `You can keep up to ${pluralEn(n, 'active Personal Access Token')} per workspace`],
  [/^个人访问令牌\s*·\s*MCP \/ API\s*\((\d+)\)$/, (_m, n) => `Personal Access Tokens · MCP / API (${n})`],
  [/^MCP 远程写回\s*\((.+)\)$/, (_m, fp) => `MCP remote sync (${fp})`],
  [/^MCP 节点修补\s*\((.+)\)$/, (_m, id) => `MCP element patch (${id})`],

  // --- Unified Design Resource Library Dynamic Rules ---
  [
    /^每个工作空间最多保存\s*(\d+)\s*项设计资源$/,
    (_m, n) => `Each workspace can store up to ${pluralEn(n, 'design resource')}`,
  ],
  [
    /^该资源正被\s*(\d+)\s*个项目引用，为防止历史页面与分享链接裂图，请改为标记「已废弃」$/,
    (_m, n) =>
      `This resource is referenced by ${pluralEn(n, 'project')}. Mark it as "Deprecated" instead to avoid breaking existing pages and share links.`,
  ],
  [
    /^订阅源标识\s*"(.+?)"\s*已被其他工作空间占用$/,
    (_m, slug) => `Feed slug "${slug}" is already in use by another workspace`,
  ],
  [/^资源库\s*\((\d+)\)$/, (_m, n) => `Resources (${n})`],
  [/^品牌套装\s*\((\d+)\)$/, (_m, n) => `Brand Kits (${n})`],
  [/^空间库\s*\((\d+)\)$/, (_m, n) => `Workspace (${n})`],
  [/^项目临时\s*\((\d+)\)$/, (_m, n) => `Project Temp (${n})`],
  [/^包含的空间资源\s*\((\d+)\)$/, (_m, n) => `Included Workspace Resources (${n})`],
  [/^(\d+)\s*项资源$/, (_m, n) => pluralEn(n, 'resource')],
  [/^(\d+)\s*项绑定资产$/, (_m, n) => pluralEn(n, 'bound asset')],
  [/^(\d+)\s*个项目引用$/, (_m, n) => `Used by ${pluralEn(n, 'project')}`],
  [/^汉字\s*(\d+)$/, (_m, n) => `${n} CJK`],
  [/^点击复制\s+(.+)$/, (_m, u) => `Click to copy ${u}`],
  [/^复制\s+(res:\/\/.+)$/, (_m, u) => `Copy ${u}`],
  [/^已复制资源路径\s+(.+)$/, (_m, u) => `Copied ${u}`],
  [/^已复制\s+(res:\/\/.+)$/, (_m, u) => `Copied ${u}`],
  [/^(\d+)\s*条(?:真实业务)?记录\s*·\s*(.+)$/, (_m, n, fmt) => `${pluralEn(n, 'record')} · ${fmt}`],
  [
    /^标准词\s*(\d+)\s*·\s*禁用替换\s*(\d+)$/,
    (_m, p, f) => `${p} preferred · ${f} forbidden`,
  ],
  [/^(\d+)\s*组 Excalidraw 线框模具$/, (_m, n) => pluralEn(n, 'Excalidraw wireframe stencil')],
  [/^(\d+)\s*屏(?:高保真)?页面模板$/, (_m, n) => `${n}-screen page template`],
  [/^生效阶段：(.+)$/, (_m, s) => `Effective stages: ${s}`],
  [/^(\d+)\s*条走查规则$/, (_m, n) => pluralEn(n, 'checklist rule')],
  [/^已入库设计资源「(.+?)」$/, (_m, n) => `Added resource "${n}"`],
  [/^已将「(.+?)」(?:转入|晋升收入)空间共享库$/, (_m, n) => `Moved "${n}" to shared Workspace Library`],
  [/^已更新设计资源「(.+?)」$/, (_m, n) => `Updated resource "${n}"`],
  [/^已保存品牌套装「(.+?)」$/, (_m, n) => `Saved Brand Kit "${n}"`],
  [/^已选用品牌套装「(.+?)」$/, (_m, n) => `Selected Brand Kit "${n}"`],
  [/^已为项目挂载品牌套装「(.+?)」$/, (_m, n) => `Mounted Brand Kit "${n}" to project`],
  [/^已从项目卸载\s+(.+)$/, (_m, u) => `Unmounted ${u} from project`],
  [/^已挂载资源\s+(.+)$/, (_m, u) => `Mounted ${u} to project`],
  [
    /^已同步\s*(\d+)\s*项新版设计资源（历史快照已锁定归档）$/,
    (_m, n) => `Synced ${pluralEn(n, 'updated resource')} (historical snapshots remain locked)`,
  ],
  [/^已插入线框模具「(.+?)」$/, (_m, n) => `Inserted wireframe stencil "${n}"`],
  [/^已将「(.+?)」设为项目(标题|正文)字体$/, (_m, n, role) => `Set "${n}" as project ${role === '标题' ? 'Display' : 'Body'} font`],
  [/^已将项目正文字体设为「(.+?)」$/, (_m, n) => `Set project Body font to "${n}"`],
  [/^替换为资源「(.+?)」$/, (_m, n) => `Replace with resource "${n}"`],
  [/^已替换图片为\s+(.+)$/, (_m, u) => `Replaced image with ${u}`],
  [/^已原地替换为\s+(.+)$/, (_m, u) => `Replaced image in place with ${u}`],
  [/^展开插入组件\s*\((.+)\)$/, (_m, n) => `Expand & insert component (${n})`],
  [/^插入设计资源\s*\((.+)\)$/, (_m, n) => `Insert design resource (${n})`],
  [/^拖入替换图片\s*\((.+)\)$/, (_m, n) => `Drop replace image (${n})`],
  [/^拖入设计资源\s*\((.+)\)$/, (_m, n) => `Drop design resource (${n})`],
  [
    /^已将组件「(.+?)」展开插入画布，可直接选中编辑内部文案与样式$/,
    (_m, n) => `Expanded component "${n}" onto canvas — select any inner element to edit directly`,
  ],
  [/^已插入「(.+?)」$/, (_m, n) => `Inserted "${n}"`],
  [
    /^已存入空间资源库（自动变量化\s*(\d+)\s*处色值）$/,
    (_m, n) => `Saved to Workspace Resource Library (${pluralEn(n, 'color')} tokenized)`,
  ],
  [/^应用字体\s+(.+)$/, (_m, n) => `Apply font ${n}`],
  [/^应用字体「(.+?)」至：$/, (_m, n) => `Apply font "${n}" to:`],

  // --- Broad Catch-All Suffix / Prefix Rules (MUST stay last so specific rules are never shadowed) ---
  [/^移除\s+(.+)$/, (_m, m) => `Remove ${trSub(m)}`],
  [/^(.+?)规范$/, (_m, p) => {
    const tp = trSub(p);
    return tp !== p ? `${tp} System` : `${p} System`;
  }],
];

const KEY_VALUE_PREFIXES: ReadonlyArray<[string, string]> = [
  ['规范：', 'System: '],
  ['套装：', 'Kit: '],
  ['当前模型：', 'Active model: '],
  ['主题：', 'Theme: '],
  ['适合：', 'Best for: '],
  ['创建者：', 'Author: '],
  ['空间：', 'Workspace: '],
  ['当前空间：', 'Current workspace: '],
  ['切换空间：', 'Switch Workspace: '],
  ['打开页面：', 'Open Screen: '],
  ['应用规范：', 'Apply System: '],
  ['推荐规范：', 'Suggested: '],
  ['项目名称：', 'Project: '],
  ['产品简报：', 'Brief: '],
  ['执行失败：', 'Execution failed: '],
  ['保存异常：', 'Save error: '],
  ['换方向失败：', 'Shuffle failed: '],
  ['JSON 解析失败：', 'JSON parse error: '],
  ['检测到原型脚本异常：', 'Prototype runtime error: '],
  ['页面导航失败: ', 'Navigation failed: '],
];

function translateCore(trimmed: string): string {
  const exact = activeExactCatalog[trimmed];
  if (exact !== undefined) return exact;

  // Match full-sentence regex rules BEFORE generic key-value prefixes so specific rules
  // like `主题：...（只读角色不可修改）` and `创建者：Name（角色）` are never shadowed.
  for (const [re, replacer] of ZH_TO_EN_PATTERNS) {
    const match = re.exec(trimmed);
    if (match) {
      return replacer(...match);
    }
  }

  for (const [zhPrefix, enPrefix] of KEY_VALUE_PREFIXES) {
    if (trimmed.startsWith(zhPrefix)) {
      const rest = trimmed.slice(zhPrefix.length).trim();
      return `${enPrefix}${translateUiText(rest, 'en')}`;
    }
  }

  // Compound string split on '｜', '；', ' · ', '\n' when at least one segment translates
  for (const [sep, outSep] of [
    ['｜', ' — '],
    ['；', '; '],
    [' · ', ' · '],
    ['\n', '\n'],
  ] as const) {
    if (trimmed.includes(sep)) {
      const parts = trimmed.split(sep);
      if (parts.length >= 2 && parts.length <= 8) {
        let anyChanged = false;
        const mapped = parts.map((p) => {
          const next = translateUiText(p, 'en');
          if (next !== p) anyChanged = true;
          return next;
        });
        if (anyChanged) {
          return mapped.join(outSep);
        }
      }
    }
  }

  // Compositional short Chinese design-system style/palette tag fallback (e.g. 亮黄点睛, 近黑深色, 低对比表面)
  const styleTagEn = translateChineseStyleTag(trimmed);
  if (styleTagEn) return styleTagEn;

  return trimmed;
}

const STYLE_TAG_MODIFIERS: ReadonlyArray<[string, string]> = [
  ['近黑', 'Near-Black'],
  ['纯黑', 'Pure Black'],
  ['曜黑', 'Obsidian'],
  ['碳黑', 'Carbon'],
  ['暖黑', 'Warm Black'],
  ['墨黑', 'Ink Black'],
  ['纯白', 'Pure White'],
  ['暖白', 'Warm White'],
  ['冷白', 'Crisp White'],
  ['米白', 'Ivory'],
  ['象牙白', 'Ivory'],
  ['暖纸', 'Warm Paper'],
  ['纸感', 'Paper'],
  ['冷灰', 'Cool Gray'],
  ['暖灰', 'Warm Gray'],
  ['中性灰', 'Neutral Gray'],
  ['深灰', 'Charcoal'],
  ['浅灰', 'Light Gray'],
  ['银灰', 'Silver Gray'],
  ['岩石灰', 'Slate'],
  ['亮黄', 'Bright Yellow'],
  ['明黄', 'Vivid Yellow'],
  ['柠檬黄', 'Lemon'],
  ['暖黄', 'Warm Yellow'],
  ['琥珀金', 'Amber'],
  ['琥珀', 'Amber'],
  ['流金', 'Gold'],
  ['金色', 'Gold'],
  ['亮橙', 'Bright Orange'],
  ['活力橙', 'Vibrant Orange'],
  ['珊瑚橙', 'Coral'],
  ['暖橙', 'Warm Orange'],
  ['橙红', 'Orange-Red'],
  ['朱红', 'Vermilion'],
  ['绯红', 'Crimson'],
  ['暗红', 'Deep Red'],
  ['亮红', 'Bright Red'],
  ['玫红', 'Rose'],
  ['洋红', 'Magenta'],
  ['粉紫', 'Pink-Violet'],
  ['柔粉', 'Soft Pink'],
  ['樱粉', 'Sakura Pink'],
  ['电光蓝', 'Electric Blue'],
  ['科技蓝', 'Tech Blue'],
  ['亮蓝', 'Bright Blue'],
  ['深蓝', 'Deep Blue'],
  ['藏蓝', 'Navy'],
  ['午夜蓝', 'Midnight Blue'],
  ['钴蓝', 'Cobalt'],
  ['冰蓝', 'Ice Blue'],
  ['天蓝', 'Sky Blue'],
  ['青蓝', 'Teal-Blue'],
  ['青绿', 'Teal'],
  ['亮青', 'Bright Cyan'],
  ['青色', 'Cyan'],
  ['荧光绿', 'Neon Green'],
  ['翡翠绿', 'Emerald'],
  ['森林绿', 'Forest Green'],
  ['薄荷绿', 'Mint'],
  ['鼠尾草绿', 'Sage'],
  ['橄榄绿', 'Olive'],
  ['亮绿', 'Bright Green'],
  ['电光紫', 'Electric Purple'],
  ['紫罗兰', 'Violet'],
  ['薰衣草紫', 'Lavender'],
  ['靛紫', 'Indigo'],
  ['深紫', 'Deep Purple'],
  ['大地色', 'Earth Tone'],
  ['赤陶', 'Terracotta'],
  ['焦糖', 'Caramel'],
  ['单色', 'Monochrome'],
  ['黑白', 'Monochrome'],
  ['双色', 'Duotone'],
  ['高饱和', 'Vibrant'],
  ['低饱和', 'Muted'],
  ['莫兰迪', 'Muted Pastel'],
  ['微差', 'Subtle'],
  ['柔和', 'Soft'],
  ['极简', 'Minimal'],
  ['克制', 'Restrained'],
  ['硬朗', 'Bold'],
  ['锐利', 'Sharp'],
  ['温润', 'Warm Soft'],
  ['通透', 'Airy'],
  ['冷峻', 'Crisp Cool'],
  ['深邃', 'Deep'],
  ['轻盈', 'Light Airy'],
  ['沉稳', 'Grounded'],
  ['精致', 'Refined'],
  ['现代', 'Modern'],
  ['先锋', 'Avant-Garde'],
  ['复古', 'Retro'],
  ['几何', 'Geometric'],
  ['结构', 'Structural'],
  ['科技', 'Tech'],
  ['工程', 'Engineering'],
  ['编辑', 'Editorial'],
  ['学术', 'Academic'],
  ['分层', 'Layered'],
  ['半透明', 'Translucent'],
  ['毛玻璃', 'Frosted'],
  ['细线', 'Hairline'],
  ['粗黑', 'Bold'],
  ['微', 'Subtle'],
  ['大', 'Large'],
  ['小', 'Small'],
  ['无', 'Zero'],
];

const STYLE_TAG_HEAD_NOUNS: ReadonlyArray<[string, string]> = [
  ['点睛色', 'Accent'],
  ['点睛', 'Accent'],
  ['强调色', 'Accent'],
  ['强调', 'Accent'],
  ['主色', 'Primary'],
  ['深色', 'Dark'],
  ['暗色', 'Dark'],
  ['暗黑', 'Dark'],
  ['浅色', 'Light'],
  ['亮色', 'Light'],
  ['底色', 'Canvas'],
  ['画布', 'Canvas'],
  ['表面', 'Surface'],
  ['层级', 'Layers'],
  ['圆角', 'Radius'],
  ['直角', 'Corners'],
  ['边框', 'Borders'],
  ['描边', 'Borders'],
  ['留白', 'Whitespace'],
  ['无衬线', 'Sans'],
  ['衬线', 'Serif'],
  ['等宽', 'Mono'],
  ['排版', 'Type'],
  ['网格', 'Grid'],
  ['栅格', 'Grid'],
  ['质感', 'Texture'],
  ['肌理', 'Texture'],
  ['玻璃态', 'Glass'],
  ['毛玻璃', 'Glass'],
];

function translateChineseStyleTag(raw: string): string | null {
  if (raw.length < 2 || raw.length > 8) return null;
  if (!/^[\u4e00-\u9fff]+$/.test(raw)) return null;

  const contrastMatch = /^(高|强|极高|低|弱|微|柔)对比(?:度)?(.*)$/.exec(raw);
  if (contrastMatch) {
    const level = /^(?:高|强|极高)$/.test(contrastMatch[1]) ? 'High' : 'Low';
    const tail = contrastMatch[2];
    if (!tail) return `${level} Contrast`;
    const tailEntry =
      STYLE_TAG_HEAD_NOUNS.find(([zh]) => zh === tail) ||
      ([
        ['卡片', 'Cards'],
        ['界面', 'UI'],
        ['文字', 'Text'],
        ['视觉', 'Visuals'],
      ] as const).find(([zh]) => zh === tail);
    if (tailEntry) return `${level}-Contrast ${tailEntry[1]}`;
  }

  for (const [zhHead, enHead] of STYLE_TAG_HEAD_NOUNS) {
    if (raw.endsWith(zhHead) && raw.length > zhHead.length) {
      const prefix = raw.slice(0, raw.length - zhHead.length);
      const mod = STYLE_TAG_MODIFIERS.find(([zhMod]) => zhMod === prefix);
      if (mod) {
        return `${mod[1]} ${enHead}`;
      }
    }
  }
  return null;
}

export function formatDesignSystemTag(tag: string, locale: UiLocale = 'zh'): string {
  if (locale !== 'en' || !tag) return tag;
  const trimmed = tag.trim();
  if (!trimmed) return tag;
  const exact = activeExactCatalog[trimmed];
  if (exact !== undefined) return exact;
  const styleTagEn = translateChineseStyleTag(trimmed);
  if (styleTagEn) return styleTagEn;
  return translateUiText(trimmed, 'en');
}

const BUILTIN_DS_DESCRIPTION_MAP: Readonly<Record<string, string>> = {
  '黑白高对比工程质感，单像素细边框与等宽数字排版。':
    'High-contrast monochrome engineering precision with 1px borders and tabular numerals.',
};

/**
 * Localizes built-in catalog descriptions and deterministic machine-generated
 * descriptions from website extraction / token import / duplication when `locale === 'en'`,
 * while keeping freeform user-authored descriptions 100% verbatim.
 */
export function localizeDesignSystemDescription(
  desc: string | undefined | null,
  locale: UiLocale = 'zh'
): string {
  const raw = typeof desc === 'string' ? desc : '';
  if (locale !== 'en' || !raw) return raw;
  const trimmed = raw.trim();
  if (!trimmed || !CJK_OR_FULLWIDTH_RE.test(trimmed)) return raw;

  const builtin = BUILTIN_DS_DESCRIPTION_MAP[trimmed];
  if (builtin !== undefined) return builtin;

  const exact = activeExactCatalog[trimmed];
  if (exact !== undefined) return exact;

  const extractedMatch =
    /^(?:基于真实浏览器渲染)?提炼自\s+(.+?)\s+的视觉规范[：:]\s*(.+?)、(.+?)与(.+?)[（(]主强调色\s*(.+?)[）)][。.]?$/.exec(
      trimmed
    );
  if (extractedMatch) {
    const [, host, pol, font, rad, hex] = extractedMatch;
    return `Extracted from ${host}: ${translateUiText(pol.trim(), 'en')}, ${translateUiText(font.trim(), 'en')} & ${translateUiText(rad.trim(), 'en')} (accent ${hex.trim()}).`;
  }

  const extractedShortMatch = /^提炼自\s+(.+?)\s+的视觉规范[。.]?$/.exec(trimmed);
  if (extractedShortMatch) {
    return `Visual design system extracted from ${extractedShortMatch[1].trim()}`;
  }

  const importedFallbackMatch = /^(.+?)[（(](深色|浅色)视觉设计规范[）)]$/.exec(trimmed);
  if (importedFallbackMatch) {
    const [, sysName, pol] = importedFallbackMatch;
    return `${sysName.trim()} (${pol === '深色' ? 'Dark' : 'Light'} visual design system)`;
  }

  const importedTokensMatch = /^从\s+Design\s+Tokens[（(](\d+)\s*项变量[）)]导入的视觉规范[。.]?$/.exec(
    trimmed
  );
  if (importedTokensMatch) {
    return `Visual design system imported from Design Tokens (${pluralEn(importedTokensMatch[1], 'variable')})`;
  }

  const derivedMatch = /^基于「(.+?)」派生的自定义视觉规范[。.]?$/.exec(trimmed);
  if (derivedMatch) {
    return `Custom visual design system derived from "${derivedMatch[1].trim()}"`;
  }

  const genericDsMatch = /^(.+?)\s+(视觉与组件设计规范|视觉设计规范)$/.exec(trimmed);
  if (genericDsMatch) {
    const [, sysName, suffix] = genericDsMatch;
    return suffix === '视觉与组件设计规范'
      ? `${sysName.trim()} visual & component design system`
      : `${sysName.trim()} visual design system`;
  }

  return raw;
}

const SYSTEM_COLLABORATOR_NAME_MAP: Readonly<Record<string, string>> = {
  '本地工作室': 'Local User',
  '本地用户': 'Local User',
  '已解锁工作区': 'Local User',
  '本地协作者': 'Local Collaborator',
  '本地访客': 'Local Guest',
  '我 (Owner)': 'Me (Owner)',
  '我': 'Me',
  '匿名用户': 'Guest',
  '匿名访客': 'Guest',
  '访客': 'Guest',
  '评审访客': 'Guest Reviewer',
  '协作成员': 'Collaborator',
  '协作者': 'Collaborator',
  '成员': 'Member',
  '未命名成员': 'Member',
  '未知成员': 'Member',
};

/**
 * Localizes system-generated default collaborator / guest / local session names
 * (e.g. `本地工作室` / `本地用户` -> `Local User`) when `locale === 'en'` while
 * preserving real custom user names (e.g. `林溪`, `Alex`) 100% verbatim.
 */
export function formatCollaboratorDisplayName(
  rawName: string | undefined | null,
  locale: UiLocale = 'zh'
): string {
  const raw = typeof rawName === 'string' ? rawName : '';
  if (locale !== 'en' || !raw) return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  const mapped = SYSTEM_COLLABORATOR_NAME_MAP[trimmed];
  if (mapped) return mapped;
  const localMatch = /^本地(用户|工作室|协作者|访客)\s*(#[0-9a-zA-Z_-]+|\d+)$/.exec(trimmed);
  if (localMatch) {
    const base =
      localMatch[1] === '协作者'
        ? 'Local Collaborator'
        : localMatch[1] === '访客'
          ? 'Local Guest'
          : 'Local User';
    return `${base} ${localMatch[2]}`;
  }
  const guestMatch = /^(?:匿名)?访客\s+([0-9a-zA-Z#_-]+)$/.exec(trimmed);
  if (guestMatch) {
    return `Guest ${guestMatch[1]}`;
  }
  return raw;
}

const SYSTEM_WORKSPACE_NAME_MAP: Readonly<Record<string, string>> = {
  'HiDesign 本地空间': 'HiDesign Local Studio',
  'HiDesign 团队空间': 'HiDesign Team Workspace',
  '默认空间': 'Default Workspace',
  '共享工作空间': 'Shared Workspace',
  '共享团队空间': 'Shared Team Workspace',
};

/**
 * Localizes deterministic system-generated workspace names (e.g. `HiDesign 本地空间`,
 * `HiDesign 团队空间`, `默认空间`, `Alex 的空间`) when `locale === 'en'` while keeping
 * user-named workspaces (`砚山设计组`, `Acme Studio`) 100% verbatim.
 */
export function formatSystemWorkspaceDisplayName(
  rawName: string | undefined | null,
  locale: UiLocale = 'zh'
): string {
  const raw = typeof rawName === 'string' ? rawName : '';
  if (locale !== 'en' || !raw) return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  const mapped = SYSTEM_WORKSPACE_NAME_MAP[trimmed];
  if (mapped) return mapped;
  const personalMatch = /^(.+?)\s+的空间$/.exec(trimmed);
  if (personalMatch) {
    return `${formatCollaboratorDisplayName(personalMatch[1].trim(), 'en')}'s Workspace`;
  }
  return raw;
}

function localizeBackupTargetName(rawTarget: string): string {
  const clean = rawTarget.trim();
  if (clean === '首页') return 'Home';
  if (clean === '草图') return 'Sketch';
  if (clean === '并发改动') return 'concurrent edit';
  const sketchElem = /^草图\s*·\s*(\d+)\s*元素$/.exec(clean);
  if (sketchElem) return `Sketch · ${pluralEn(sketchElem[1], 'element')}`;
  const conc = /^(.+?)\s*·\s*并发改动$/.exec(clean);
  if (conc) return `${localizeBackupTargetName(conc[1])} · concurrent edit`;
  return clean;
}

function localizeDirectEditPart(part: string): string {
  const clean = part.trim();
  const batchMatch = /^批量样式\s*\((\d+)\s*个元素\)$/.exec(clean);
  if (batchMatch) {
    return `batch styles (${pluralEn(batchMatch[1], 'element')})`;
  }
  const m = /^(文字|文本片段|链接地址|链接|占位提示|图片|样式)\s*\((.+)\)$/.exec(clean);
  if (!m) return clean;
  const kindMap: Record<string, string> = {
    '文字': 'text',
    '文本片段': 'text segments',
    '链接地址': 'href',
    '链接': 'link',
    '占位提示': 'placeholder',
    '图片': 'image',
    '样式': 'styles',
  };
  return `${kindMap[m[1]] || m[1]} (${m[2]})`;
}

const SYSTEM_VERSION_EXACT_MAP: Readonly<Record<string, string>> = {
  '撤销上一步修改': 'Undo previous edit',
  '重做修改': 'Redo edit',
  '线框草图': 'Wireframe sketch',
  '追加线框元素': 'Appended wireframe elements',
  '按草图生成可交互原型': 'Build interactive prototype from sketch',
  '按最新草图同步更新可交互原型': 'Sync prototype with latest sketch',
  '按最新想法与草图同步更新原型': 'Sync prototype with latest idea & sketch',
  '按最新想法直接更新原型': 'Sync prototype with latest idea',
  '跳过草图，按产品想法直接生成可交互原型': 'Build interactive prototype directly from idea',
  '跳过草图直接生成可交互原型': 'Build interactive prototype directly from idea',
  '恢复历史草图前自动备份': 'Auto-backup before restoring sketch',
  '创建分支前自动备份（草图）': 'Auto-backup before branching (Sketch)',
  '恢复前自动备份（草图 · 并发改动）': 'Auto-backup before restore (Sketch · concurrent edit)',
  'AI 覆盖前自动备份（草图 · 并发改动）': 'Auto-backup before AI overwrite (Sketch · concurrent edit)',
  '草图阶段里程碑': 'Sketch Milestone',
  '全站里程碑': 'Project Milestone',
  '里程碑快照': 'Milestone Snapshot',
  '更新页面': 'Updated screen',
  '未命名快照': 'Untitled Snapshot',
  '多页联动快照': 'Multi-Screen Batch',
  '将当前多页面流程合并为单页 SPA': 'Merge multi-page flow into single-page SPA',
  '将当前多页流程合并为单页 SPA': 'Merge multi-page flow into single-page SPA',
  '将当前单页 SPA 拆分为多页面流程': 'Split single-page SPA into multi-page flow',
  '执行设计规范与质感走查': 'Run design system & craft critique',
  '执行「1 想法」需求与功能边界走查': 'Run Stage 1 requirement & scope completeness review',
  '执行「2 草图」交互流转与状态覆盖走查': 'Run Stage 2 wireframe flow & state coverage review',
  '局部精修线框': 'Localized wireframe refinement',
};

const SYSTEM_VERSION_PATTERNS: readonly PatternRule[] = [
  [/^调整位移\s*\((.+)\)$/, (_m, id) => `Adjust position (${id})`],
  [/^修改文案\s*\((.+)\)$/, (_m, id) => `Edit text (${id})`],
  [/^还原文案\s*\((.+)\)$/, (_m, id) => `Revert text (${id})`],
  [/^重置元素\s*\((.+)\)$/, (_m, tag) => `Reset element (${tag})`],
  [/^移除元素\s*(<.+>|\(.+\)|[^\s]+)$/, (_m, tag) => `Remove element ${tag}`],
  [/^克隆元素\s*(<.+>|\(.+\)|[^\s]+)$/, (_m, tag) => `Duplicate ${tag}`],
  [/^同级前移\s*(<.+>|\(.+\)|[^\s]+)$/, (_m, tag) => `Move ${tag} earlier`],
  [/^同级后移\s*(<.+>|\(.+\)|[^\s]+)$/, (_m, tag) => `Move ${tag} later`],
  [/^流式同级换序\s*\((.+)\)$/, (_m, id) => `Reorder flow sibling (${id})`],
  [/^插入规范组件\s*\((.+)\)$/, (_m, c) => `Insert component (${translateUiText(c, 'en')})`],
  [/^拖入规范组件(?:\s*\((.+)\))?$/, (_m, c) => (c ? `Drop component (${translateUiText(c, 'en')})` : 'Drop component')],
  [/^应用品牌字体\s*\((.+)\)$/, (_m, f) => `Apply brand font (${f})`],
  [/^替换品牌图片\s*\((.+)\)$/, (_m, n) => `Replace brand image (${n})`],
  [/^插入品牌资产\s*\((.+)\)$/, (_m, n) => `Insert brand asset (${n})`],
  [
    /^直改(.+)$/,
    (_m, rest) => `Direct edit: ${rest.split(/\s*\+\s*/).map(localizeDirectEditPart).join(' + ')}`,
  ],
  [/^手写源码更新\s*\((.+)\)$/, (_m, fp) => `Manual HTML edit (${fp})`],
  [/^MCP 远程写回\s*\((.+)\)$/, (_m, fp) => `MCP remote sync (${fp})`],
  [/^MCP 节点修补\s*\((.+)\)$/, (_m, id) => `MCP element patch (${id})`],
  [/^手动编辑前自动备份[（(](.+?)[）)]$/, (_m, t) => `Auto-backup before manual edit (${localizeBackupTargetName(t)})`],
  [/^Auto-backup before manual edit \((首页|草图)\)$/, (_m, t) => `Auto-backup before manual edit (${localizeBackupTargetName(t)})`],
  [/^覆盖前自动备份[（(](.+?)[）)]$/, (_m, t) => `Auto-backup before overwrite (${localizeBackupTargetName(t)})`],
  [/^恢复前自动备份[（(](.+?)[）)]$/, (_m, t) => `Auto-backup before restore (${localizeBackupTargetName(t)})`],
  [/^AI 覆盖前自动备份[（(](.+?)[）)]$/, (_m, t) => `Auto-backup before AI overwrite (${localizeBackupTargetName(t)})`],
  [/^删除页面前自动备份[（(](.+?)[）)]$/, (_m, t) => `Auto-backup before screen delete (${localizeBackupTargetName(t)})`],
  [/^并发编辑自动备份[（(](.+?)[）)]$/, (_m, t) => `Concurrent edit backup (${localizeBackupTargetName(t)})`],
  [/^恢复历史版本前自动备份[（(](.+?)[）)]$/, (_m, t) => `Auto-backup before restoring version (${localizeBackupTargetName(t)})`],
  [/^恢复整组快照前自动备份[（(](.+?)[）)]$/, (_m, t) => `Auto-backup before restoring batch (${localizeBackupTargetName(t)})`],
  [/^创建分支前自动备份[（(](.+?)[）)]$/, (_m, t) => `Auto-backup before branching (${localizeBackupTargetName(t)})`],
  [/^草图快照\s*[（(](\d+)\s*个?元素[）)]$/, (_m, n) => `Wireframe snapshot (${pluralEn(n, 'element')})`],
  [/^绘制线框草图\s*[（(](\d+)\s*个?元素[）)]$/, (_m, n) => `Wireframe sketch (${pluralEn(n, 'element')})`],
  [/^追加线框元素\s*[（(]\+(\d+)(?:，共\s*(\d+)\s*个)?[）)]$/, (_m, a, tot) => tot ? `Appended wireframe elements (+${a}, ${tot} total)` : `Appended wireframe elements (+${a})`],
  [/^规整手绘线框[（(](\d+)\s*处笔迹[）)]$/, (_m, n) => `Tidied ${pluralEn(n, 'freehand stroke')}`],
  [/^局部精修线框[（(](.+?)[）)]$/, (m) => translateUiText(m, 'en')],
  [/^按最新想法\s*[（(](.+?)[）)]\s*同步更新(?:草图|(?:可交互)?原型)$/, (m) => translateUiText(m, 'en')],
  [/^从最新原型[（(](\d+)\s*个页面[）)]逆向同步.+$/, (m) => translateUiText(m, 'en')],
  [/^首帧自检发现\s*(\d+)\s*项.+$/, (m) => translateUiText(m, 'en')],
  [/^按「(.+?)」生成(?:低保真)?线框草图$/, (_m, cfg) => `Generate low-fidelity wireframe (${translateUiText(cfg, 'en')})`],
  [/^按草图\s*[（(](\d+)\s*(?:屏|页|个?画框)[）)]\s*生成(?:可交互)?原型$/, (_m, n) => `Build interactive prototype from sketch (${pluralEn(n, 'screen')})`],
  [/^按草图\s*[（(](\d+)\s*个?元素[）)]\s*生成(?:可交互)?原型$/, (_m, n) => `Build interactive prototype from sketch (${pluralEn(n, 'element')})`],
  [/^按最新草图(?:\s*[（(](\d+)\s*(?:屏|页)[）)])?\s*同步更新(?:可交互)?原型$/, (_m, n) => n ? `Sync prototype with latest sketch (${pluralEn(n, 'screen')})` : 'Sync prototype with latest sketch'],
  [/^按最新草图\s*[（(](\d+)\s*个?元素[）)]\s*同步更新(?:可交互)?原型$/, (_m, n) => `Sync prototype from latest wireframe (${pluralEn(n, 'element')})`],
  [/^按最新想法与草图\s*[（(](\d+)\s*个?元素[）)]\s*同步更新(?:可交互)?原型$/, (_m, n) => `Sync prototype from latest Brief & wireframe (${pluralEn(n, 'element')})`],
  [/^(?:空白初始页|新建空白页|新建页面)\s*[（(](.+?)[）)]$/, (_m, t) => `New page (${localizeBackupTargetName(t)})`],
  [/^自动填充新建页面「(.+?)」[（(](.+?)[）)]$/, (_m, t, fp) => `Auto-build new page "${t}" (${fp})`],
  [/^自动修复\s+(.+?)\s+运行时报错$/, (_m, fp) => `Auto-fix runtime error in ${fp}`],
  [/^复制自\s+(.+)$/, (_m, src) => `Duplicated from ${src}`],
  [/^多页联动[（(](\d+)\s*页[）)]$/, (_m, n) => `Multi-screen batch (${pluralEn(n, 'screen')})`],
  [/^多页联动快照[（(](\d+)\s*页[）)]$/, (_m, n) => `Multi-Screen Batch (${pluralEn(n, 'screen')})`],
  [/^全站里程碑快照[（(](\d+)\s*页[）)]$/, (_m, n) => `Project Milestone (${pluralEn(n, 'screen')})`],
  [/^快照\s+(\d{1,2}:\d{2}(?::\d{2})?)$/, (_m, hm) => `Snapshot ${hm}`],
  [/^里程碑\s+(\d{1,2}:\d{2}(?::\d{2})?)$/, (_m, hm) => `Milestone ${hm}`],
];

/**
 * Translates deterministic machine-generated version/snapshot/backup/direct-edit labels
 * when `locale === 'en'`, while keeping custom user-typed snapshot labels (even dictionary
 * words like `首页` or `保存配置`) 100% verbatim.
 */
export function localizeSystemVersionLabel(
  label: string | undefined | null,
  locale: UiLocale = 'zh'
): string {
  const raw = typeof label === 'string' ? label : '';
  if (locale !== 'en' || !raw) return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;

  const exact = SYSTEM_VERSION_EXACT_MAP[trimmed];
  if (exact) return exact;

  for (const [re, fn] of SYSTEM_VERSION_PATTERNS) {
    const m = re.exec(trimmed);
    if (m) return fn(...m);
  }

  // Handle forked snapshot suffix `BaseLabel（方案-xyz）` / `BaseLabel (Option-xyz)` or multi-screen `BaseLabel · ScreenTitle`
  const forkMatch = /^(.+?)\s*[（(]((方案|Option|branch)-[0-9a-zA-Z_-]+)[）)]$/.exec(trimmed);
  if (forkMatch) {
    const baseRaw = forkMatch[1].trim();
    const baseEn = localizeSystemVersionLabel(baseRaw, 'en');
    const branchRaw = forkMatch[2];
    const branchSuffix = branchRaw.replace(/^方案-/, 'Option-');
    if (baseEn !== baseRaw || branchSuffix !== branchRaw) {
      return `${baseEn} (${branchSuffix})`;
    }
  }

  if (trimmed.includes(' · ')) {
    const [left, ...rest] = trimmed.split(' · ');
    const leftEn = localizeSystemVersionLabel(left.trim(), 'en');
    if (leftEn !== left.trim()) {
      const rightRaw = rest.join(' · ').trim();
      const rightEn = rightRaw === '首页' ? 'Home' : rightRaw;
      return `${leftEn} · ${rightEn}`;
    }
  }

  return raw;
}

/**
 * Translates any HiDesign UI chrome, tooltip, badge, diff summary, or diagnostic message
 * to idiomatic Studio English when `locale === 'en'`.
 * Fast O(1) identity return when `locale === 'zh'` or when `raw` has no CJK/fullwidth chars.
 */
export function translateUiText(raw: string, locale: UiLocale = 'zh'): string {
  if (locale !== 'en' || !raw) return raw;
  if (!CJK_OR_FULLWIDTH_RE.test(raw)) return raw;

  const direct = activeExactCatalog[raw];
  if (direct !== undefined) return direct;

  const leading = raw.match(/^\s*/)?.[0] ?? '';
  const trailing = raw.match(/\s*$/)?.[0] ?? '';
  const trimmed = raw.slice(leading.length, raw.length - trailing.length);
  if (!trimmed) return raw;

  const translated = translateCore(trimmed);
  if (translated === trimmed) return raw;
  return `${leading}${translated}${trailing}`;
}

/**
 * Formats an in-app `NotificationRecord` directly from its structured fields (`type`, `actorName`,
 * `projectName`, `workspaceName`, `meta`) so titles/workspaces containing special quote characters
 * (`「`, `」`, `"`, parentheses) are localized deterministically without regex splitting or truncation.
 */
export function formatLocalizedNotification(
  ntf: Pick<
    NotificationRecord,
    'type' | 'title' | 'body' | 'actorName' | 'projectName' | 'workspaceName' | 'meta'
  >,
  locale: UiLocale = 'zh'
): { title: string; body: string } {
  const actor = (ntf.actorName || '').trim();
  const proj = (ntf.projectName || '').trim();
  const ws = (ntf.workspaceName || '').trim();
  const meta = ntf.meta;

  if (ntf.type === 'comment_mention' && actor && proj) {
    const isPublic =
      typeof meta?.isPublicShare === 'boolean'
        ? meta.isPublicShare
        : ntf.title.includes('（公开评审）') || ntf.title.includes('(Public Review)');
    const title =
      locale === 'en'
        ? isPublic
          ? `${actor} (Public Review) mentioned you in "${proj}"`
          : `${actor} mentioned you in "${proj}"`
        : isPublic
          ? `${actor}（公开评审）在「${proj}」中 @提到了你`
          : `${actor} 在「${proj}」中 @提到了你`;
    return { title, body: ntf.body };
  }

  if (ntf.type === 'member_added' && actor && ws) {
    const title =
      locale === 'en'
        ? `${actor} added you to workspace "${ws}"`
        : `${actor} 将你加入了空间「${ws}」`;
    const body =
      meta?.roleLabel
        ? locale === 'en'
          ? `Your role is "${translateUiText(meta.roleLabel, 'en')}". Switch workspaces anytime from the top-right Account menu.`
          : `你的空间角色为「${meta.roleLabel}」，可在右上角账户与空间管理中随时切换进入。`
        : translateUiText(ntf.body, locale);
    return { title, body };
  }

  if (ntf.type === 'role_changed' && ws) {
    if (meta?.subtype === 'ownership_transferred' && actor) {
      return {
        title:
          locale === 'en'
            ? `${actor} transferred ownership of "${ws}" to you`
            : `${actor} 已将空间「${ws}」的所有权转让给你`,
        body: translateUiText(ntf.body, locale),
      };
    }
    if (meta?.roleLabel) {
      return {
        title:
          locale === 'en'
            ? `Your role in "${ws}" was updated to "${translateUiText(meta.roleLabel, 'en')}"`
            : `你在「${ws}」的角色已调整为「${meta.roleLabel}」`,
        body:
          actor && locale === 'en'
            ? `${actor} updated your workspace role.`
            : translateUiText(ntf.body, locale),
      };
    }
  }

  return {
    title: translateUiText(ntf.title, locale),
    body: ntf.type === 'comment_mention' ? ntf.body : translateUiText(ntf.body, locale),
  };
}

export function formatCommentElementLabel(
  rawLabel: string | undefined | null,
  locale: UiLocale = 'zh'
): string {
  const trimmed = (rawLabel || '').trim();
  if (!trimmed) {
    return locale === 'en' ? 'Element' : '画布元素';
  }
  if (locale === 'en') {
    if (trimmed === '画布元素') return 'Element';
    if (trimmed === '整体页面') return 'Whole Screen';
    return trimmed;
  }
  if (trimmed === 'Element') return '画布元素';
  if (trimmed === 'Whole Screen') return '整体页面';
  return trimmed;
}
