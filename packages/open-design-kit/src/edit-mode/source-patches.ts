import type {
  ManualEditItemKey,
  ManualEditPatch,
  ManualEditPatchTargetMeta,
  ManualEditStyles,
} from './types';

export interface ManualEditPatchResult {
  ok: boolean;
  source: string;
  error?: string;
}

export interface DirectEditRuntimeOp {
  id: string;
  tag?: string;
  cls?: string;
  itemKey?: ManualEditItemKey;
  beforeText?: string;
  beforeSegments?: Record<string, string>;
  beforeStyles?: Record<string, string>;
  beforeAttrs?: Record<string, string>;
  text?: string;
  textSegments?: Record<string, string>;
  styles?: Record<string, string>;
  attrs?: Record<string, string>;
  outerHtml?: string;
  removed?: boolean;
}

const HOST_ATTR_NAMES = [
  'data-od-sandbox-shim',
  'data-od-comment-bridge',
  'data-od-edit-bridge',
  'data-od-comment-bridge-style',
  'data-od-edit-bridge-style',
  'data-od-edit-guides-layer',
  'data-od-runtime-edit-wrap',
  'data-od-direct-edits',
] as const;

function isHostElement(el: Element): boolean {
  for (const attr of HOST_ATTR_NAMES) {
    if (el.hasAttribute(attr)) return true;
  }
  return false;
}

export function applyManualEditPatch(source: string, patch: ManualEditPatch): ManualEditPatchResult {
  if (patch.kind === 'set-full-source') return { ok: true, source: patch.source };

  const shielded = shieldPrototypeScriptsForParse(source);
  const doc = parseSource(shielded.html);
  if (!doc) return { ok: false, source, error: '无法解析当前 HTML 源码。' };

  if (patch.kind === 'set-token') {
    const changed = setCssToken(doc, patch.token, patch.value);
    return changed
      ? { ok: true, source: restoreShieldedPrototypeScripts(serializeSource(doc, source), shielded.slots) }
      : { ok: false, source, error: `未找到 CSS 变量：${patch.token}` };
  }

  const opsMap = readRuntimeOpsMap(source);
  const el = findEditableElement(doc, patch.id);

  // Dynamic JS-rendered inner element (e.g. `od-dyn:od-el-12/0/1` inside `#rows` or `#libraryList`)
  if (!el) {
    if (
      patch.kind === 'reorder-sibling' ||
      patch.kind === 'duplicate-element' ||
      patch.kind === 'insert-html'
    ) {
      return {
        ok: false,
        source,
        error: '动态脚本渲染的节点暂不支持直接调整结构，请在代码或对话中修改。',
      };
    }
    if (!isValidDynamicTargetInDoc(doc, patch.id)) {
      return { ok: false, source, error: `未找到目标元素：${patch.id}` };
    }
    const dynApplied = applyPatchToRuntimeOpsMap(opsMap, patch, undefined);
    if (!dynApplied.ok) {
      return { ok: false, source, error: dynApplied.error };
    }
    syncRuntimeOpsScriptInDoc(doc, opsMap);
    return {
      ok: true,
      source: restoreShieldedPrototypeScripts(serializeSource(doc, source), shielded.slots),
    };
  }

  const staticFallbackMeta = captureStaticElementMeta(el);

  if (patch.kind === 'set-text') {
    if (!hasElementChildren(el) || hasOnlyBrElementChildren(el)) {
      setElementMultilineText(doc, el, patch.value);
    } else {
      const editableText = findSoleMeaningfulTextNode(el) ?? findSoleDirectTextNode(el);
      if (!editableText) {
        return {
          ok: false,
          source,
          error: '该元素包含嵌套子节点，请切换到「代码」视图编辑其结构。',
        };
      }
      replaceTextNodeValuePreservingSpace(editableText, patch.value);
    }
  } else if (patch.kind === 'set-text-segment') {
    const segRes = setElementDirectTextSegment(doc, el, patch.segmentIndex, patch.value);
    if (!segRes.ok) {
      return { ok: false, source, error: segRes.error };
    }
  } else if (patch.kind === 'set-link') {
    if (!hasElementChildren(el) || hasOnlyBrElementChildren(el)) {
      setElementMultilineText(doc, el, patch.text);
    } else {
      const editableText = findSoleMeaningfulTextNode(el) ?? findSoleDirectTextNode(el);
      const currentText = editableText
        ? (editableText.nodeValue ?? '').trim()
        : (el.textContent?.trim() ?? '');
      if (patch.text.trim() !== currentText) {
        if (!editableText) {
          return {
            ok: false,
            source,
            error: '该链接包含嵌套子节点，请切换到「代码」视图修改其文字。',
          };
        }
        replaceTextNodeValuePreservingSpace(editableText, patch.text);
      }
    }
    el.setAttribute('href', patch.href);
  } else if (patch.kind === 'set-image') {
    el.setAttribute('src', patch.src);
    el.setAttribute('alt', patch.alt);
  } else if (patch.kind === 'set-style') {
    setInlineStyles(el as HTMLElement, patch.styles);
  } else if (patch.kind === 'set-attributes') {
    setAttributes(el, patch.attributes);
  } else if (patch.kind === 'set-outer-html') {
    const replaced = replaceOuterHtml(doc, el, patch.html);
    if (!replaced.ok) {
      return {
        ok: false,
        source,
        error: 'error' in replaced ? replaced.error : '无法替换目标元素 HTML。',
      };
    }
  } else if (patch.kind === 'remove-element') {
    if (!el.parentElement) {
      return { ok: false, source, error: '无法移除根元素。' };
    }
    if (el.parentElement === doc.body && isLastRenderableBodyChild(doc, el)) {
      return { ok: false, source, error: '无法移除页面中最后一个可渲染元素。' };
    }
    el.remove();
    opsMap.delete(patch.id);
    pruneDynamicDescendants(opsMap, `od-dyn:${patch.id}/`);
  } else if (patch.kind === 'reorder-sibling') {
    const reordered = reorderEditableSibling(el, patch.direction, patch.steps ?? 1);
    if (!reordered.ok) {
      return { ok: false, source, error: reordered.error };
    }
  } else if (patch.kind === 'duplicate-element') {
    const duplicated = duplicateEditableElement(doc, el, patch.newId);
    if (!duplicated.ok) {
      return { ok: false, source, error: duplicated.error };
    }
  } else if (patch.kind === 'insert-html') {
    const inserted = insertEditableHtml(doc, el, patch.position, patch.html, patch.newId);
    if (!inserted.ok) {
      return { ok: false, source, error: inserted.error };
    }
  }

  // When the document contains prototype <script> logic (e.g. boot hydration like `paintTrack()`),
  // mirror non-structural static element edits into the runtime guard so boot scripts cannot clobber user edits.
  if (
    patch.kind !== 'remove-element' &&
    patch.kind !== 'reorder-sibling' &&
    patch.kind !== 'duplicate-element' &&
    patch.kind !== 'insert-html' &&
    patch.id !== '__body__' &&
    hasPrototypeScripts(doc)
  ) {
    applyPatchToRuntimeOpsMap(opsMap, patch, staticFallbackMeta);
  }

  if (opsMap.size > 0 || findRuntimeOpsScriptElement(doc)) {
    syncRuntimeOpsScriptInDoc(doc, opsMap);
  }

  return {
    ok: true,
    source: restoreShieldedPrototypeScripts(serializeSource(doc, source), shielded.slots),
  };
}

export function extractDirectEditRuntimeOps(source: string): DirectEditRuntimeOp[] {
  if (!source) return [];
  const match = source.match(
    /\/\*__OD_OPS_START__\*\/\s*var __OD_DIRECT_EDIT_OPS__\s*=\s*(\[[\s\S]*?\]);\s*\/\*__OD_OPS_END__\*\//
  );
  if (!match?.[1]) return [];
  try {
    const parsed = JSON.parse(match[1]);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DirectEditRuntimeOp =>
        Boolean(item && typeof item === 'object' && typeof item.id === 'string' && item.id)
    );
  } catch {
    return [];
  }
}

function readRuntimeOpsMap(source: string): Map<string, DirectEditRuntimeOp> {
  const map = new Map<string, DirectEditRuntimeOp>();
  for (const op of extractDirectEditRuntimeOps(source)) {
    map.set(op.id, {
      ...op,
      ...(op.beforeSegments ? { beforeSegments: { ...op.beforeSegments } } : {}),
      ...(op.beforeStyles ? { beforeStyles: { ...op.beforeStyles } } : {}),
      ...(op.beforeAttrs ? { beforeAttrs: { ...op.beforeAttrs } } : {}),
      ...(op.textSegments ? { textSegments: { ...op.textSegments } } : {}),
      ...(op.styles ? { styles: { ...op.styles } } : {}),
      ...(op.attrs ? { attrs: { ...op.attrs } } : {}),
    });
  }
  return map;
}

function isValidDynamicTargetInDoc(doc: Document, id: string): boolean {
  if (!id.startsWith('od-dyn:')) return false;
  const rest = id.slice('od-dyn:'.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0) return false;
  const anchorId = rest.slice(0, slashIdx);
  const relPath = rest.slice(slashIdx + 1);
  if (!relPath) return false;
  const parts = relPath.split('/');
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return false;
  }
  const anchorEl = anchorId === '__body__' ? doc.body : findEditableElement(doc, anchorId);
  return Boolean(anchorEl);
}

function parseKebabInlineStyleAttr(rawStyle: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawStyle) return out;
  for (const part of rawStyle.split(';')) {
    const colon = part.indexOf(':');
    if (colon <= 0) continue;
    const key = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

function captureStaticElementMeta(el: Element): ManualEditPatchTargetMeta {
  const tagName = (el.tagName || '').toLowerCase() || undefined;
  const rawClass = el.getAttribute('class') || '';
  const className = rawClass.trim() || undefined;
  const soleText = !hasElementChildren(el) || hasOnlyBrElementChildren(el)
    ? readMultilineElementText(el)
    : ((findSoleMeaningfulTextNode(el) ?? findSoleDirectTextNode(el))?.nodeValue ?? '').trim();
  const slots = readElementDirectTextSlots(el);
  const beforeSegments: Record<number, string> = {};
  let nonEmptySlotCount = 0;
  for (const slot of slots) {
    if (slot.text !== '') {
      beforeSegments[slot.slot] = slot.text;
      nonEmptySlotCount += 1;
    }
  }
  const beforeStyles = parseKebabInlineStyleAttr(el.getAttribute('style'));
  const beforeAttrs: Record<string, string> = {};
  for (const attrName of ['href', 'src', 'alt', 'placeholder'] as const) {
    const attrVal = el.getAttribute(attrName);
    if (attrVal !== null && attrVal !== '') {
      beforeAttrs[attrName] = attrVal;
    }
  }
  return {
    tagName,
    className,
    ...(soleText ? { beforeText: soleText } : {}),
    ...(nonEmptySlotCount >= 2 ? { beforeSegments } : {}),
    ...(Object.keys(beforeStyles).length > 0 ? { beforeStyles } : {}),
    ...(Object.keys(beforeAttrs).length > 0 ? { beforeAttrs } : {}),
  };
}

function pruneDynamicDescendants(opsMap: Map<string, DirectEditRuntimeOp>, prefix: string): void {
  for (const key of Array.from(opsMap.keys())) {
    if (key.startsWith(prefix)) {
      opsMap.delete(key);
    }
  }
}

function applyPatchToRuntimeOpsMap(
  opsMap: Map<string, DirectEditRuntimeOp>,
  patch: Exclude<ManualEditPatch, { kind: 'set-full-source' } | { kind: 'set-token' }>,
  fallbackMeta: ManualEditPatchTargetMeta | undefined
): { ok: true } | { ok: false; error: string } {
  const meta = patch.meta;
  const existing = opsMap.get(patch.id);
  const op: DirectEditRuntimeOp = existing ?? { id: patch.id };

  const tag = (meta?.tagName || op.tag || fallbackMeta?.tagName || '').trim().toLowerCase();
  if (tag) op.tag = tag;
  const cls = (meta?.className ?? op.cls ?? fallbackMeta?.className ?? '').trim();
  if (cls) op.cls = cls;
  if (meta?.itemKey && !op.itemKey) {
    op.itemKey = { ...meta.itemKey };
  }
  const candidateBeforeText = meta?.beforeText ?? fallbackMeta?.beforeText;
  if (op.beforeText === undefined && typeof candidateBeforeText === 'string' && candidateBeforeText.trim() !== '') {
    op.beforeText = candidateBeforeText.trim();
  }
  const candidateBeforeSegs = meta?.beforeSegments ?? fallbackMeta?.beforeSegments;
  if (!op.beforeSegments && candidateBeforeSegs && Object.keys(candidateBeforeSegs).length > 0) {
    const normalizedSegs: Record<string, string> = {};
    for (const [k, v] of Object.entries(candidateBeforeSegs)) {
      normalizedSegs[String(k)] = String(v);
    }
    op.beforeSegments = normalizedSegs;
  }
  const candidateBeforeStyles = meta?.beforeStyles ?? fallbackMeta?.beforeStyles;
  if (!op.beforeStyles && candidateBeforeStyles && Object.keys(candidateBeforeStyles).length > 0) {
    const normalizedStyles: Record<string, string> = {};
    for (const [k, v] of Object.entries(candidateBeforeStyles)) {
      const cssKey = camelToKebab(k).trim().toLowerCase();
      if (cssKey && typeof v === 'string' && v.trim() !== '') {
        normalizedStyles[cssKey] = v.trim();
      }
    }
    if (Object.keys(normalizedStyles).length > 0) {
      op.beforeStyles = normalizedStyles;
    }
  }
  const candidateBeforeAttrs = meta?.beforeAttrs ?? fallbackMeta?.beforeAttrs;
  if (!op.beforeAttrs && candidateBeforeAttrs && Object.keys(candidateBeforeAttrs).length > 0) {
    const normalizedAttrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(candidateBeforeAttrs)) {
      if (k && typeof v === 'string' && v !== '') {
        normalizedAttrs[k] = v;
      }
    }
    if (Object.keys(normalizedAttrs).length > 0) {
      op.beforeAttrs = normalizedAttrs;
    }
  }

  const setOrPruneAttr = (nextAttrs: Record<string, string>, attrName: string, rawVal: string) => {
    const cleanVal = rawVal.trim() === '' ? '' : rawVal;
    const initAttrVal = op.beforeAttrs?.[attrName] ?? '';
    if (cleanVal === initAttrVal) {
      delete nextAttrs[attrName];
    } else {
      nextAttrs[attrName] = cleanVal;
    }
  };

  if (patch.kind === 'set-text') {
    if (op.beforeText !== undefined && patch.value === op.beforeText) {
      delete op.text;
    } else {
      op.text = patch.value;
    }
    delete op.textSegments;
    delete op.removed;
  } else if (patch.kind === 'set-text-segment') {
    if (!Number.isInteger(patch.segmentIndex) || patch.segmentIndex < 0) {
      return { ok: false, error: '无效的文本片段索引。' };
    }
    const segKey = String(patch.segmentIndex);
    const nextSegs = { ...(op.textSegments || {}) };
    if (op.beforeSegments?.[segKey] !== undefined && patch.value === op.beforeSegments[segKey]) {
      delete nextSegs[segKey];
    } else {
      nextSegs[segKey] = patch.value;
    }
    if (Object.keys(nextSegs).length > 0) op.textSegments = nextSegs;
    else delete op.textSegments;
    delete op.removed;
  } else if (patch.kind === 'set-link') {
    if (op.beforeText !== undefined && patch.text === op.beforeText) {
      delete op.text;
    } else {
      op.text = patch.text;
    }
    const nextAttrs: Record<string, string> = { ...(op.attrs || {}) };
    setOrPruneAttr(nextAttrs, 'href', patch.href);
    if (Object.keys(nextAttrs).length > 0) op.attrs = nextAttrs;
    else delete op.attrs;
    delete op.removed;
  } else if (patch.kind === 'set-image') {
    const nextAttrs: Record<string, string> = { ...(op.attrs || {}) };
    setOrPruneAttr(nextAttrs, 'src', patch.src);
    setOrPruneAttr(nextAttrs, 'alt', patch.alt);
    if (Object.keys(nextAttrs).length > 0) op.attrs = nextAttrs;
    else delete op.attrs;
    delete op.removed;
  } else if (patch.kind === 'set-style') {
    const nextStyles: Record<string, string> = { ...(op.styles || {}) };
    for (const [name, value] of Object.entries(patch.styles)) {
      const cssName = camelToKebab(name);
      const nextVal = typeof value === 'string' ? value.trim() : '';
      const initStyleVal = op.beforeStyles?.[cssName] ?? '';
      if (nextVal === initStyleVal) {
        delete nextStyles[cssName];
      } else {
        nextStyles[cssName] = nextVal;
      }
    }
    if (Object.keys(nextStyles).length > 0) op.styles = nextStyles;
    else delete op.styles;
    delete op.removed;
  } else if (patch.kind === 'set-attributes') {
    const protectedAttrs = new Set([
      'data-od-id',
      'data-od-edit',
      'data-od-label',
      'data-od-runtime-id',
      'data-od-source-path',
    ]);
    const nextAttrs: Record<string, string> = { ...(op.attrs || {}) };
    for (const [name, value] of Object.entries(patch.attributes)) {
      if (!isSafeAttributeName(name) || protectedAttrs.has(name) || name.toLowerCase() === 'data-od-comment-id') {
        continue;
      }
      setOrPruneAttr(nextAttrs, name, value);
    }
    if (Object.keys(nextAttrs).length > 0) op.attrs = nextAttrs;
    else delete op.attrs;
    delete op.removed;
  } else if (patch.kind === 'set-outer-html') {
    const trimmed = patch.html.trim();
    if (!trimmed) {
      return { ok: false, error: '替换的 HTML 必须且只能包含一个根元素。' };
    }
    op.outerHtml = trimmed;
    delete op.removed;
  } else if (patch.kind === 'remove-element') {
    op.removed = true;
    pruneDynamicDescendants(opsMap, `${patch.id}/`);
  }

  const hasActivePayload =
    op.text !== undefined ||
    Boolean(op.textSegments && Object.keys(op.textSegments).length > 0) ||
    Boolean(op.styles && Object.keys(op.styles).length > 0) ||
    Boolean(op.attrs && Object.keys(op.attrs).length > 0) ||
    Boolean(op.outerHtml) ||
    Boolean(op.removed);

  if (hasActivePayload) {
    opsMap.set(patch.id, op);
  } else {
    opsMap.delete(patch.id);
  }
  return { ok: true };
}

function hasPrototypeScripts(doc: Document): boolean {
  const scripts = doc.querySelectorAll('script');
  for (let i = 0; i < scripts.length; i += 1) {
    const s = scripts[i]!;
    if (
      s.hasAttribute('data-od-direct-edits') ||
      s.hasAttribute('data-od-sandbox-shim') ||
      s.hasAttribute('data-od-edit-bridge') ||
      s.hasAttribute('data-od-edit-keyboard-guard') ||
      s.getAttribute('id') === 'hidesign-direct-edits' ||
      s.getAttribute('id') === 'hidesign-offline-nav'
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function findRuntimeOpsScriptElement(doc: Document): Element | null {
  const scripts = doc.querySelectorAll('script');
  for (let i = 0; i < scripts.length; i += 1) {
    const s = scripts[i]!;
    if (s.hasAttribute('data-od-direct-edits') || s.getAttribute('id') === 'hidesign-direct-edits') {
      return s;
    }
  }
  return null;
}

function safeInlineJsonLine(value: DirectEditRuntimeOp): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Self-contained runtime override applier embedded into prototype HTML ONLY when dynamic
 * JS-rendered inner elements (`od-dyn:...`) or script-hydrated elements are edited.
 * Deliberately written without raw `<` or `>` characters so both browser `DOMParser` and
 * lightweight HTML tokenizers parse `<script id="hidesign-direct-edits">` cleanly.
 */
const DIRECT_EDIT_RUNTIME_ENGINE_JS = `(function(){
  var OPS = __OD_DIRECT_EDIT_OPS__;
  var hostAttrs = ['data-od-sandbox-shim','data-od-comment-bridge','data-od-edit-bridge','data-od-comment-bridge-style','data-od-edit-bridge-style','data-od-edit-guides-layer','data-od-runtime-edit-wrap','data-od-direct-edits','data-hidesign-vdiff-ui'];
  var inertTags = { script: 1, style: 1, template: 1, svg: 1, noscript: 1 };
  var literalWsTags = { pre: 1, code: 1, textarea: 1 };
  var bootStateByStaticId = {};
  var boundElByOpId = {};
  var stampedInPass = {};
  var bootWindow = true;
  var applying = false;
  var observer = null;
  function markUserInteracted(){ bootWindow = false; }
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('pointerdown', markUserInteracted, true);
    document.addEventListener('keydown', markUserInteracted, true);
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('load', function(){ setTimeout(function(){ bootWindow = false; }, 160); }, { once: true });
  }
  function isHost(el){
    if (!el || !el.hasAttribute) return false;
    for (var i = 0, n = hostAttrs.length; i !== n; i++) {
      if (el.hasAttribute(hostAttrs[i])) return true;
    }
    return false;
  }
  function isHostOrEditingTarget(node){
    var cur = node && node.nodeType === 1 ? node : (node ? node.parentElement : null);
    while (cur) {
      if (isHost(cur)) return true;
      if (cur.getAttribute && cur.getAttribute('data-od-editing') === 'true') return true;
      cur = cur.parentElement;
    }
    return false;
  }
  function hasRelevantMutation(records){
    if (!records || !records.length) return true;
    for (var i = 0, n = records.length; i !== n; i++) {
      var rec = records[i];
      if (!rec || !isHostOrEditingTarget(rec.target)) return true;
    }
    return false;
  }
  function escSel(v){
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(v);
    return String(v).replace(/"/g, '\\\\"');
  }
  function getStaticId(el){
    if (!el || !el.getAttribute) return '';
    var id = el.getAttribute('data-od-id') || '';
    if (!id || id.indexOf('od-dyn-') === 0 || id.indexOf('path-') === 0) return '';
    return id;
  }
  function stampAnchor(anchorEl, anchorId){
    if (!anchorEl || !anchorEl.children) return;
    if (stampedInPass[anchorId]) return;
    stampedInPass[anchorId] = 1;
    function walk(parent, prefix){
      var kids = parent.children;
      if (!kids) return;
      var usedPaths = {};
      var hasFreshUnstamped = false;
      for (var u = 0, un = kids.length; u !== un; u++) {
        var uc = kids[u];
        if (!uc || isHost(uc)) continue;
        var ut = uc.tagName ? uc.tagName.toLowerCase() : '';
        if (ut === 'script' || ut === 'style' || ut === 'template' || ut === 'noscript') continue;
        var exPath = uc.getAttribute ? uc.getAttribute('data-od-source-path') : '';
        if (exPath) usedPaths[exPath] = 1;
        else if (!getStaticId(uc)) hasFreshUnstamped = true;
      }
      if (hasFreshUnstamped) parent.__odRemovedOps = {};
      var dynIdx = 0;
      for (var i = 0, n = kids.length; i !== n; i++) {
        var c = kids[i];
        if (!c || isHost(c)) continue;
        var t = c.tagName ? c.tagName.toLowerCase() : '';
        if (t === 'script' || t === 'style' || t === 'template' || t === 'noscript') continue;
        var curIdx = dynIdx;
        dynIdx = dynIdx + 1;
        var sid = getStaticId(c);
        if (sid) {
          if (t !== 'svg') stampAnchor(c, sid);
          continue;
        }
        var existingSp = c.getAttribute('data-od-source-path');
        if (!existingSp) {
          var candPid = prefix + '/' + curIdx;
          while (usedPaths[candPid]) {
            curIdx = dynIdx;
            dynIdx = dynIdx + 1;
            candPid = prefix + '/' + curIdx;
          }
          c.setAttribute('data-od-source-path', candPid);
          usedPaths[candPid] = 1;
          existingSp = candPid;
        }
        if (t !== 'svg') walk(c, existingSp);
      }
    }
    walk(anchorEl, 'od-dyn:' + anchorId);
  }
  function onlyBrChildren(el){
    if (!el || !el.children || el.children.length === 0) return false;
    var count = 0;
    for (var i = 0, n = el.children.length; i !== n; i++) {
      var c = el.children[i];
      if (!c || isHost(c)) continue;
      var ct = c.tagName ? c.tagName.toLowerCase() : '';
      if (ct !== 'br') return false;
      count = count + 1;
    }
    return count !== 0;
  }
  function findSoleText(el){
    var found = null;
    var ambig = false;
    function visit(node){
      if (ambig || !node || !node.childNodes) return;
      for (var i = 0, n = node.childNodes.length; i !== n && !ambig; i++) {
        var ch = node.childNodes[i];
        if (!ch) continue;
        if (ch.nodeType === 3) {
          var pt = ch.parentElement && ch.parentElement.tagName ? ch.parentElement.tagName.toLowerCase() : '';
          if (!inertTags[pt] && String(ch.nodeValue || '').trim() !== '') {
            if (found) { ambig = true; return; }
            found = ch;
          }
        } else if (ch.nodeType === 1 && !isHost(ch)) {
          var ct = ch.tagName ? ch.tagName.toLowerCase() : '';
          if (!inertTags[ct]) visit(ch);
        }
      }
    }
    visit(el);
    if (!ambig && found) return found;
    if (!el || !el.childNodes) return null;
    var direct = null;
    for (var j = 0, m = el.childNodes.length; j !== m; j++) {
      var d = el.childNodes[j];
      if (!d || d.nodeType !== 3) continue;
      if (String(d.nodeValue || '').trim() !== '') {
        if (direct) return null;
        direct = d;
      }
    }
    return direct;
  }
  function readTextForEl(el){
    if (!el) return '';
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (literalWsTags[tag]) return String(el.textContent || '').replace(/\\r\\n?/g, '\\n');
    if (!el.children || el.children.length === 0) return String(el.textContent || '').replace(/\\r\\n?/g, '\\n').trim();
    if (onlyBrChildren(el)) {
      var parts = [];
      for (var i = 0, n = el.childNodes.length; i !== n; i++) {
        var c = el.childNodes[i];
        if (!c) continue;
        if (c.nodeType === 3) parts.push(String(c.nodeValue || '').trim());
        else if (c.nodeType === 1 && c.tagName && c.tagName.toLowerCase() === 'br') parts.push('\\n');
      }
      return parts.join('').replace(/\\n+/g, function(m){ return m; }).trim();
    }
    var tNode = findSoleText(el);
    if (tNode) return String(tNode.nodeValue || '').trim();
    return String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 180);
  }
  function writeTextToEl(el, rawVal){
    if (!el) return;
    var val = String(rawVal == null ? '' : rawVal).replace(/\\r\\n?/g, '\\n');
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (!el.children || el.children.length === 0 || onlyBrChildren(el)) {
      if (val.indexOf('\\n') === -1 || literalWsTags[tag] || !document.createElement) {
        el.textContent = val;
        return;
      }
      el.textContent = '';
      var lines = val.split('\\n');
      for (var i = 0, n = lines.length; i !== n; i++) {
        if (i !== 0) el.appendChild(document.createElement('br'));
        if (lines[i].length !== 0) el.appendChild(makeTextSafe(lines[i]));
      }
      return;
    }
    var tNode = findSoleText(el);
    if (tNode) {
      var raw = String(tNode.nodeValue || '');
      var clean = val.replace(/\\n/g, ' ');
      if (!clean) { tNode.nodeValue = ''; return; }
      var lead = /^\\s/.test(raw) && tNode.previousSibling ? ' ' : '';
      var trail = /\\s$/.test(raw) && tNode.nextSibling ? ' ' : '';
      tNode.nodeValue = lead + clean + trail;
    }
  }
  function collectDirectSlot(el, slotIdx){
    var nodes = [];
    var anchors = [];
    var curSlot = 0;
    var cNodes = el && el.childNodes ? el.childNodes : [];
    for (var i = 0, n = cNodes.length; i !== n; i++) {
      var ch = cNodes[i];
      if (!ch) continue;
      if (ch.nodeType === 1) {
        if (isHost(ch)) continue;
        var ct = ch.tagName ? ch.tagName.toLowerCase() : '';
        if (ct !== 'br') {
          anchors.push(ch);
          curSlot = curSlot + 1;
          continue;
        }
      }
      if (curSlot === slotIdx) nodes.push(ch);
    }
    return { nodes: nodes, anchors: anchors };
  }
  function readDirectSlotText(el, slotIdx){
    var info = collectDirectSlot(el, slotIdx);
    var raw = '';
    for (var i = 0, n = info.nodes.length; i !== n; i++) {
      var nd = info.nodes[i];
      if (nd.nodeType === 3) raw += String(nd.nodeValue || '');
      else raw += '\\n';
    }
    return raw.replace(/[ \\t]+/g, ' ').trim();
  }
  function removeNodeSafe(parent, node){
    if (!parent || !node) return;
    if (typeof parent.removeChild === 'function') { parent.removeChild(node); return; }
    if (typeof node.remove === 'function') { node.remove(); return; }
    if (parent.childNodes && Array.isArray(parent.childNodes)) {
      var idx = parent.childNodes.indexOf(node);
      if (idx !== -1) parent.childNodes.splice(idx, 1);
      node.parentElement = null;
    }
  }
  function insertBeforeSafe(parent, newNode, refNode){
    if (!parent || !newNode) return;
    if (!refNode) { parent.appendChild(newNode); return; }
    if (typeof parent.insertBefore === 'function') { parent.insertBefore(newNode, refNode); return; }
    if (parent.childNodes && Array.isArray(parent.childNodes)) {
      var idx = parent.childNodes.indexOf(refNode);
      newNode.parentElement = parent;
      if (idx !== -1) parent.childNodes.splice(idx, 0, newNode);
      else parent.childNodes.push(newNode);
      return;
    }
    parent.appendChild(newNode);
  }
  function makeTextSafe(str){
    if (document.createTextNode) return document.createTextNode(str);
    var holder = document.createElement('span');
    holder.textContent = str;
    return holder.childNodes && holder.childNodes[0] ? holder.childNodes[0] : holder;
  }
  function writeDirectSlotText(el, slotIdx, nextVal){
    var info = collectDirectSlot(el, slotIdx);
    var raw = '';
    for (var i = 0, n = info.nodes.length; i !== n; i++) {
      var nd = info.nodes[i];
      if (nd.nodeType === 3) raw += String(nd.nodeValue || '');
    }
    var valStr = String(nextVal == null ? '' : nextVal).replace(/\\r\\n?/g, '\\n');
    var hasLead = slotIdx !== 0 && ((raw.length !== 0 && /^\\s/.test(raw)) || /^[ \\t]/.test(valStr));
    var refAnchor = info.anchors[slotIdx] || null;
    var hasTrail = Boolean(refAnchor) && ((raw.length !== 0 && /\\s$/.test(raw)) || /[ \\t]$/.test(valStr));
    for (var r = 0, rn = info.nodes.length; r !== rn; r++) {
      removeNodeSafe(el, info.nodes[r]);
    }
    var clean = valStr.replace(/^\\n+|\\n+$/g, '');
    if (!clean.trim()) return;
    var lines = clean.split('\\n');
    for (var l = 0, ln = lines.length; l !== ln; l++) {
      if (l !== 0 && document.createElement) {
        insertBeforeSafe(el, document.createElement('br'), refAnchor);
      }
      var pref = (l === 0 && hasLead) ? ' ' : '';
      var suff = (l === ln - 1 && hasTrail) ? ' ' : '';
      var s = pref + lines[l].trim() + suff;
      if (s.length !== 0) insertBeforeSafe(el, makeTextSafe(s), refAnchor);
    }
  }
  function walkRelIndices(root, indices){
    var cur = root;
    for (var i = 0, n = indices.length; i !== n; i++) {
      if (!cur || !cur.children) return null;
      var nonHost = [];
      for (var k = 0, kn = cur.children.length; k !== kn; k++) {
        var c = cur.children[k];
        if (!c || isHost(c)) continue;
        var ct = c.tagName ? c.tagName.toLowerCase() : '';
        if (ct === 'script' || ct === 'style' || ct === 'template' || ct === 'noscript') continue;
        nonHost.push(c);
      }
      cur = nonHost[indices[i]] || null;
    }
    return cur;
  }
  function primaryClassOf(cls){
    if (!cls) return '';
    var parts = String(cls).trim().split(/\\s+/);
    return parts[0] || '';
  }
  function hasClassToken(el, token){
    if (!token) return true;
    if (!el) return false;
    if (el.classList && el.classList.contains) return el.classList.contains(token);
    var raw = ' ' + String(el.className || '') + ' ';
    return raw.indexOf(' ' + token + ' ') !== -1;
  }
  function isEditingActiveOn(el){
    if (!el || !el.hasAttribute) return false;
    if (el.getAttribute('data-od-editing') === 'true') return true;
    if (el.querySelector && el.querySelector('[data-od-editing="true"]')) return true;
    return false;
  }
  function isInsideAnchor(anchorEl, node){
    var cur = node;
    while (cur) {
      if (cur === anchorEl) return true;
      cur = cur.parentElement || cur.parentNode || null;
    }
    return false;
  }
  function matchesItemKeyOn(el, itemKey){
    if (!itemKey || !itemKey.attr || !itemKey.value) return true;
    var depth = Math.max(0, Math.floor(Number(itemKey.depthUp) || 0));
    var anc = el;
    for (var d = 0; d !== depth && anc; d++) anc = anc.parentElement;
    return Boolean(anc && anc.getAttribute && anc.getAttribute(itemKey.attr) === itemKey.value);
  }
  function matchesDynamicContent(el, op){
    if (op.beforeSegments) {
      var bKeys = Object.keys(op.beforeSegments);
      if (bKeys.length !== 0) {
        for (var k = 0, kn = bKeys.length; k !== kn; k++) {
          var sk = bKeys[k];
          var curSeg = readDirectSlotText(el, Number(sk));
          var expBefore = op.beforeSegments[sk];
          var expAfter = op.textSegments && op.textSegments[sk] !== undefined ? op.textSegments[sk] : undefined;
          if (curSeg !== expBefore && (expAfter === undefined || curSeg !== expAfter)) return false;
        }
        return true;
      }
    }
    if (op.beforeText) {
      var curTxt = readTextForEl(el);
      return curTxt === op.beforeText || (op.text !== undefined && curTxt === op.text);
    }
    return true;
  }
  function isAlreadyRemovedInParent(el, opId){
    var p = el && (el.parentElement || el.parentNode);
    return Boolean(p && p.__odRemovedOps && p.__odRemovedOps[opId]);
  }
  function resolveDynamicEl(op, bootPass){
    var rest = op.id.slice('od-dyn:'.length);
    var slash = rest.indexOf('/');
    if (slash === -1 || slash === 0) return null;
    var anchorId = rest.slice(0, slash);
    var relStr = rest.slice(slash + 1);
    var anchorEl = anchorId === '__body__'
      ? document.body
      : document.querySelector('[data-od-id="' + escSel(anchorId) + '"]');
    if (!anchorEl) return null;
    stampAnchor(anchorEl, anchorId);
    if (!op.removed) {
      var bound = boundElByOpId[op.id];
      if (bound && bound.isConnected !== false && isInsideAnchor(anchorEl, bound)) {
        var bTagOk = !op.tag || !bound.tagName || bound.tagName.toLowerCase() === op.tag;
        if (bTagOk && matchesItemKeyOn(bound, op.itemKey)) return bound;
      }
    }
    var cand = anchorEl.querySelector('[data-od-source-path="' + escSel(op.id) + '"]');
    if (cand && op.tag && cand.tagName && cand.tagName.toLowerCase() !== op.tag) {
      cand = null;
    }
    if (op.itemKey && op.itemKey.attr && op.itemKey.value) {
      var depth = Math.max(0, Math.floor(Number(op.itemKey.depthUp) || 0));
      if (!cand || !matchesItemKeyOn(cand, op.itemKey)) {
        var keyedRoot = anchorEl.querySelector('[' + op.itemKey.attr + '="' + escSel(op.itemKey.value) + '"]');
        if (!keyedRoot) return null;
        if (depth === 0) cand = keyedRoot;
        else {
          var allParts = relStr.split('/').map(function(s){ return Number(s); });
          var tail = allParts.slice(allParts.length - depth);
          cand = walkRelIndices(keyedRoot, tail);
        }
      }
      if (cand && op.tag && cand.tagName && cand.tagName.toLowerCase() !== op.tag) return null;
      if (cand && op.removed && isAlreadyRemovedInParent(cand, op.id)) return null;
      if (cand && !op.removed) boundElByOpId[op.id] = cand;
      return cand;
    }
    if (bootPass) {
      if (cand && op.removed && isAlreadyRemovedInParent(cand, op.id)) return null;
      if (cand && !op.removed) boundElByOpId[op.id] = cand;
      return cand;
    }
    var pCls = primaryClassOf(op.cls);
    if (cand && pCls && !hasClassToken(cand, pCls)) cand = null;
    if (op.beforeText || op.beforeSegments) {
      if (cand && matchesDynamicContent(cand, op)) {
        if (op.removed && isAlreadyRemovedInParent(cand, op.id)) return null;
        if (!op.removed) boundElByOpId[op.id] = cand;
        return cand;
      }
      var selector = op.tag || '*';
      var list = anchorEl.querySelectorAll(selector);
      var matched = null;
      var ambigMatch = false;
      for (var i = 0, n = list.length; i !== n; i++) {
        var item = list[i];
        if (!item || isHost(item)) continue;
        if (pCls && !hasClassToken(item, pCls)) continue;
        if (matchesDynamicContent(item, op)) {
          if (matched) { ambigMatch = true; break; }
          matched = item;
        }
      }
      if (!ambigMatch && matched) {
        if (op.removed && isAlreadyRemovedInParent(matched, op.id)) return null;
        if (!op.removed) boundElByOpId[op.id] = matched;
        return matched;
      }
      return null;
    }
    if (cand && op.removed && isAlreadyRemovedInParent(cand, op.id)) return null;
    if (cand && !op.removed) boundElByOpId[op.id] = cand;
    return cand;
  }
  function applyStylesAndAttrs(el, op){
    if (op.attrs) {
      var aKeys = Object.keys(op.attrs);
      for (var i = 0, n = aKeys.length; i !== n; i++) {
        var ak = aKeys[i];
        var av = op.attrs[ak];
        if (av === '') el.removeAttribute(ak);
        else if (el.getAttribute(ak) !== av) {
          el.setAttribute(ak, av);
          if (ak === 'placeholder' && 'placeholder' in el) {
            try { el.placeholder = av; } catch (e) {}
          }
        }
      }
    }
    if (op.styles && el.style) {
      var sKeys = Object.keys(op.styles);
      for (var j = 0, m = sKeys.length; j !== m; j++) {
        var sk = sKeys[j];
        var sv = op.styles[sk];
        if (sv === '') el.style.removeProperty(sk);
        else if (el.style.getPropertyValue(sk) !== sv) el.style.setProperty(sk, sv);
      }
    }
  }
  function applyStaticOp(op, bootPass){
    var el = document.querySelector('[data-od-id="' + escSel(op.id) + '"]');
    if (!el || isEditingActiveOn(el)) return;
    var st = bootStateByStaticId[op.id];
    if (!st) {
      st = { bootText: op.beforeText || null, bootSegs: op.beforeSegments ? Object.assign({}, op.beforeSegments) : {} };
      bootStateByStaticId[op.id] = st;
    }
    var restoredHydration = false;
    if (op.text !== undefined) {
      var cur = readTextForEl(el);
      if (cur !== op.text) {
        if (st.bootText !== null) {
          if (cur === st.bootText) {
            writeTextToEl(el, op.text);
            restoredHydration = true;
          }
        } else if (bootPass) {
          if (cur) st.bootText = cur;
          writeTextToEl(el, op.text);
          restoredHydration = true;
        }
      }
    }
    if (op.textSegments) {
      var segKeys = Object.keys(op.textSegments);
      for (var i = 0, n = segKeys.length; i !== n; i++) {
        var sk = segKeys[i];
        var sIdx = Number(sk);
        var targetVal = op.textSegments[sk];
        var curSeg = readDirectSlotText(el, sIdx);
        if (curSeg !== targetVal) {
          var expSeg = st.bootSegs[sk];
          if (expSeg !== undefined) {
            if (curSeg === expSeg) {
              writeDirectSlotText(el, sIdx, targetVal);
              restoredHydration = true;
            }
          } else if (bootPass) {
            if (curSeg) st.bootSegs[sk] = curSeg;
            writeDirectSlotText(el, sIdx, targetVal);
            restoredHydration = true;
          }
        }
      }
    }
    var currentMatchesEditedCopy =
      (op.text !== undefined && readTextForEl(el) === op.text) ||
      (op.beforeText !== undefined && op.text === undefined && readTextForEl(el) === op.beforeText);
    var attrMatchesBoot = false;
    if (op.attrs && op.beforeAttrs) {
      var baKeys = Object.keys(op.beforeAttrs);
      for (var bi = 0, bn = baKeys.length; bi !== bn; bi++) {
        var bk = baKeys[bi];
        if (op.attrs[bk] !== undefined && el.getAttribute(bk) === op.beforeAttrs[bk]) {
          attrMatchesBoot = true;
          break;
        }
      }
    }
    if (bootPass || restoredHydration || currentMatchesEditedCopy || attrMatchesBoot) {
      applyStylesAndAttrs(el, op);
    }
  }
  function applyDynamicOp(op, bootPass){
    var el = resolveDynamicEl(op, bootPass);
    if (!el || isEditingActiveOn(el)) return null;
    if (op.removed) {
      var pNode = el.parentElement || el.parentNode;
      if (pNode) {
        if (!pNode.__odRemovedOps) pNode.__odRemovedOps = {};
        pNode.__odRemovedOps[op.id] = true;
      }
      return el;
    }
    if (op.outerHtml && el.outerHTML !== op.outerHtml && document.createElement) {
      var tpl = document.createElement('template');
      tpl.innerHTML = op.outerHtml;
      var nextEl = tpl.content && tpl.content.firstElementChild;
      if (nextEl && el.parentNode) {
        var sp = el.getAttribute('data-od-source-path');
        if (sp) nextEl.setAttribute('data-od-source-path', sp);
        el.parentNode.replaceChild(nextEl, el);
        boundElByOpId[op.id] = nextEl;
        return null;
      }
    }
    if (op.text !== undefined && readTextForEl(el) !== op.text) {
      writeTextToEl(el, op.text);
    }
    if (op.textSegments) {
      var segKeys = Object.keys(op.textSegments);
      for (var i = 0, n = segKeys.length; i !== n; i++) {
        var sk = segKeys[i];
        var sIdx = Number(sk);
        var targetVal = op.textSegments[sk];
        if (readDirectSlotText(el, sIdx) !== targetVal) {
          writeDirectSlotText(el, sIdx, targetVal);
        }
      }
    }
    applyStylesAndAttrs(el, op);
    return null;
  }
  function applyAll(forceBoot){
    if (applying || !document.body || !Array.isArray(OPS) || OPS.length === 0) return;
    applying = true;
    stampedInPass = {};
    var isBoot = Boolean(forceBoot || bootWindow);
    try {
      var toRemove = [];
      for (var i = 0, n = OPS.length; i !== n; i++) {
        var op = OPS[i];
        if (!op || !op.id) continue;
        if (op.id.indexOf('od-dyn:') === 0) {
          var rmEl = applyDynamicOp(op, isBoot);
          if (rmEl) toRemove.push(rmEl);
        } else {
          applyStaticOp(op, isBoot);
        }
      }
      for (var r = 0, rn = toRemove.length; r !== rn; r++) {
        var node = toRemove[r];
        if (node && node.parentNode) removeNodeSafe(node.parentNode, node);
      }
    } catch (e) {}
    if (observer) {
      try { observer.takeRecords(); } catch (e) {}
    }
    applying = false;
  }
  if (typeof window !== 'undefined') {
    window.__odUpdateDirectEditOps = function(nextOps){
      OPS = Array.isArray(nextOps) ? nextOps : [];
      boundElByOpId = {};
      applyAll(false);
    };
  }
  function boot(){
    applyAll(true);
    if (!observer && typeof MutationObserver !== 'undefined' && document.documentElement) {
      observer = new MutationObserver(function(records){
        if (!applying && hasRelevantMutation(records)) applyAll(false);
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['style', 'src', 'href', 'placeholder', 'alt']
      });
    }
  }
  if (typeof document !== 'undefined') {
    if (document.body) applyAll(true);
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
      boot();
    }
    setTimeout(function(){ applyAll(true); }, 0);
  }
})();`;

export function buildDirectEditRuntimeScriptBody(ops: DirectEditRuntimeOp[]): string {
  const sorted = [...ops].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const jsonLines = sorted.map((op) => safeInlineJsonLine(op)).join(',\n');
  const opsArrayLiteral = sorted.length > 0 ? `[\n${jsonLines}\n]` : '[]';
  return [
    '/*__OD_OPS_START__*/',
    `var __OD_DIRECT_EDIT_OPS__ = ${opsArrayLiteral};`,
    '/*__OD_OPS_END__*/',
    DIRECT_EDIT_RUNTIME_ENGINE_JS,
  ].join('\n');
}

function syncRuntimeOpsScriptInDoc(doc: Document, opsMap: Map<string, DirectEditRuntimeOp>): void {
  const existingScript = findRuntimeOpsScriptElement(doc);
  if (existingScript) {
    existingScript.remove();
  }
  if (opsMap.size === 0 || !doc.body) return;
  const scriptEl = doc.createElement('script');
  scriptEl.setAttribute('id', 'hidesign-direct-edits');
  scriptEl.setAttribute('data-od-direct-edits', 'true');
  scriptEl.textContent = buildDirectEditRuntimeScriptBody(Array.from(opsMap.values()));
  doc.body.appendChild(scriptEl);
}

interface ShieldedScriptSlot {
  token: string;
  body: string;
}

const PROTOTYPE_SCRIPT_SHIELD_RE =
  /<!--[\s\S]*?-->|(<script\b(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(<\/script>)/gi;

function shieldPrototypeScriptsForParse(source: string): {
  html: string;
  slots: ShieldedScriptSlot[];
} {
  if (!/<script\b/i.test(source)) {
    return { html: source, slots: [] };
  }
  const slots: ShieldedScriptSlot[] = [];
  let nonce = 'ODSCRIPT';
  let guard = 0;
  while (source.includes(`__${nonce}_`)) {
    guard += 1;
    nonce = `ODSCRIPT${guard}`;
  }
  const html = source.replace(
    PROTOTYPE_SCRIPT_SHIELD_RE,
    (full, openTag?: string, body?: string, closeTag?: string) => {
      if (!openTag || closeTag === undefined) return full; // HTML comment
      if (!body) return full; // Empty or external `<script src="..."></script>`
      if (
        /\bdata-od-direct-edits\b/i.test(openTag) ||
        /\bid\s*=\s*(?:"hidesign-direct-edits"|'hidesign-direct-edits')/i.test(openTag)
      ) {
        return full;
      }
      const token = `__${nonce}_${slots.length}__`;
      slots.push({ token, body });
      return `${openTag}${token}${closeTag}`;
    }
  );
  return { html, slots };
}

function restoreShieldedPrototypeScripts(
  serialized: string,
  slots: ShieldedScriptSlot[]
): string {
  if (slots.length === 0) return serialized;
  let result = serialized;
  for (const slot of slots) {
    if (result.includes(slot.token)) {
      result = result.replace(slot.token, () => slot.body);
    }
  }
  return result;
}

function parseSource(source: string): Document | null {
  if (typeof DOMParser !== 'undefined') {
    return new DOMParser().parseFromString(source, 'text/html');
  }
  if (typeof document !== 'undefined') {
    const doc = document.implementation.createHTMLDocument('');
    doc.documentElement.innerHTML = source;
    return doc;
  }
  return null;
}

function serializeSource(doc: Document, originalSource: string): string {
  if (!isManualEditFullHtmlDocument(originalSource)) return doc.body.innerHTML;
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

export function isManualEditFullHtmlDocument(source: string): boolean {
  const normalized = firstSourceToken(source).slice(0, 32).toLowerCase();
  return normalized.startsWith('<!doctype') || normalized.startsWith('<html');
}

function firstSourceToken(source: string): string {
  let rest = source.trimStart();
  while (rest.startsWith('<!--') || rest.startsWith('<?')) {
    const close = rest.startsWith('<!--') ? '-->' : '?>';
    const end = rest.indexOf(close);
    if (end === -1) return rest;
    rest = rest.slice(end + close.length).trimStart();
  }
  return rest;
}

function findEditableElement(doc: Document, id: string): Element | null {
  if (id === '__body__') return doc.body;
  return (
    doc.querySelector(`[data-od-id="${cssEscape(id)}"]`) ??
    doc.querySelector(`[data-od-runtime-id="${cssEscape(id)}"]`) ??
    doc.querySelector(`[data-od-source-path="${cssEscape(id)}"]`) ??
    findElementByPath(doc, id)
  );
}

function findElementByPath(doc: Document, id: string): Element | null {
  if (!id.startsWith('path-')) return null;
  const indexes = id
    .slice('path-'.length)
    .split('-')
    .map((part) => Number(part));
  if (indexes.some((index) => !Number.isInteger(index) || index < 0)) return null;
  let current: Element | null = doc.body;
  for (const index of indexes) {
    current = current?.children.item(index) ?? null;
    if (!current) return null;
  }
  return current;
}

function hasElementChildren(el: Element): boolean {
  return Array.from(el.children).some((child) => child.nodeType === 1 && !isHostElement(child));
}

function hasOnlyBrElementChildren(el: Element): boolean {
  const children = Array.from(el.children).filter((child) => !isHostElement(child));
  return (
    children.length > 0 &&
    children.every((child) => (child.tagName || '').toLowerCase() === 'br')
  );
}

const LITERAL_WHITESPACE_TAGS = new Set(['pre', 'code', 'textarea']);

function createDocTextNode(doc: Document, text: string): Node | null {
  if (typeof doc.createTextNode === 'function') {
    return doc.createTextNode(text);
  }
  const holder = doc.createElement('span');
  holder.textContent = text;
  return holder.childNodes[0] ?? null;
}

function readMultilineElementText(el: Element): string {
  const tag = (el.tagName || '').toLowerCase();
  if (LITERAL_WHITESPACE_TAGS.has(tag)) {
    return (el.textContent || '').replace(/\r\n?/g, '\n');
  }
  if (!hasElementChildren(el)) {
    return (el.textContent || '').replace(/\r\n?/g, '\n').trim();
  }
  const parts: string[] = [];
  for (let i = 0; i < el.childNodes.length; i += 1) {
    const ch = el.childNodes[i]!;
    if (ch.nodeType === 3) {
      parts.push((ch.nodeValue || '').trim());
    } else if (ch.nodeType === 1 && ((ch as Element).tagName || '').toLowerCase() === 'br') {
      parts.push('\n');
    }
  }
  return parts.join('').trim();
}

function setElementMultilineText(doc: Document, el: Element, rawValue: string): void {
  const normalized = String(rawValue ?? '').replace(/\r\n?/g, '\n');
  const tag = (el.tagName || '').toLowerCase();
  if (!normalized.includes('\n') || LITERAL_WHITESPACE_TAGS.has(tag)) {
    el.textContent = normalized;
    return;
  }
  el.textContent = '';
  const lines = normalized.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      el.appendChild(doc.createElement('br'));
    }
    const line = lines[i]!;
    if (line.length > 0) {
      const textNode = createDocTextNode(doc, line);
      if (textNode) el.appendChild(textNode);
    }
  }
}

interface DirectTextSlotBucket {
  slot: number;
  nodes: Node[];
  rawText: string;
  text: string;
}

function collectDirectTextSlotBuckets(el: Element): {
  buckets: DirectTextSlotBucket[];
  elementAnchors: Element[];
} {
  const elementAnchors: Element[] = [];
  const rawBuckets: Array<{ nodes: Node[]; rawParts: string[] }> = [{ nodes: [], rawParts: [] }];
  const childNodes = el.childNodes ? Array.from(el.childNodes) : [];
  let curSlot = 0;

  for (const ch of childNodes) {
    if (ch.nodeType === 1) {
      const chEl = ch as Element;
      if (isHostElement(chEl)) continue;
      const cTag = (chEl.tagName || '').toLowerCase();
      if (cTag === 'br') {
        rawBuckets[curSlot]!.nodes.push(ch);
        rawBuckets[curSlot]!.rawParts.push('\n');
      } else {
        elementAnchors.push(chEl);
        curSlot += 1;
        rawBuckets.push({ nodes: [], rawParts: [] });
      }
    } else if (ch.nodeType === 3) {
      rawBuckets[curSlot]!.nodes.push(ch);
      rawBuckets[curSlot]!.rawParts.push(ch.nodeValue ?? '');
    }
  }

  const buckets: DirectTextSlotBucket[] = rawBuckets.map((b, idx) => {
    const rawText = b.rawParts.join('');
    const text = rawText
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .join('\n')
      .replace(/^\n+|\n+$/g, '');
    return { slot: idx, nodes: b.nodes, rawText, text };
  });

  return { buckets, elementAnchors };
}

export function readElementDirectTextSlots(el: Element): Array<{ slot: number; text: string }> {
  const { buckets, elementAnchors } = collectDirectTextSlotBuckets(el);
  if (elementAnchors.length === 0) return [];
  return buckets.map((b) => ({ slot: b.slot, text: b.text }));
}

function removeChildNodeCompat(parent: Element, node: Node): void {
  if (typeof parent.removeChild === 'function') {
    parent.removeChild(node);
    return;
  }
  const anyNode = node as unknown as { remove?: () => void; parentNode?: unknown };
  if (typeof anyNode.remove === 'function') {
    anyNode.remove();
    return;
  }
  const list = parent.childNodes as unknown as Node[];
  if (Array.isArray(list)) {
    const idx = list.indexOf(node);
    if (idx >= 0) list.splice(idx, 1);
    anyNode.parentNode = null;
  }
}

function insertBeforeNodeCompat(parent: Element, newNode: Node, refNode: Element | null): void {
  if (!refNode) {
    parent.appendChild(newNode);
    return;
  }
  if (typeof parent.insertBefore === 'function') {
    parent.insertBefore(newNode, refNode);
    return;
  }
  const list = parent.childNodes as unknown as Node[];
  if (Array.isArray(list)) {
    const idx = list.indexOf(refNode);
    (newNode as unknown as { parentNode?: unknown }).parentNode = parent;
    if (idx >= 0) list.splice(idx, 0, newNode);
    else list.push(newNode);
    return;
  }
  parent.appendChild(newNode);
}

function setElementDirectTextSegment(
  doc: Document,
  el: Element,
  segmentIndex: number,
  rawValue: string
): { ok: true } | { ok: false; error: string } {
  if (!Number.isInteger(segmentIndex) || segmentIndex < 0) {
    return { ok: false, error: '无效的文本片段索引。' };
  }
  const { buckets, elementAnchors } = collectDirectTextSlotBuckets(el);
  if (elementAnchors.length === 0 || segmentIndex >= buckets.length) {
    return { ok: false, error: '未找到对应的文本片段。' };
  }
  const bucket = buckets[segmentIndex]!;
  const refAnchor = elementAnchors[segmentIndex] ?? null;
  const rawInputStr = String(rawValue ?? '').replace(/\r\n?/g, '\n');
  const hasLeadingSpace =
    segmentIndex > 0 &&
    ((bucket.rawText.length > 0 && /^\s/.test(bucket.rawText)) || /^[ \t]/.test(rawInputStr));
  const hasTrailingSpace =
    segmentIndex < elementAnchors.length &&
    ((bucket.rawText.length > 0 && /\s$/.test(bucket.rawText)) || /[ \t]$/.test(rawInputStr));

  for (const node of bucket.nodes) {
    removeChildNodeCompat(el, node);
  }

  const normalized = rawInputStr.replace(/^\n+|\n+$/g, '');
  if (!normalized.trim()) {
    return { ok: true };
  }

  const lines = normalized.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      insertBeforeNodeCompat(el, doc.createElement('br'), refAnchor);
    }
    const prefix = i === 0 && hasLeadingSpace ? ' ' : '';
    const suffix = i === lines.length - 1 && hasTrailingSpace ? ' ' : '';
    const lineStr = `${prefix}${lines[i]!.trim()}${suffix}`;
    if (lineStr.length > 0) {
      const tNode = createDocTextNode(doc, lineStr);
      if (tNode) insertBeforeNodeCompat(el, tNode, refAnchor);
    }
  }

  return { ok: true };
}

const INERT_TEXT_SUBTREE_TAGS = new Set(['script', 'style', 'template', 'svg', 'noscript']);

/**
 * The one text node in `el`'s subtree that carries visible (non-whitespace)
 * text, if — and only if — there is exactly one (ignoring inert `<svg>`/`<script>`/`<style>`).
 * Returns null when a second meaningful text node exists (mixed inline markup) so the caller never guesses.
 */
function findSoleMeaningfulTextNode(el: Element): Text | null {
  let found: Text | null = null;
  let ambiguous = false;
  const visit = (node: Node): void => {
    if (ambiguous) return;
    const children = node.childNodes;
    for (let i = 0; i < children.length && !ambiguous; i++) {
      const child = children[i]!;
      if (child.nodeType === 3) {
        const text = child as unknown as Text;
        const parentTag = (child.parentElement?.tagName ?? '').toLowerCase();
        if (!INERT_TEXT_SUBTREE_TAGS.has(parentTag) && (text.nodeValue ?? '').trim() !== '') {
          if (found) {
            ambiguous = true;
            return;
          }
          found = text;
        }
      } else if (child.nodeType === 1) {
        const childEl = child as Element;
        if (isHostElement(childEl)) continue;
        const childTag = (childEl.tagName ?? '').toLowerCase();
        if (!INERT_TEXT_SUBTREE_TAGS.has(childTag)) {
          visit(child);
        }
      }
    }
  };
  visit(el);
  return ambiguous ? null : found;
}

/**
 * When `el` contains child elements that also carry text (e.g. `<h1>Title <span>2.0</span></h1>`),
 * returns `el`'s own direct `Text` child if — and only if — `el` has exactly one non-whitespace direct text node.
 */
function findSoleDirectTextNode(el: Element): Text | null {
  let found: Text | null = null;
  const children = el.childNodes;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.nodeType !== 3) continue;
    const text = child as unknown as Text;
    if ((text.nodeValue ?? '').trim() !== '') {
      if (found) return null;
      found = text;
    }
  }
  return found;
}

function replaceTextNodeValuePreservingSpace(textNode: Text, nextValue: string): void {
  const raw = textNode.nodeValue ?? '';
  if (!nextValue) {
    textNode.nodeValue = '';
    return;
  }
  const leading = /^\s/.test(raw) && textNode.previousSibling ? ' ' : '';
  const trailing = /\s$/.test(raw) && textNode.nextSibling ? ' ' : '';
  textNode.nodeValue = `${leading}${nextValue}${trailing}`;
}

function setInlineStyles(el: HTMLElement, styles: Partial<ManualEditStyles>): void {
  for (const [name, value] of Object.entries(styles)) {
    const cssName = camelToKebab(name);
    if (typeof value !== 'string' || value.trim() === '') el.style.removeProperty(cssName);
    else el.style.setProperty(cssName, value.trim());
  }
}

function setAttributes(el: Element, attributes: Record<string, string>): void {
  const protectedAttrs = new Set([
    'data-od-id',
    'data-od-edit',
    'data-od-label',
    'data-od-runtime-id',
    'data-od-source-path',
  ]);
  for (const [name, value] of Object.entries(attributes)) {
    if (!isSafeAttributeName(name) || protectedAttrs.has(name) || name.toLowerCase() === 'data-od-comment-id') continue;
    if (value.trim() === '') el.removeAttribute(name);
    else el.setAttribute(name, value);
  }
}

function replaceOuterHtml(doc: Document, el: Element, html: string): { ok: true } | { ok: false; error: string } {
  const template = doc.createElement('template');
  template.innerHTML = html.trim();
  const elements = Array.from(template.content.children);
  if (elements.length !== 1) return { ok: false, error: '替换的 HTML 必须且只能包含一个根元素。' };
  const next = elements[0]!;
  const docRoot = doc.documentElement || doc.body;
  const preservedRootId = el.getAttribute('data-od-id') || next.getAttribute('data-od-id') || undefined;
  const usedIds = collectUsedOdIds(docRoot);
  for (const ownId of collectUsedOdIds(el)) {
    usedIds.delete(ownId);
  }
  const usedDomIds = collectUsedDomIds(docRoot);
  for (const ownDomId of collectUsedDomIds(el)) {
    usedDomIds.delete(ownDomId);
  }
  mintFreshSubtreeOdIds(next, usedIds, preservedRootId, usedDomIds, true);
  if (el.getAttribute('data-od-edit') && !next.getAttribute('data-od-edit')) {
    next.setAttribute('data-od-edit', el.getAttribute('data-od-edit') ?? '');
  }
  if (el.hasAttribute('data-od-comment-id') && !next.hasAttribute('data-od-comment-id')) {
    next.setAttribute('data-od-comment-id', el.getAttribute('data-od-comment-id') ?? '');
  }
  el.replaceWith(next);
  return { ok: true };
}

const STAMPABLE_SUBTREE_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'span', 'strong', 'em', 'b', 'i', 'u', 's', 'small', 'mark', 'sub', 'sup',
  'code', 'pre', 'kbd', 'time', 'cite', 'q', 'abbr', 'address', 'del', 'ins',
  'button', 'a', 'img', 'svg', 'video', 'picture', 'canvas', 'hr',
  'section', 'header', 'nav', 'article', 'aside', 'main', 'footer',
  'div', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'figure', 'figcaption', 'blockquote', 'details', 'summary', 'dialog',
  'form', 'fieldset', 'legend', 'label', 'input', 'textarea', 'select', 'option',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
]);

function collectUsedOdIds(root: Element): Set<string> {
  const used = new Set<string>();
  const visit = (node: Element) => {
    const id = node.getAttribute('data-od-id');
    if (id) used.add(id);
    for (const child of Array.from(node.children)) {
      visit(child);
    }
    const tplContent = (node as unknown as { content?: { children?: ArrayLike<Element> } }).content;
    if (tplContent && tplContent !== (node as unknown) && tplContent.children) {
      for (const child of Array.from(tplContent.children)) {
        visit(child);
      }
    }
  };
  visit(root);
  return used;
}

function collectUsedDomIds(root: Element): Set<string> {
  const used = new Set<string>();
  const visit = (node: Element) => {
    const id = node.getAttribute('id');
    if (id) used.add(id);
    for (const child of Array.from(node.children)) {
      visit(child);
    }
    const tplContent = (node as unknown as { content?: { children?: ArrayLike<Element> } }).content;
    if (tplContent && tplContent !== (node as unknown) && tplContent.children) {
      for (const child of Array.from(tplContent.children)) {
        visit(child);
      }
    }
  };
  visit(root);
  return used;
}

function mintFreshSubtreeOdIds(
  rootEl: Element,
  usedIds: Set<string>,
  preferredRootId?: string,
  usedDomIds?: Set<string>,
  preserveUnseenExistingIds = false
): string {
  let seq = usedIds.size + 1;
  const nextId = (preferred?: string): string => {
    if (preferred && !usedIds.has(preferred)) {
      usedIds.add(preferred);
      return preferred;
    }
    while (usedIds.has(`od-el-${seq}`)) {
      seq += 1;
    }
    const id = `od-el-${seq}`;
    usedIds.add(id);
    seq += 1;
    return id;
  };

  let rootMintedId = '';
  const visit = (node: Element, isRoot: boolean, insideSvg: boolean) => {
    const tag = (node.tagName || '').toLowerCase();
    node.removeAttribute('data-od-runtime-id');
    node.removeAttribute('data-od-source-path');
    node.removeAttribute('data-od-edit-selected');
    node.removeAttribute('data-od-edit-touch-draggable');
    if (!insideSvg && usedDomIds && node.hasAttribute('id')) {
      const curDomId = node.getAttribute('id') || '';
      if (!curDomId || usedDomIds.has(curDomId)) {
        node.removeAttribute('id');
      } else {
        usedDomIds.add(curDomId);
      }
    }
    const hadOdId = node.hasAttribute('data-od-id');
    const prevOdId = (node.getAttribute('data-od-id') || '').trim();
    if (
      tag !== 'script' &&
      tag !== 'style' &&
      (isRoot || hadOdId || (!insideSvg && STAMPABLE_SUBTREE_TAGS.has(tag)))
    ) {
      const candidatePreferred = isRoot
        ? preferredRootId
        : preserveUnseenExistingIds && prevOdId
          ? prevOdId
          : undefined;
      const assigned = nextId(candidatePreferred);
      if (!preserveUnseenExistingIds || assigned !== prevOdId) {
        node.removeAttribute('data-od-comment-id');
      }
      node.setAttribute('data-od-id', assigned);
      if (isRoot) rootMintedId = assigned;
    } else {
      node.removeAttribute('data-od-comment-id');
      if (hadOdId) {
        node.removeAttribute('data-od-id');
      }
    }
    const childInSvg = tag === 'foreignobject' ? false : insideSvg || tag === 'svg';
    for (const child of Array.from(node.children)) {
      visit(child, false, childInSvg);
    }
    const tplContent = (node as unknown as { content?: { children?: ArrayLike<Element> } }).content;
    if (tplContent && tplContent !== (node as unknown) && tplContent.children) {
      for (const child of Array.from(tplContent.children)) {
        visit(child, false, false);
      }
    }
  };

  visit(rootEl, true, false);
  return rootMintedId;
}

function stripTranslateFromInlineStyle(el: Element): void {
  const rawStyle = el.getAttribute('style');
  if (!rawStyle || !/translate\(/i.test(rawStyle)) return;
  const map = parseKebabInlineStyleAttr(rawStyle);
  if (!map.transform) return;
  const cleaned = map.transform
    .replace(/translate\(\s*-?[\d.]+px\s*,\s*-?[\d.]+px\s*\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned && cleaned !== 'none') {
    (el as HTMLElement).style.setProperty('transform', cleaned);
  } else {
    (el as HTMLElement).style.removeProperty('transform');
  }
}

function reorderEditableSibling(
  el: Element,
  direction: 'prev' | 'next',
  rawSteps = 1
): { ok: true } | { ok: false; error: string } {
  const parent = el.parentElement;
  if (!parent) {
    return { ok: false, error: '无法移动根元素顺序。' };
  }
  const steps = Math.max(1, Math.min(64, Math.floor(Number(rawSteps) || 1)));
  const renderableSiblings = Array.from(parent.children).filter(
    (c) => !isHostElement(c) && !isNonRenderableBodyChild(c)
  );
  const idx = renderableSiblings.indexOf(el);
  if (idx < 0 || renderableSiblings.length <= 1) {
    return { ok: false, error: '当前元素没有可交换位置的同级节点。' };
  }
  const targetIdx =
    direction === 'prev'
      ? Math.max(0, idx - steps)
      : Math.min(renderableSiblings.length - 1, idx + steps);
  if (targetIdx === idx) {
    return { ok: false, error: direction === 'prev' ? '已位于同级首位。' : '已位于同级末尾。' };
  }

  // Strip any stale free-drag translate() so the reordered sibling flows cleanly in Flex/Grid layout
  stripTranslateFromInlineStyle(el);

  if (direction === 'prev') {
    const anchor = renderableSiblings[targetIdx]!;
    removeChildNodeCompat(parent, el);
    insertBeforeNodeCompat(parent, el, anchor);
  } else {
    const afterTarget = renderableSiblings[targetIdx + 1] ?? null;
    removeChildNodeCompat(parent, el);
    insertBeforeNodeCompat(parent, el, afterTarget);
  }
  return { ok: true };
}

function duplicateEditableElement(
  doc: Document,
  el: Element,
  preferredNewId?: string
): { ok: true } | { ok: false; error: string } {
  const parent = el.parentElement;
  if (!parent || el === doc.body) {
    return { ok: false, error: '无法克隆页面根容器。' };
  }
  let clone: Element | undefined;
  if (typeof (el as { cloneNode?: (deep?: boolean) => Node }).cloneNode === 'function') {
    clone = el.cloneNode(true) as Element;
  } else {
    const tpl = doc.createElement('template');
    tpl.innerHTML = el.outerHTML;
    clone = Array.from(tpl.content.children)[0];
  }
  if (!clone) {
    return { ok: false, error: '无法克隆当前元素结构。' };
  }
  const docRoot = doc.documentElement || doc.body;
  const usedIds = collectUsedOdIds(docRoot);
  const usedDomIds = collectUsedDomIds(docRoot);
  if (clone.hasAttribute('id')) {
    clone.removeAttribute('id');
  }
  mintFreshSubtreeOdIds(clone, usedIds, preferredNewId, usedDomIds);
  stripTranslateFromInlineStyle(clone);

  const allChildren = Array.from(parent.children);
  const elIdx = allChildren.indexOf(el);
  const nextSibling = elIdx >= 0 ? allChildren[elIdx + 1] ?? null : null;
  insertBeforeNodeCompat(parent, clone, nextSibling);
  return { ok: true };
}

function isDangerousInsertedUri(rawVal: string): boolean {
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

function sanitizeInsertedComponentMarkup(rawHtml: string): string {
  return String(rawHtml || '')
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
        if (isDangerousInsertedUri(val)) {
          return lead === '"' || lead === "'" ? lead : ' ';
        }
        return fullAttr;
      }
    )
    .trim();
}

function insertEditableHtml(
  doc: Document,
  el: Element,
  position: 'before' | 'after' | 'inside',
  rawHtml: string,
  preferredNewId?: string
): { ok: true } | { ok: false; error: string } {
  const cleanHtml = sanitizeInsertedComponentMarkup(rawHtml);
  if (!cleanHtml) {
    return { ok: false, error: '插入的组件 HTML 内容为空。' };
  }
  const tpl = doc.createElement('template');
  tpl.innerHTML = cleanHtml;
  const nodes = Array.from(tpl.content.children);
  if (nodes.length === 0) {
    return { ok: false, error: '插入的组件必须包含有效的 HTML 元素。' };
  }
  const docRoot = doc.documentElement || doc.body;
  const usedIds = collectUsedOdIds(docRoot);
  const usedDomIds = collectUsedDomIds(docRoot);
  nodes.forEach((node, idx) => {
    mintFreshSubtreeOdIds(node, usedIds, idx === 0 ? preferredNewId : undefined, usedDomIds);
  });

  if (position === 'inside') {
    const tag = (el.tagName || '').toLowerCase();
    if (new Set(['img', 'input', 'br', 'hr', 'svg', 'textarea', 'select']).has(tag)) {
      return { ok: false, error: '当前元素不支持内部插入子组件，请选择前插或后插。' };
    }
    for (const node of nodes) {
      el.appendChild(node);
    }
    return { ok: true };
  }

  const parent = el.parentElement;
  if (!parent || el === doc.body) {
    for (const node of nodes) {
      doc.body.appendChild(node);
    }
    return { ok: true };
  }
  const allChildren = Array.from(parent.children);
  const elIdx = allChildren.indexOf(el);
  const refAnchor =
    position === 'before' ? el : elIdx >= 0 ? allChildren[elIdx + 1] ?? null : null;
  for (const node of nodes) {
    insertBeforeNodeCompat(parent, node, refAnchor);
  }
  return { ok: true };
}

function isLastRenderableBodyChild(doc: Document, el: Element): boolean {
  const renderableBodyChildren = Array.from(doc.body.children).filter((child) => {
    if (child === el) return true;
    return !isNonRenderableBodyChild(child);
  });
  return renderableBodyChildren.length === 1 && renderableBodyChildren[0] === el;
}

function isNonRenderableBodyChild(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  return tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript';
}

function setCssToken(doc: Document, token: string, value: string): boolean {
  const styles = Array.from(doc.querySelectorAll('style'));
  const pattern = new RegExp(`(${escapeRegExp(token)}\\s*:\\s*)([^;]+)(;)`);
  for (const style of styles) {
    const text = style.textContent ?? '';
    if (!pattern.test(text)) continue;
    style.textContent = text.replace(pattern, `$1${value}$3`);
    return true;
  }
  return false;
}

function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(value);
  return value.replace(/"/g, '\\"');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function camelToKebab(value: string): string {
  return value.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`);
}

function isSafeAttributeName(value: string): boolean {
  return /^[a-zA-Z_:][a-zA-Z0-9_:.-]*$/.test(value);
}
