import type { ManualEditKind } from './types';

export const MANUAL_EDIT_DISCOVERY_SELECTOR =
  'main, nav, section, article, aside, header, footer, div, form, fieldset, legend, details, summary, dialog, figure, figcaption, blockquote, pre, address, h1, h2, h3, h4, h5, h6, p, a, button, img, svg, video, picture, canvas, hr, input, textarea, select, option, ul, ol, li, dl, dt, dd, table, thead, tbody, tfoot, tr, td, th, caption, label, code, kbd, time, cite, q, abbr, del, ins, strong, em, b, i, u, s, small, mark, sub, sup, span';
export const MANUAL_EDIT_SOURCE_PATH_ATTR = 'data-od-source-path';
export const MANUAL_EDIT_HOST_NODE_SELECTOR = [
  '[data-od-sandbox-shim]',
  '[data-od-comment-bridge]',
  '[data-od-edit-bridge]',
  '[data-od-comment-bridge-style]',
  '[data-od-edit-bridge-style]',
  '[data-od-edit-guides-layer]',
  '[data-od-runtime-edit-wrap]',
  '[data-od-direct-edits]',
].join(',');

export function manualEditDomPathForElement(el: Element): string {
  const parts: number[] = [];
  let node: Element | null = el;
  while (node && node !== node.ownerDocument.body) {
    const parentEl: Element | null = node.parentElement;
    if (!parentEl) break;
    const children = Array.from(parentEl.children).filter((child) => !isManualEditHostNode(child));
    parts.unshift(children.indexOf(node));
    node = parentEl;
  }
  return parts.length ? `path-${parts.join('-')}` : '';
}

export function isManualEditHostNode(el: Element): boolean {
  return typeof el.matches === 'function' ? el.matches(MANUAL_EDIT_HOST_NODE_SELECTOR) : false;
}

function getStaticManualEditOdId(el: Element): string {
  const odId = el.getAttribute('data-od-id') || '';
  if (!odId || odId.startsWith('od-dyn-') || odId.startsWith('path-')) return '';
  return odId;
}

function stampManualEditDynamicSubtree(anchorEl: Element, anchorId: string): void {
  const walk = (parent: Element, prefix: string): void => {
    const kids = parent.children;
    if (!kids) return;
    const usedPaths = new Set<string>();
    for (let u = 0; u < kids.length; u += 1) {
      const uc = kids[u]!;
      if (isManualEditHostNode(uc)) continue;
      const uTag = (uc.tagName || '').toLowerCase();
      if (uTag === 'script' || uTag === 'style' || uTag === 'template' || uTag === 'noscript') continue;
      const ex = uc.getAttribute(MANUAL_EDIT_SOURCE_PATH_ATTR);
      if (ex) usedPaths.add(ex);
    }
    let dynIdx = 0;
    for (let i = 0; i < kids.length; i += 1) {
      const child = kids[i]!;
      if (isManualEditHostNode(child)) continue;
      const cTag = (child.tagName || '').toLowerCase();
      if (cTag === 'script' || cTag === 'style' || cTag === 'template' || cTag === 'noscript') continue;
      let idx = dynIdx++;
      const childStaticId = getStaticManualEditOdId(child);
      if (childStaticId) {
        if (cTag !== 'svg') stampManualEditDynamicSubtree(child, childStaticId);
        continue;
      }
      let existingPath = child.getAttribute(MANUAL_EDIT_SOURCE_PATH_ATTR);
      if (!existingPath) {
        let candPath = `${prefix}/${idx}`;
        while (usedPaths.has(candPath)) {
          idx = dynIdx++;
          candPath = `${prefix}/${idx}`;
        }
        child.setAttribute(MANUAL_EDIT_SOURCE_PATH_ATTR, candPath);
        usedPaths.add(candPath);
        existingPath = candPath;
      }
      if (cTag !== 'svg') walk(child, existingPath);
    }
  };
  walk(anchorEl, `od-dyn:${anchorId}`);
}

function ensureManualEditDynamicSourcePath(el: Element): string {
  if (isManualEditHostNode(el)) return '';
  if (getStaticManualEditOdId(el)) return '';
  const existing = el.getAttribute(MANUAL_EDIT_SOURCE_PATH_ATTR);
  if (existing) return existing;
  const ownerDoc = (el as unknown as { ownerDocument?: Document }).ownerDocument;
  const bodyEl = ownerDoc?.body ?? null;
  const docRoot = ownerDoc?.documentElement ?? null;
  let cur: Element | null = el.parentElement;
  while (cur && cur !== docRoot) {
    if (isManualEditHostNode(cur)) return '';
    const ancStaticId = getStaticManualEditOdId(cur);
    if (ancStaticId) {
      stampManualEditDynamicSubtree(cur, ancStaticId);
      return el.getAttribute(MANUAL_EDIT_SOURCE_PATH_ATTR) || '';
    }
    if (bodyEl && cur === bodyEl) {
      stampManualEditDynamicSubtree(bodyEl, '__body__');
      return el.getAttribute(MANUAL_EDIT_SOURCE_PATH_ATTR) || '';
    }
    cur = cur.parentElement;
  }
  return '';
}

export function manualEditStableIdForElement(el: Element): string {
  const staticId = getStaticManualEditOdId(el);
  if (staticId) return staticId;
  const dynPath = ensureManualEditDynamicSourcePath(el);
  if (dynPath) return dynPath;
  const explicit = el.getAttribute('data-od-id');
  if (explicit) return explicit;
  const generated = el.getAttribute('data-od-runtime-id') || manualEditDomPathForElement(el);
  if (generated) el.setAttribute('data-od-runtime-id', generated);
  return generated || 'unknown';
}

export function isMeaningfulManualEditElement(el: Element, rect: Pick<DOMRect, 'width' | 'height'>): boolean {
  return isSourceMappableManualEditElement(el) && el.matches(MANUAL_EDIT_DISCOVERY_SELECTOR) && rect.width >= 4 && rect.height >= 4;
}

export function isSourceMappableManualEditElement(el: Element): boolean {
  if (isManualEditHostNode(el)) return false;
  if (getStaticManualEditOdId(el)) return true;
  if (el.hasAttribute(MANUAL_EDIT_SOURCE_PATH_ATTR)) return true;
  return ensureManualEditDynamicSourcePath(el) !== '';
}

const NON_TEXT_EDIT_TAGS = new Set([
  'img', 'svg', 'video', 'picture', 'canvas', 'hr', 'input', 'textarea', 'select',
]);
const EMPTY_TEXT_CAPABLE_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'span', 'a', 'button', 'li', 'label',
  'td', 'th', 'strong', 'em', 'b', 'i', 'u', 's', 'small', 'mark', 'code', 'kbd',
  'time', 'figcaption', 'dt', 'dd', 'summary', 'blockquote',
]);
const INERT_TEXT_TAGS = new Set(['script', 'style', 'template', 'svg', 'noscript']);

export function manualEditElementIsTextLeaf(el: Element): boolean {
  const text = (el.textContent || '').trim();
  if (!text) return false;
  return el.children.length === 0;
}

export function manualEditElementCanEditText(el: Element): boolean {
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  if (NON_TEXT_EDIT_TAGS.has(tag)) return false;
  if (!el.children || el.children.length === 0) {
    const leafText = (el.textContent || '').trim();
    return leafText !== '' || EMPTY_TEXT_CAPABLE_TAGS.has(tag);
  }
  const nonHostChildren = Array.from(el.children).filter((child) => !isManualEditHostNode(child));
  if (
    nonHostChildren.length > 0 &&
    nonHostChildren.every((child) => (child.tagName || '').toLowerCase() === 'br')
  ) {
    const brText = (el.textContent || '').trim();
    return brText !== '' || EMPTY_TEXT_CAPABLE_TAGS.has(tag);
  }
  let soleFound = false;
  let soleAmbiguous = false;
  const visit = (node: Node): void => {
    if (soleAmbiguous || !node.childNodes) return;
    for (let i = 0; i < node.childNodes.length && !soleAmbiguous; i++) {
      const child = node.childNodes[i]!;
      if (child.nodeType === 3) {
        const pTag = (child.parentElement?.tagName ?? '').toLowerCase();
        if (!INERT_TEXT_TAGS.has(pTag) && (child.nodeValue ?? '').trim() !== '') {
          if (soleFound) {
            soleAmbiguous = true;
            return;
          }
          soleFound = true;
        }
      } else if (child.nodeType === 1) {
        const cTag = ((child as Element).tagName ?? '').toLowerCase();
        if (!INERT_TEXT_TAGS.has(cTag) && !isManualEditHostNode(child as Element)) {
          visit(child);
        }
      }
    }
  };
  visit(el);
  if (soleFound && !soleAmbiguous) return true;
  if (!el.childNodes) return false;
  let directCount = 0;
  for (let i = 0; i < el.childNodes.length; i++) {
    const child = el.childNodes[i]!;
    if (child.nodeType === 3 && (child.nodeValue ?? '').trim() !== '') {
      directCount += 1;
      if (directCount > 1) return false;
    }
  }
  return directCount === 1;
}

/**
 * Classify an element in manual edit mode. Explicit `data-od-edit` always wins.
 */
export function manualEditKindForElement(el: Element): ManualEditKind {
  const explicit = el.getAttribute('data-od-edit');
  if (explicit) return explicit as ManualEditKind;
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  if (tag === 'a') return 'link';
  if (tag === 'img') return 'image';
  if (manualEditElementCanEditText(el)) return 'text';
  return 'container';
}

export function buildManualEditKeyboardGuard(): string {
  return `<script data-od-edit-keyboard-guard>(function(){
  window.__odEditGuard = window.__odEditGuard || { editingEl: null, hasPreCaptureHook: false, onCaptureKeydown: null };
  if (!window.__odEditGuard.hasPreCaptureHook) {
    window.__odEditGuard.hasPreCaptureHook = true;
    window.addEventListener('keydown', function(ev){
      var fn = window.__odEditGuard && window.__odEditGuard.onCaptureKeydown;
      if (typeof fn === 'function') fn(ev);
    }, true);
  }
  function shouldBlock(){
    var el = window.__odEditGuard && window.__odEditGuard.editingEl;
    return el && el.isConnected;
  }
  function captureFromOptions(options){
    if (options == null) return false;
    if (typeof options === 'boolean') return options;
    return !!(options && options.capture);
  }
  function onceFromOptions(options){
    if (options == null) return false;
    if (typeof options === 'boolean') return false;
    return !!(options && options.once);
  }
  function signalFromOptions(options){
    if (options == null) return null;
    if (typeof options === 'boolean') return null;
    return (options && options.signal) || null;
  }
  function removeWrappedEntry(wrapped, handler){
    for (var i = wrapped.length - 1; i >= 0; i--) {
      if (wrapped[i].handler === handler) {
        wrapped.splice(i, 1);
        return;
      }
    }
  }
  function patchTarget(target){
    var originalAdd = target.addEventListener.bind(target);
    var originalRemove = target.removeEventListener.bind(target);
    var wrapped = []; // [{ original, handler, capture }] so removeEventListener can map back to the registered wrapper
    target.addEventListener = function(type, listener, options){
      if (type === 'keydown' && typeof listener === 'function') {
        if (target === window && window.__odEditGuard && window.__odEditGuard.claimNextBridgeKeydown) {
          window.__odEditGuard.claimNextBridgeKeydown = false;
          window.__odEditGuard.onCaptureKeydown = listener;
          return;
        }
        var capture = captureFromOptions(options);
        for (var i = 0; i < wrapped.length; i++) {
          if (wrapped[i].original === listener && wrapped[i].capture === capture) return;
        }
        var once = onceFromOptions(options);
        var signal = signalFromOptions(options);
        if (signal && signal.aborted) {
          // Already aborted — browser will not register the listener; skip bookkeeping entirely
          return originalAdd(type, listener, options);
        }
        var handler = function(ev){
          if (once) removeWrappedEntry(wrapped, handler);
          if (shouldBlock() && (window.__odEditGuard.editingEl === ev.target || window.__odEditGuard.editingEl.contains(ev.target))) {
            return;
          }
          return listener.call(this, ev);
        };
        wrapped.push({ original: listener, handler: handler, capture: capture });
        if (signal) {
          signal.addEventListener('abort', function(){
            removeWrappedEntry(wrapped, handler);
          });
        }
        return originalAdd(type, handler, options);
      }
      return originalAdd(type, listener, options);
    };
    target.removeEventListener = function(type, listener, options){
      if (type === 'keydown' && typeof listener === 'function') {
        var capture = captureFromOptions(options);
        for (var i = wrapped.length - 1; i >= 0; i--) {
          var entry = wrapped[i];
          if (entry.original === listener && entry.capture === capture) {
            originalRemove(type, entry.handler, options);
            wrapped.splice(i, 1);
            return;
          }
        }
      }
      return originalRemove(type, listener, options);
    };
  }
  patchTarget(document);
  patchTarget(window);
})();</script>`;
}

export function buildManualEditBridge(enabled: boolean, parentOrigin = '*'): string {
  const safeParentOrigin =
    typeof parentOrigin === 'string' && parentOrigin.trim() && parentOrigin.trim() !== 'null'
      ? parentOrigin.trim()
      : '*';
  return `<script data-od-edit-bridge>(function(){
  var enabled = ${JSON.stringify(enabled)};
  var inspectOnly = false;
  var PARENT_ORIGIN = ${JSON.stringify(safeParentOrigin)};
  function postToParent(payload){
    if (!window.parent || window.parent === window || typeof window.parent.postMessage !== 'function') return;
    if (PARENT_ORIGIN && PARENT_ORIGIN !== '*' && PARENT_ORIGIN !== 'null') {
      try { window.parent.postMessage(payload, PARENT_ORIGIN); return; } catch (err) {}
    }
    try { window.parent.postMessage(payload, '*'); } catch (err) {}
  }
  var discoverySelector = ${JSON.stringify(MANUAL_EDIT_DISCOVERY_SELECTOR)};
  var hostNodeSelector = ${JSON.stringify(MANUAL_EDIT_HOST_NODE_SELECTOR)};
  var sourcePathAttr = ${JSON.stringify(MANUAL_EDIT_SOURCE_PATH_ATTR)};
  var styleProps = ['fontFamily','fontSize','fontWeight','color','textAlign','lineHeight','letterSpacing','width','height','minHeight','gap','flexDirection','justifyContent','alignItems','backgroundColor','opacity','padding','paddingTop','paddingRight','paddingBottom','paddingLeft','margin','marginTop','marginRight','marginBottom','marginLeft','border','borderTopWidth','borderRightWidth','borderBottomWidth','borderLeftWidth','borderStyle','borderColor','borderRadius','transform','display'];
  function isHostNode(el){
    return !!(el && el.matches && el.matches(hostNodeSelector));
  }
  function domPath(el){
    var parts = [];
    var node = el;
    while (node && node !== document.body) {
      var parent = node.parentElement;
      if (!parent) break;
      var children = Array.prototype.slice.call(parent.children).filter(function(child){ return !isHostNode(child); });
      parts.unshift(children.indexOf(node));
      node = parent;
    }
    return parts.length ? 'path-' + parts.join('-') : '';
  }
  function getStaticOdId(el){
    if (!el || !el.getAttribute) return '';
    var odId = el.getAttribute('data-od-id') || '';
    if (!odId || odId.indexOf('od-dyn-') === 0 || odId.indexOf('path-') === 0) return '';
    return odId;
  }
  function stampDynamicSubtreeUnderAnchor(anchorEl, anchorId){
    if (!anchorEl || !anchorEl.children) return;
    function walk(parent, prefix){
      var kids = parent.children;
      if (!kids) return;
      var usedPaths = {};
      var hasFreshUnstamped = false;
      for (var u = 0; u < kids.length; u++) {
        var uc = kids[u];
        if (!uc || isHostNode(uc)) continue;
        var uTag = uc.tagName ? uc.tagName.toLowerCase() : '';
        if (uTag === 'script' || uTag === 'style' || uTag === 'template' || uTag === 'noscript') continue;
        var exPath = uc.getAttribute ? uc.getAttribute(sourcePathAttr) : '';
        if (exPath) usedPaths[exPath] = 1;
        else if (!getStaticOdId(uc)) hasFreshUnstamped = true;
      }
      if (hasFreshUnstamped) parent.__odRemovedOps = {};
      var dynIdx = 0;
      for (var i = 0; i < kids.length; i++) {
        var child = kids[i];
        if (!child || isHostNode(child)) continue;
        var cTag = child.tagName ? child.tagName.toLowerCase() : '';
        if (cTag === 'script' || cTag === 'style' || cTag === 'template' || cTag === 'noscript') continue;
        var idx = dynIdx++;
        var childStaticId = getStaticOdId(child);
        if (childStaticId) {
          if (cTag !== 'svg') stampDynamicSubtreeUnderAnchor(child, childStaticId);
          continue;
        }
        var existingSp = child.getAttribute(sourcePathAttr);
        if (!existingSp) {
          var candPid = prefix + '/' + idx;
          while (usedPaths[candPid]) {
            idx = dynIdx++;
            candPid = prefix + '/' + idx;
          }
          child.setAttribute(sourcePathAttr, candPid);
          usedPaths[candPid] = 1;
          existingSp = candPid;
        }
        if (cTag !== 'svg') walk(child, existingSp);
      }
    }
    walk(anchorEl, 'od-dyn:' + anchorId);
  }
  function ensureDynamicSourcePath(el){
    if (!el || !el.getAttribute || isHostNode(el)) return '';
    if (getStaticOdId(el)) return '';
    var existing = el.getAttribute(sourcePathAttr);
    if (existing) return existing;
    var cur = el.parentElement;
    while (cur && cur !== document.documentElement) {
      if (isHostNode(cur)) return '';
      var ancStaticId = getStaticOdId(cur);
      if (ancStaticId) {
        stampDynamicSubtreeUnderAnchor(cur, ancStaticId);
        return el.getAttribute(sourcePathAttr) || '';
      }
      if (cur === document.body) {
        stampDynamicSubtreeUnderAnchor(document.body, '__body__');
        return el.getAttribute(sourcePathAttr) || '';
      }
      cur = cur.parentElement;
    }
    return '';
  }
  function stableId(el){
    var staticId = getStaticOdId(el);
    if (staticId) return staticId;
    var dynPath = ensureDynamicSourcePath(el);
    if (dynPath) return dynPath;
    var explicit = el.getAttribute('data-od-id');
    if (explicit) return explicit;
    var generated = el.getAttribute('data-od-runtime-id') || domPath(el);
    if (generated) el.setAttribute('data-od-runtime-id', generated);
    return generated || 'unknown';
  }
  function isSourceMappable(el){
    if (!el || !el.hasAttribute || isHostNode(el)) return false;
    if (getStaticOdId(el)) return true;
    if (el.hasAttribute(sourcePathAttr)) return true;
    return ensureDynamicSourcePath(el) !== '';
  }
  function isDiscoveryTarget(el){
    return !!(el && el.matches && el.matches(discoverySelector));
  }
  function isCanvasOrHotkeyCaptureNode(node){
    var el = node && node.nodeType === 3 ? node.parentElement : node;
    return !!(
      el &&
      (el.tagName === 'CANVAS' ||
        (el.closest && el.closest('canvas,[data-hidesign-hotkey-capture="true"]')))
    );
  }
  var nonTextTags = { img: 1, svg: 1, video: 1, picture: 1, canvas: 1, hr: 1, input: 1, textarea: 1, select: 1 };
  var emptyTextCapableTags = { h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1, p: 1, span: 1, a: 1, button: 1, li: 1, label: 1, td: 1, th: 1, strong: 1, em: 1, b: 1, i: 1, u: 1, s: 1, small: 1, mark: 1, code: 1, kbd: 1, time: 1, figcaption: 1, dt: 1, dd: 1, summary: 1, blockquote: 1 };
  var inertTextSubtreeTags = { script: 1, style: 1, template: 1, svg: 1, noscript: 1 };
  function findSoleMeaningfulTextNode(el){
    var found = null;
    var ambiguous = false;
    function visit(node){
      if (ambiguous || !node) return;
      var cNodes = node.childNodes;
      if (!cNodes) return;
      for (var i = 0; i < cNodes.length && !ambiguous; i++) {
        var child = cNodes[i];
        if (!child) continue;
        if (child.nodeType === 3) {
          var pTag = child.parentElement && child.parentElement.tagName ? child.parentElement.tagName.toLowerCase() : '';
          if (!inertTextSubtreeTags[pTag] && String(child.nodeValue || '').trim() !== '') {
            if (found) { ambiguous = true; return; }
            found = child;
          }
        } else if (child.nodeType === 1) {
          var cTag = child.tagName ? child.tagName.toLowerCase() : '';
          if (!inertTextSubtreeTags[cTag] && !isHostNode(child)) visit(child);
        }
      }
    }
    visit(el);
    return ambiguous ? null : found;
  }
  function findSoleDirectTextNode(el){
    if (!el || !el.childNodes) return null;
    var found = null;
    var cNodes = el.childNodes;
    for (var i = 0; i < cNodes.length; i++) {
      var child = cNodes[i];
      if (!child || child.nodeType !== 3) continue;
      if (String(child.nodeValue || '').trim() !== '') {
        if (found) return null;
        found = child;
      }
    }
    return found;
  }
  function replaceTextNodePreservingSpace(textNode, nextVal){
    if (!textNode) return;
    var raw = String(textNode.nodeValue || '');
    var cleanNext = String(nextVal == null ? '' : nextVal).replace(/\\r\\n?/g, ' ');
    if (!cleanNext) { textNode.nodeValue = ''; return; }
    var leading = /^\\s/.test(raw) && textNode.previousSibling ? ' ' : '';
    var trailing = /\\s$/.test(raw) && textNode.nextSibling ? ' ' : '';
    textNode.nodeValue = leading + cleanNext + trailing;
  }
  var literalWhitespaceTags = { pre: 1, code: 1, textarea: 1 };
  function hasOnlyBrChildren(el){
    if (!el || !el.children || el.children.length === 0) return false;
    var brCount = 0;
    for (var i = 0; i < el.children.length; i++) {
      var c = el.children[i];
      if (!c || isHostNode(c)) continue;
      var cTag = c.tagName ? c.tagName.toLowerCase() : '';
      if (cTag !== 'br') return false;
      brCount++;
    }
    return brCount > 0;
  }
  function readEditableDomText(node, preserveTrailingBreak){
    if (!node) return '';
    var nTag = node.tagName ? node.tagName.toLowerCase() : '';
    if (literalWhitespaceTags[nTag]) {
      return String(node.textContent || '').replace(/\\r\\n?/g, '\\n');
    }
    if (!node.children || node.children.length === 0) {
      var rawLeaf = String(node.textContent || '').replace(/\\r\\n?/g, '\\n');
      if (preserveTrailingBreak && rawLeaf.indexOf('\\n') >= 0) return rawLeaf;
      return rawLeaf.trim();
    }
    var buf = '';
    function walkText(cur){
      var cNodes = cur && cur.childNodes;
      if (!cNodes) return;
      for (var i = 0; i < cNodes.length; i++) {
        var ch = cNodes[i];
        if (!ch) continue;
        if (ch.nodeType === 3) {
          buf += String(ch.nodeValue || '');
        } else if (ch.nodeType === 1 && !isHostNode(ch)) {
          var ct = ch.tagName ? ch.tagName.toLowerCase() : '';
          if (ct === 'br') {
            buf += '\\n';
          } else if (ct === 'div' || ct === 'p') {
            if (buf.length > 0 && buf.charAt(buf.length - 1) !== '\\n') buf += '\\n';
            walkText(ch);
          } else if (!inertTextSubtreeTags[ct]) {
            walkText(ch);
          }
        }
      }
    }
    walkText(node);
    var norm = buf.replace(/\\r\\n?/g, '\\n');
    var lines = norm.split('\\n');
    for (var li = 0; li < lines.length; li++) {
      lines[li] = lines[li].replace(/[ \\t]+/g, ' ').trim();
    }
    var joined = lines.join('\\n');
    return preserveTrailingBreak ? joined : joined.replace(/^\\n+|\\n+$/g, '');
  }
  function makeDomTextNode(str){
    if (document.createTextNode) return document.createTextNode(str);
    var holder = document.createElement('span');
    holder.textContent = str;
    return holder.childNodes && holder.childNodes[0] ? holder.childNodes[0] : holder;
  }
  function writeMultilineDomText(el, rawVal){
    if (!el) return;
    var val = String(rawVal == null ? '' : rawVal).replace(/\\r\\n?/g, '\\n');
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (val.indexOf('\\n') === -1 || literalWhitespaceTags[tag] || !document.createElement) {
      el.textContent = val;
      return;
    }
    el.textContent = '';
    var lines = val.split('\\n');
    for (var i = 0; i < lines.length; i++) {
      if (i > 0) el.appendChild(document.createElement('br'));
      if (lines[i].length > 0) el.appendChild(makeDomTextNode(lines[i]));
    }
  }
  function removeNodeCompat(parent, node){
    if (!parent || !node) return;
    if (typeof parent.removeChild === 'function') {
      parent.removeChild(node);
      return;
    }
    if (typeof node.remove === 'function') {
      node.remove();
      return;
    }
    if (parent.childNodes && Array.isArray(parent.childNodes)) {
      var idx = parent.childNodes.indexOf(node);
      if (idx >= 0) parent.childNodes.splice(idx, 1);
      node.parentElement = null;
    }
  }
  function insertNodeBeforeCompat(parent, newNode, refNode){
    if (!parent || !newNode) return;
    if (!refNode) {
      parent.appendChild(newNode);
      return;
    }
    if (typeof parent.insertBefore === 'function') {
      parent.insertBefore(newNode, refNode);
      return;
    }
    if (parent.childNodes && Array.isArray(parent.childNodes)) {
      var idx = parent.childNodes.indexOf(refNode);
      newNode.parentElement = parent;
      if (idx >= 0) parent.childNodes.splice(idx, 0, newNode);
      else parent.childNodes.push(newNode);
      return;
    }
    parent.appendChild(newNode);
  }
  function collectDirectTextSlots(el){
    var buckets = [{ slot: 0, nodes: [], rawParts: [] }];
    var elementAnchors = [];
    var cNodes = el && el.childNodes ? el.childNodes : [];
    var curSlot = 0;
    for (var i = 0; i < cNodes.length; i++) {
      var ch = cNodes[i];
      if (!ch) continue;
      if (ch.nodeType === 1) {
        if (isHostNode(ch)) continue;
        var ct = ch.tagName ? ch.tagName.toLowerCase() : '';
        if (ct === 'br') {
          buckets[curSlot].nodes.push(ch);
          buckets[curSlot].rawParts.push('\\n');
        } else {
          elementAnchors.push(ch);
          curSlot++;
          buckets.push({ slot: curSlot, nodes: [], rawParts: [] });
        }
      } else if (ch.nodeType === 3) {
        buckets[curSlot].nodes.push(ch);
        buckets[curSlot].rawParts.push(String(ch.nodeValue || ''));
      }
    }
    var slots = [];
    var nonEmpty = [];
    if (elementAnchors.length > 0) {
      for (var b = 0; b < buckets.length; b++) {
        var rawText = buckets[b].rawParts.join('');
        var lines = rawText.replace(/\\r\\n?/g, '\\n').split('\\n');
        for (var li = 0; li < lines.length; li++) {
          lines[li] = lines[li].replace(/[ \\t]+/g, ' ').trim();
        }
        var text = lines.join('\\n').replace(/^\\n+|\\n+$/g, '');
        var entry = {
          slot: b,
          nodes: buckets[b].nodes,
          rawText: rawText,
          text: text,
          refAnchor: elementAnchors[b] || null,
          totalAnchors: elementAnchors.length
        };
        slots.push(entry);
        if (text !== '') nonEmpty.push(entry);
      }
    }
    return { slots: slots, nonEmpty: nonEmpty, elementAnchors: elementAnchors };
  }
  var initialMetaCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  function getCachedInitialMeta(el){
    if (!el) return null;
    return initialMetaCache ? (initialMetaCache.get(el) || null) : (el.__odInitialEditMeta || null);
  }
  function writeDirectTextSlotInDom(el, slotIndex, rawVal, prevRawHint){
    if (!el || slotIndex < 0) return;
    var info = collectDirectTextSlots(el);
    if (info.elementAnchors.length === 0 || slotIndex >= info.slots.length) return;
    var slotInfo = info.slots[slotIndex];
    var rawBasis = typeof prevRawHint === 'string' ? prevRawHint : slotInfo.rawText;
    var valStr = String(rawVal == null ? '' : rawVal).replace(/\\r\\n?/g, '\\n');
    var hasLeading = slotIndex > 0 && ((rawBasis.length > 0 && /^\\s/.test(rawBasis)) || /^[ \\t]/.test(valStr));
    var hasTrailing = slotIndex < info.elementAnchors.length && ((rawBasis.length > 0 && /\\s$/.test(rawBasis)) || /[ \\t]$/.test(valStr));
    for (var r = 0; r < slotInfo.nodes.length; r++) {
      removeNodeCompat(el, slotInfo.nodes[r]);
    }
    var cleanVal = valStr.replace(/^\\n+|\\n+$/g, '');
    if (!cleanVal.trim()) return;
    var lines = cleanVal.split('\\n');
    for (var i = 0; i < lines.length; i++) {
      if (i > 0 && document.createElement) {
        insertNodeBeforeCompat(el, document.createElement('br'), slotInfo.refAnchor);
      }
      var prefix = (i === 0 && hasLeading) ? ' ' : '';
      var suffix = (i === lines.length - 1 && hasTrailing) ? ' ' : '';
      var lineStr = prefix + lines[i].trim() + suffix;
      if (lineStr.length > 0) {
        insertNodeBeforeCompat(el, makeDomTextNode(lineStr), slotInfo.refAnchor);
      }
    }
  }
  function editableTextInfo(el){
    if (!el) return { canEdit: false, hasSegments: false, mode: 'none', textNode: null, text: '', segments: [] };
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (nonTextTags[tag]) return { canEdit: false, hasSegments: false, mode: 'none', textNode: null, text: '', segments: [] };
    var kids = el.children ? el.children.length : 0;
    if (kids === 0) {
      var leafText = readEditableDomText(el, false);
      if (leafText !== '' || emptyTextCapableTags[tag]) {
        return { canEdit: true, hasSegments: false, mode: 'leaf', textNode: null, text: leafText, segments: [] };
      }
      return { canEdit: false, hasSegments: false, mode: 'none', textNode: null, text: '', segments: [] };
    }
    if (hasOnlyBrChildren(el)) {
      var brText = readEditableDomText(el, false);
      if (brText !== '' || emptyTextCapableTags[tag]) {
        return { canEdit: true, hasSegments: false, mode: 'br', textNode: null, text: brText, segments: [] };
      }
      return { canEdit: false, hasSegments: false, mode: 'none', textNode: null, text: '', segments: [] };
    }
    var slotInfo = collectDirectTextSlots(el);
    var cachedMeta = getCachedInitialMeta(el);
    var initSegs = cachedMeta && cachedMeta.initialTextSegments ? cachedMeta.initialTextSegments : null;
    if (slotInfo.elementAnchors.length > 0 && initSegs && Object.keys(initSegs).length >= 2) {
      var keptSegments = [];
      for (var si = 0; si < slotInfo.slots.length; si++) {
        var sl = slotInfo.slots[si];
        if (sl.text !== '' || Object.prototype.hasOwnProperty.call(initSegs, sl.slot)) {
          keptSegments.push(sl);
        }
      }
      if (keptSegments.length >= 2) {
        return { canEdit: false, hasSegments: true, mode: 'segments', textNode: null, text: '', segments: keptSegments };
      }
    }
    var tNode = findSoleMeaningfulTextNode(el) || findSoleDirectTextNode(el);
    if (tNode) {
      return { canEdit: true, hasSegments: false, mode: 'node', textNode: tNode, text: String(tNode.nodeValue || '').trim(), segments: [] };
    }
    if (slotInfo.nonEmpty.length >= 2) {
      return { canEdit: false, hasSegments: true, mode: 'segments', textNode: null, text: '', segments: slotInfo.nonEmpty };
    }
    return { canEdit: false, hasSegments: false, mode: 'none', textNode: null, text: '', segments: [] };
  }
  function inferKind(el){
    var explicit = el.getAttribute('data-od-edit');
    if (explicit) return explicit;
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'a') return 'link';
    if (tag === 'img') return 'image';
    var tInfo = editableTextInfo(el);
    if (tInfo.canEdit) return 'text';
    return 'container';
  }
  function labelFor(el, id, kind){
    var explicit = el.getAttribute('data-od-label');
    if (explicit) return explicit;
    var tag = el.tagName ? el.tagName.toLowerCase() : 'element';
    var text = (el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (text) return text.slice(0, 42);
    if (kind === 'image') return el.getAttribute('alt') || id;
    return tag + ' #' + id;
  }
  var keyAttrPriority = ['data-id', 'data-key', 'data-item-id', 'data-row-id', 'data-track-id', 'data-task-id', 'data-card-id', 'id'];
  function extractItemKey(el){
    var cur = el;
    var depth = 0;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (getStaticOdId(cur)) break;
      if (cur.getAttribute) {
        for (var i = 0; i < keyAttrPriority.length; i++) {
          var k = keyAttrPriority[i];
          var v = cur.getAttribute(k);
          if (v && v.trim() !== '') {
            if (k === 'id' && v.indexOf('od-') === 0) continue;
            return { attr: k, value: v.trim(), depthUp: depth };
          }
        }
      }
      cur = cur.parentElement;
      depth++;
    }
    return undefined;
  }
  function parseInlineStyleKebab(rawStyle){
    var out = {};
    if (!rawStyle) return undefined;
    var parts = String(rawStyle).split(';');
    var count = 0;
    for (var i = 0; i < parts.length; i++) {
      var idx = parts[i].indexOf(':');
      if (idx <= 0) continue;
      var k = parts[i].slice(0, idx).trim().toLowerCase();
      var v = parts[i].slice(idx + 1).trim();
      if (k && v) {
        out[k] = v;
        count++;
      }
    }
    return count > 0 ? out : undefined;
  }
  function captureInitialMeta(el, tInfo){
    if (!el) return { initialText: undefined, initialTextSegments: undefined, initialInlineStyles: undefined, initialAttributes: undefined, itemKey: undefined };
    var cached = getCachedInitialMeta(el);
    if (cached) return cached;
    var initTxt = tInfo.canEdit
      ? tInfo.text
      : (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 180);
    var initSegs = undefined;
    if (tInfo.hasSegments && tInfo.segments && tInfo.segments.length > 0) {
      initSegs = {};
      for (var i = 0; i < tInfo.segments.length; i++) {
        initSegs[tInfo.segments[i].slot] = tInfo.segments[i].text;
      }
    }
    var initStyles = el.getAttribute ? parseInlineStyleKebab(el.getAttribute('style')) : undefined;
    var initAttrs = undefined;
    if (el.getAttribute) {
      var trackedAttrs = ['href', 'src', 'alt', 'placeholder'];
      var attrBag = {};
      var attrCount = 0;
      for (var ai = 0; ai < trackedAttrs.length; ai++) {
        var ak = trackedAttrs[ai];
        var av = el.getAttribute(ak);
        if (av != null && av !== '') {
          attrBag[ak] = av;
          attrCount++;
        }
      }
      if (attrCount > 0) initAttrs = attrBag;
    }
    var meta = {
      initialText: initTxt || undefined,
      initialTextSegments: initSegs,
      initialInlineStyles: initStyles,
      initialAttributes: initAttrs,
      itemKey: extractItemKey(el)
    };
    if (initialMetaCache) initialMetaCache.set(el, meta);
    else el.__odInitialEditMeta = meta;
    return meta;
  }
  function attrsFor(el){
    var attrs = {};
    for (var i = 0; i < el.attributes.length; i++) {
      var attr = el.attributes[i];
      if (
        !attr ||
        attr.name.indexOf('data-od-runtime') === 0 ||
        attr.name === 'data-od-edit-selected' ||
        attr.name === sourcePathAttr
      ) continue;
      attrs[attr.name] = attr.value;
    }
    return attrs;
  }
  function stylesFor(el){
    var computed = window.getComputedStyle(el);
    var styles = {};
    styleProps.forEach(function(prop){ styles[prop] = el.style[prop] || computed[prop] || ''; });
    return styles;
  }
  function isDisplayContents(el){
    if (!el) return false;
    try {
      var cs = window.getComputedStyle(el);
      return !!(cs && cs.display === 'contents');
    } catch (e) {
      return false;
    }
  }
  function rawRectFor(el){
    if (!el || !el.getBoundingClientRect) return null;
    var rect = el.getBoundingClientRect();
    if ((rect.width > 0 || rect.height > 0) || !isDisplayContents(el)) {
      return rect;
    }
    try {
      if (typeof document.createRange === 'function') {
        var rng = document.createRange();
        rng.selectNodeContents(el);
        if (typeof rng.getBoundingClientRect === 'function') {
          var rr = rng.getBoundingClientRect();
          if (rr && (rr.width > 0 || rr.height > 0)) return rr;
        }
      }
    } catch (e) {}
    if (el.children && el.children.length > 0) {
      var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (var i = 0; i < el.children.length; i++) {
        var ch = el.children[i];
        if (!ch || isHostNode(ch)) continue;
        var cr = rawRectFor(ch);
        if (!cr || (cr.width <= 0 && cr.height <= 0)) continue;
        var lx = typeof cr.left === 'number' ? cr.left : cr.x;
        var ty = typeof cr.top === 'number' ? cr.top : cr.y;
        if (lx < minX) minX = lx;
        if (ty < minY) minY = ty;
        if (lx + cr.width > maxX) maxX = lx + cr.width;
        if (ty + cr.height > maxY) maxY = ty + cr.height;
      }
      if (minX < Infinity && maxX > minX && maxY > minY) {
        return { x: minX, y: minY, left: minX, top: minY, width: maxX - minX, height: maxY - minY };
      }
    }
    return rect;
  }
  function rectFor(el){
    var rect = rawRectFor(el);
    if (!rect) return null;
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    };
  }
  function computedSummaryFor(el){
    var computed = window.getComputedStyle(el);
    return {
      display: computed.display || '',
      position: computed.position || '',
      fontFamily: computed.fontFamily || '',
      fontSize: computed.fontSize || '',
      fontWeight: computed.fontWeight || '',
      lineHeight: computed.lineHeight || '',
      letterSpacing: computed.letterSpacing || '',
      color: computed.color || '',
      backgroundColor: computed.backgroundColor || '',
      borderColor: computed.borderColor || '',
      borderRadius: computed.borderRadius || '',
      padding: computed.padding || '',
      margin: computed.margin || ''
    };
  }
  function siblingRectsFor(el){
    var parent = el && el.parentElement;
    if (!parent) return [];
    return Array.prototype.slice.call(parent.children)
      .filter(function(child){ return child !== el && !isHostNode(child); })
      .map(rectFor)
      .filter(Boolean)
      .slice(0, 24);
  }
  function alignmentGuidesFor(rect, parentRect){
    var guides = [];
    if (!rect) return guides;
    guides.push({ orientation: 'vertical', position: rect.x, label: 'left' });
    guides.push({ orientation: 'vertical', position: rect.x + Math.round(rect.width / 2), label: 'center' });
    guides.push({ orientation: 'vertical', position: rect.x + rect.width, label: 'right' });
    guides.push({ orientation: 'horizontal', position: rect.y, label: 'top' });
    guides.push({ orientation: 'horizontal', position: rect.y + Math.round(rect.height / 2), label: 'middle' });
    guides.push({ orientation: 'horizontal', position: rect.y + rect.height, label: 'bottom' });
    if (parentRect) {
      guides.push({ orientation: 'vertical', position: parentRect.x + Math.round(parentRect.width / 2), label: 'parent center' });
      guides.push({ orientation: 'horizontal', position: parentRect.y + Math.round(parentRect.height / 2), label: 'parent middle' });
    }
    return guides;
  }
  function measurementsFor(rect, parentRect, siblings){
    var measurements = [];
    if (!rect || !parentRect) return measurements;
    measurements.push({
      label: 'left',
      value: Math.max(0, Math.round(rect.x - parentRect.x)),
      orientation: 'horizontal',
      from: parentRect,
      to: rect
    });
    measurements.push({
      label: 'top',
      value: Math.max(0, Math.round(rect.y - parentRect.y)),
      orientation: 'vertical',
      from: parentRect,
      to: rect
    });
    measurements.push({
      label: 'right',
      value: Math.max(0, Math.round(parentRect.x + parentRect.width - rect.x - rect.width)),
      orientation: 'horizontal',
      from: rect,
      to: parentRect
    });
    measurements.push({
      label: 'bottom',
      value: Math.max(0, Math.round(parentRect.y + parentRect.height - rect.y - rect.height)),
      orientation: 'vertical',
      from: rect,
      to: parentRect
    });
    var nearest = (siblings || [])
      .map(function(sibling){
        var horizontalGap = sibling.x >= rect.x + rect.width
          ? sibling.x - rect.x - rect.width
          : rect.x >= sibling.x + sibling.width
            ? rect.x - sibling.x - sibling.width
            : null;
        var verticalGap = sibling.y >= rect.y + rect.height
          ? sibling.y - rect.y - rect.height
          : rect.y >= sibling.y + sibling.height
            ? rect.y - sibling.y - sibling.height
            : null;
        var gap = horizontalGap !== null ? horizontalGap : verticalGap;
        return gap === null ? null : { sibling: sibling, gap: Math.round(gap), orientation: horizontalGap !== null ? 'horizontal' : 'vertical' };
      })
      .filter(Boolean)
      .sort(function(a, b){ return a.gap - b.gap; })[0];
    if (nearest) {
      measurements.push({
        label: 'nearest',
        value: Math.max(0, nearest.gap),
        orientation: nearest.orientation,
        from: rect,
        to: nearest.sibling
      });
    }
    return measurements;
  }
  function isLayoutContainer(el){
    var display = window.getComputedStyle(el).display || '';
    if (display.indexOf('flex') >= 0 || display.indexOf('grid') >= 0) return true;
    return hasOwnDisplayHiddenState(el) && inferKind(el) === 'container';
  }
  function isInactiveStateViewSlot(node){
    if (!node || !node.getAttribute) return false;
    var slotState = node.getAttribute('data-hidesign-state-view');
    if (!slotState) return false;
    var docEl = document.documentElement;
    var activeState = (docEl && docEl.getAttribute && docEl.getAttribute('data-hidesign-state')) || 'populated';
    var isNative = !docEl || !docEl.getAttribute || docEl.getAttribute('data-hidesign-state-native') !== 'false';
    if (!isNative && activeState !== 'populated') return true;
    return slotState !== activeState;
  }
  function hasOwnDisplayHiddenState(el){
    var computed = window.getComputedStyle(el);
    return computed.display === 'none' || el.hasAttribute('hidden') || isInactiveStateViewSlot(el);
  }
  function hasHiddenAncestorDisplayState(el){
    var node = el;
    while (node && node !== document.documentElement) {
      if (hasOwnDisplayHiddenState(node)) return true;
      node = node.parentElement;
    }
    return false;
  }
  function isHiddenTarget(el, rect){
    var targetVisibility = window.getComputedStyle(el).visibility;
    if (targetVisibility === 'hidden' || targetVisibility === 'collapse') return true;
    return hasHiddenAncestorDisplayState(el);
  }
  function isTransparentCssVal(raw){
    if (!raw) return true;
    var s = String(raw).trim().toLowerCase();
    if (!s || s === 'transparent' || s === 'none' || s === 'rgba(0, 0, 0, 0)' || s === 'rgba(0,0,0,0)') return true;
    var m = s.match(/^(?:rgba|hsla)\\([^)]*,\\s*([\\d.]+%?)\\s*\\)$/) || s.match(/^[a-z]+\\([^)]*\\/\\s*([\\d.]+%?)\\s*\\)$/);
    if (m) {
      var a = m[1].charAt(m[1].length - 1) === '%' ? parseFloat(m[1]) / 100 : parseFloat(m[1]);
      return !isNaN(a) && a <= 0;
    }
    return false;
  }
  function hasVisibleOwnBoxStyle(el){
    try {
      var cs = window.getComputedStyle(el);
      if (!cs) return false;
      if (!isTransparentCssVal(cs.backgroundColor)) return true;
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
      if (cs.boxShadow && cs.boxShadow !== 'none') return true;
      var sides = [
        [cs.borderTopStyle, cs.borderTopWidth, cs.borderTopColor],
        [cs.borderRightStyle, cs.borderRightWidth, cs.borderRightColor],
        [cs.borderBottomStyle, cs.borderBottomWidth, cs.borderBottomColor],
        [cs.borderLeftStyle, cs.borderLeftWidth, cs.borderLeftColor]
      ];
      for (var si = 0; si < sides.length; si++) {
        var st = String(sides[si][0] || '').trim().toLowerCase();
        var sw = parseFloat(sides[si][1] || '0');
        var sc = sides[si][2] || cs.borderColor || '';
        if (st && st !== 'none' && !isNaN(sw) && sw > 0 && !isTransparentCssVal(sc)) return true;
      }
      var bStyle = (cs.borderStyle || '').trim().toLowerCase();
      var bColor = cs.borderColor || '';
      if (bStyle && bStyle !== 'none' && !isTransparentCssVal(bColor)) {
        var widths = [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth, cs.borderWidth];
        for (var i = 0; i < widths.length; i++) {
          var w = parseFloat(widths[i] || '0');
          if (!isNaN(w) && w > 0) return true;
        }
      }
      var oStyle = (cs.outlineStyle || '').trim().toLowerCase();
      var oWidth = parseFloat(cs.outlineWidth || '0');
      if (oStyle && oStyle !== 'none' && !isNaN(oWidth) && oWidth > 0 && !isTransparentCssVal(cs.outlineColor || '')) {
        return true;
      }
    } catch (e) {}
    return false;
  }
  var ownItemAttrs = ['data-id', 'data-key', 'data-item-id', 'data-row-id', 'data-track-id', 'data-task-id', 'data-card-id', 'data-index', 'onclick', 'tabindex'];
  var semanticItemRoles = { row: 1, listitem: 1, option: 1, tab: 1, button: 1, menuitem: 1 };
  function isRepeatedListRowDiv(el){
    if (!el || !el.getAttribute) return false;
    for (var i = 0; i < ownItemAttrs.length; i++) {
      var v = el.getAttribute(ownItemAttrs[i]);
      if (v != null && String(v).trim() !== '') return true;
    }
    var role = String(el.getAttribute('role') || '').trim().toLowerCase();
    if (role && semanticItemRoles[role]) return true;
    var firstCls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/)[0] : '';
    var parent = el.parentElement;
    if (firstCls && parent && parent.children && parent.children.length >= 2) {
      var sameClsSiblings = 0;
      for (var k = 0; k < parent.children.length; k++) {
        var sib = parent.children[k];
        if (!sib || isHostNode(sib) || !sib.tagName || sib.tagName.toLowerCase() !== 'div') continue;
        var sCls = typeof sib.className === 'string' ? sib.className.trim().split(/\\s+/)[0] : '';
        if (sCls === firstCls) {
          sameClsSiblings++;
          if (sameClsSiblings >= 2) return true;
        }
      }
    }
    return false;
  }
  function isUnstyledWrapperDiv(el, ckind, tInfo){
    if (!el || !el.tagName || el.tagName.toLowerCase() !== 'div') return false;
    if (ckind !== 'container') return false;
    if (tInfo && tInfo.hasSegments) return false;
    if (!el.children || el.children.length === 0) return false;
    if (isRepeatedListRowDiv(el)) return false;
    return !hasVisibleOwnBoxStyle(el);
  }
  function ancestorsFor(el){
    var out = [];
    var cur = el && el.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (!isHostNode(cur) && isSourceMappable(cur) && isDiscoveryTarget(cur)) {
        var cid = stableId(cur);
        var ckind = inferKind(cur);
        out.unshift({
          id: cid,
          tagName: cur.tagName ? cur.tagName.toLowerCase() : 'element',
          kind: ckind,
          label: labelFor(cur, cid, ckind)
        });
      }
      cur = cur.parentElement;
    }
    return out.slice(-10);
  }
  function childrenFor(el){
    var out = [];
    function collect(parent){
      var kids = parent && parent.children;
      if (!kids) return;
      for (var i = 0; i < kids.length && out.length < 24; i++) {
        var child = kids[i];
        if (!child || isHostNode(child)) continue;
        var dispContents = isDisplayContents(child);
        var cRect = rawRectFor(child);
        if (isHiddenTarget(child, cRect)) continue;
        if (!dispContents && cRect && cRect.width <= 0 && cRect.height <= 0) continue;
        var cTag = child.tagName ? child.tagName.toLowerCase() : '';
        if (dispContents && child.children && child.children.length > 0) {
          collect(child);
          continue;
        }
        if (isSourceMappable(child) && isDiscoveryTarget(child)) {
          var cid = stableId(child);
          var ckind = inferKind(child);
          var ctInfo = editableTextInfo(child);
          if (isUnstyledWrapperDiv(child, ckind, ctInfo)) {
            var beforeLen = out.length;
            collect(child);
            if (out.length === beforeLen && (!cRect || (cRect.width >= 4 && cRect.height >= 4))) {
              out.push({
                id: cid,
                tagName: cTag || 'element',
                kind: ckind,
                label: labelFor(child, cid, ckind)
              });
            }
          } else {
            out.push({
              id: cid,
              tagName: cTag || 'element',
              kind: ckind,
              label: labelFor(child, cid, ckind)
            });
          }
        } else {
          if (cTag !== 'svg') collect(child);
        }
      }
    }
    collect(el);
    return out;
  }
  function targetFrom(el, includeOuterHtml){
    var rect = rawRectFor(el) || el.getBoundingClientRect();
    var ownRect = rectFor(el);
    var parentRect = rectFor(el.parentElement);
    var siblingRects = siblingRectsFor(el);
    var kind = inferKind(el);
    var tInfo = editableTextInfo(el);
    var initMeta = captureInitialMeta(el, tInfo);
    var id = stableId(el);
    var hidden = isHiddenTarget(el, rect);
    var tag = el.tagName ? el.tagName.toLowerCase() : 'element';
    var fields = {};
    if (kind === 'link') {
      fields.text = tInfo.canEdit ? tInfo.text : (el.textContent || '').trim();
      fields.href = el.getAttribute('href') || '';
    } else if (kind === 'image') {
      fields.src = el.getAttribute('data-hd-res') || el.getAttribute('src') || '';
      fields.alt = el.getAttribute('alt') || '';
    } else {
      fields.text = tInfo.canEdit ? tInfo.text : (el.textContent || '').trim();
    }
    if (tInfo.hasSegments && tInfo.segments && tInfo.segments.length >= 2) {
      fields.textSegments = tInfo.segments.map(function(seg){
        return { slot: seg.slot, text: seg.text };
      });
    }
    if (tag === 'input' || tag === 'textarea') {
      fields.placeholder = el.getAttribute('placeholder') || '';
    }
    var pDisp = '';
    var pFlexDir = '';
    var sibIdx = 0;
    var sibCount = 1;
    if (el.parentElement) {
      try {
        var pcs = window.getComputedStyle ? window.getComputedStyle(el.parentElement) : null;
        if (pcs) {
          pDisp = pcs.display || '';
          pFlexDir = pcs.flexDirection || '';
        }
      } catch (e) {}
      var pKids = Array.prototype.slice.call(el.parentElement.children || []).filter(function(c){
        if (!c || isHostNode(c)) return false;
        var ct = c.tagName ? c.tagName.toLowerCase() : '';
        return ct !== 'script' && ct !== 'style' && ct !== 'template' && ct !== 'noscript';
      });
      sibCount = pKids.length || 1;
      var foundIdx = pKids.indexOf(el);
      sibIdx = foundIdx >= 0 ? foundIdx : 0;
    }
    var targetPayload = {
      id: id,
      kind: kind,
      label: labelFor(el, id, kind),
      tagName: tag,
      className: typeof el.className === 'string' ? el.className : '',
      text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 180),
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      fields: fields,
      attributes: attrsFor(el),
      styles: stylesFor(el),
      computedSummary: computedSummaryFor(el),
      parentRect: parentRect,
      siblingRects: siblingRects,
      measurements: measurementsFor(ownRect, parentRect, siblingRects),
      alignmentGuides: alignmentGuidesFor(ownRect, parentRect),
      isLayoutContainer: isLayoutContainer(el),
      parentDisplay: pDisp,
      parentFlexDirection: pFlexDir,
      siblingIndex: sibIdx,
      siblingCount: sibCount,
      isHidden: hidden,
      canEditText: tInfo.canEdit,
      initialText: initMeta.initialText,
      initialTextSegments: initMeta.initialTextSegments,
      initialInlineStyles: initMeta.initialInlineStyles,
      initialAttributes: initMeta.initialAttributes,
      itemKey: initMeta.itemKey,
      ancestors: includeOuterHtml ? ancestorsFor(el) : undefined,
      children: includeOuterHtml ? childrenFor(el) : undefined,
      outerHtml: includeOuterHtml ? (el.outerHTML || '').replace(/\\sdata-od-runtime-id="[^"]*"/g, '').replace(/\\sdata-od-source-path="[^"]*"/g, '').replace(/\\sdata-od-id="(?:path-|od-dyn-)[^"]*"/g, '').replace(/\\sdata-od-edit-selected="[^"]*"/g, '') : ''
    };
    if (isCanvasOrHotkeyCaptureNode(el)) {
      targetPayload.capturesHotkeys = true;
    }
    return targetPayload;
  }
  function allTargets(){
    var nodes = document.body ? document.body.querySelectorAll(discoverySelector) : [];
    var targets = [];
    for (var i = 0; i < nodes.length; i++) {
      var rect = rawRectFor(nodes[i]) || nodes[i].getBoundingClientRect();
      if (!isSourceMappable(nodes[i])) continue;
      if (!isHiddenTarget(nodes[i], rect) && (rect.width < 4 || rect.height < 4)) continue;
      targets.push(targetFrom(nodes[i], false));
    }
    return targets;
  }
  function postTargets(){
    if (!enabled) return;
    postToParent({ type: 'od-edit-targets', targets: allTargets() });
  }
  var lastHoverId = null;
  var lastHoverEl = null;
  var guidesEnabled = true;
  var selectedTargetId = null;
  var selectedTargetIds = [];
  var flowReorderMode = false;
  // Free drag-to-reposition state. pointerdown records a pending drag; once the
  // pointer moves past DRAG_THRESHOLD it becomes an active drag that writes an
  // inline translate() the same way the inspector writes any style, so the
  // panel's Save persists it. justDragged suppresses the click that follows a
  // drag (so the drop doesn't also select / enter text-edit).
  var DRAG_THRESHOLD = 4;
  var dragPending = null;
  var justDragged = false;
  var justDraggedTimer = 0;
  var dragRafId = 0;
  var hoverRafId = 0;
  var pendingHoverEl = null;
  var pendingHoverRelationOnly = false;
  var dragGuideNodes = null;
  var scheduleGuideFrame = window.requestAnimationFrame
    ? window.requestAnimationFrame.bind(window)
    : function(cb){ return setTimeout(cb, 16); };
  var cancelGuideFrame = window.cancelAnimationFrame
    ? window.cancelAnimationFrame.bind(window)
    : function(id){ clearTimeout(id); };
  function hasTransformedAncestor(el){
    var cur = el && el.parentElement;
    while (cur && cur !== document.documentElement) {
      try {
        var cs = window.getComputedStyle(cur);
        if (cs) {
          if (cs.transform && cs.transform !== 'none') return true;
          if (cs.zoom && cs.zoom !== '1' && cs.zoom !== 'normal') return true;
        }
      } catch (e) {}
      cur = cur.parentElement;
    }
    return false;
  }
  function cancelPendingHover(){
    if (hoverRafId) {
      cancelGuideFrame(hoverRafId);
      hoverRafId = 0;
    }
    pendingHoverEl = null;
    pendingHoverRelationOnly = false;
  }
  function readTranslateBase(el){
    // Split the element's existing inline transform into a non-translate
    // prefix (rotate/scale/etc. we preserve) and the translate() we manage.
    var raw = (el.style && el.style.transform) || '';
    var base = { prefix: '', tx: 0, ty: 0 };
    var m = raw.match(/translate\\(\\s*(-?[\\d.]+)px\\s*,\\s*(-?[\\d.]+)px\\s*\\)/);
    if (m) {
      base.tx = parseFloat(m[1]) || 0;
      base.ty = parseFloat(m[2]) || 0;
      base.prefix = raw.replace(m[0], '').replace(/\\s+/g, ' ').trim();
    } else if (raw && raw !== 'none') {
      base.prefix = raw.trim();
    }
    return base;
  }
  function composeTransform(prefix, tx, ty){
    var t = 'translate(' + Math.round(tx) + 'px, ' + Math.round(ty) + 'px)';
    return prefix ? (prefix + ' ' + t) : t;
  }
  function clearHoverTracking(){
    cancelPendingHover();
    lastHoverId = null;
    lastHoverEl = null;
  }
  function ensureGuidesLayer(){
    var layer = document.querySelector('[data-od-edit-guides-layer]');
    if (layer) return layer;
    layer = document.createElement('div');
    layer.setAttribute('data-od-edit-guides-layer', 'true');
    layer.setAttribute('aria-hidden', 'true');
    document.body.appendChild(layer);
    return layer;
  }
  function clearGuidesLayer(){
    dragGuideNodes = null;
    var layer = document.querySelector('[data-od-edit-guides-layer]');
    if (layer) layer.replaceChildren();
  }
  function addGuideNode(layer, className, style, text){
    var node = document.createElement('div');
    node.className = className;
    Object.keys(style || {}).forEach(function(key){ node.style[key] = style[key]; });
    if (text) node.textContent = text;
    layer.appendChild(node);
    return node;
  }
  function renderBoxRect(layer, rect, mode){
    if (!rect) return;
    addGuideNode(layer, 'od-edit-guide-box od-edit-guide-box-' + mode, {
      left: rect.x + 'px',
      top: rect.y + 'px',
      width: rect.width + 'px',
      height: rect.height + 'px'
    });
  }
  function renderSelectedChromeRect(layer, rect){
    if (!rect) return;
    renderBoxRect(layer, rect, 'selected');
    if (inspectOnly) return;
    var points = [
      [rect.x, rect.y],
      [rect.x + rect.width / 2, rect.y],
      [rect.x + rect.width, rect.y],
      [rect.x, rect.y + rect.height / 2],
      [rect.x + rect.width, rect.y + rect.height / 2],
      [rect.x, rect.y + rect.height],
      [rect.x + rect.width / 2, rect.y + rect.height],
      [rect.x + rect.width, rect.y + rect.height]
    ];
    for (var i = 0; i < points.length; i++) {
      addGuideNode(layer, 'od-edit-guide-handle', {
        left: Math.round(points[i][0]) + 'px',
        top: Math.round(points[i][1]) + 'px'
      });
    }
  }
  function updateDragGuidesForRect(rect){
    if (!rect) return;
    var layer = ensureGuidesLayer();
    if (!dragGuideNodes || !dragGuideNodes.box || !dragGuideNodes.box.isConnected) {
      layer.replaceChildren();
      var frag = document.createDocumentFragment();
      var v0 = addGuideNode(frag, 'od-edit-guide-line od-edit-guide-line-v od-edit-guide-line-reference', { top: '0px', left: '0px', height: '100vh', willChange: 'transform' });
      var v1 = addGuideNode(frag, 'od-edit-guide-line od-edit-guide-line-v od-edit-guide-line-reference', { top: '0px', left: '0px', height: '100vh', willChange: 'transform' });
      var h0 = addGuideNode(frag, 'od-edit-guide-line od-edit-guide-line-h od-edit-guide-line-reference', { left: '0px', top: '0px', width: '100vw', willChange: 'transform' });
      var h1 = addGuideNode(frag, 'od-edit-guide-line od-edit-guide-line-h od-edit-guide-line-reference', { left: '0px', top: '0px', width: '100vw', willChange: 'transform' });
      var box = addGuideNode(frag, 'od-edit-guide-box od-edit-guide-box-selected', { left: '0px', top: '0px', width: rect.width + 'px', height: rect.height + 'px', willChange: 'transform' });
      var handles = [];
      for (var i = 0; i < 8; i++) {
        handles.push(addGuideNode(frag, 'od-edit-guide-handle', { left: '0px', top: '0px', willChange: 'transform' }));
      }
      layer.appendChild(frag);
      dragGuideNodes = { v0: v0, v1: v1, h0: h0, h1: h1, box: box, handles: handles, w: rect.width, h: rect.height };
    }
    var g = dragGuideNodes;
    var rightX = rect.x + rect.width;
    var bottomY = rect.y + rect.height;
    g.v0.style.transform = 'translate3d(' + rect.x + 'px, 0px, 0px)';
    g.v1.style.transform = 'translate3d(' + rightX + 'px, 0px, 0px)';
    g.h0.style.transform = 'translate3d(0px, ' + rect.y + 'px, 0px)';
    g.h1.style.transform = 'translate3d(0px, ' + bottomY + 'px, 0px)';
    g.box.style.transform = 'translate3d(' + rect.x + 'px, ' + rect.y + 'px, 0px)';
    if (g.w !== rect.width) {
      g.w = rect.width;
      g.box.style.width = rect.width + 'px';
    }
    if (g.h !== rect.height) {
      g.h = rect.height;
      g.box.style.height = rect.height + 'px';
    }
    var midX = Math.round(rect.x + rect.width / 2);
    var midY = Math.round(rect.y + rect.height / 2);
    var pts = [
      [rect.x, rect.y],
      [midX, rect.y],
      [rightX, rect.y],
      [rect.x, midY],
      [rightX, midY],
      [rect.x, bottomY],
      [midX, bottomY],
      [rightX, bottomY]
    ];
    for (var j = 0; j < 8; j++) {
      g.handles[j].style.transform = 'translate3d(' + pts[j][0] + 'px, ' + pts[j][1] + 'px, 0px)';
    }
  }
  function renderSelectedChromeForCurrent(){
    if (!enabled || !guidesEnabled || !selectedTargetId) {
      clearGuidesLayer();
      return;
    }
    var selectedEl = findById(selectedTargetId);
    if (!selectedEl) {
      clearGuidesLayer();
      return;
    }
    var selectedRect = rectFor(selectedEl);
    if (!selectedRect) {
      clearGuidesLayer();
      return;
    }
    dragGuideNodes = null;
    var layer = ensureGuidesLayer();
    var frag = document.createDocumentFragment();
    if (selectedTargetIds && selectedTargetIds.length > 1) {
      for (var mi = 0; mi < selectedTargetIds.length; mi++) {
        var mid = selectedTargetIds[mi];
        if (!mid || mid === selectedTargetId) continue;
        var mEl = findById(mid);
        var mRect = mEl ? rectFor(mEl) : null;
        if (mRect) renderBoxRect(frag, mRect, 'multi');
      }
    }
    renderSelectedChromeRect(frag, selectedRect);
    layer.replaceChildren(frag);
  }
  function rectCenter(rect){
    return {
      x: Math.round(rect.x + rect.width / 2),
      y: Math.round(rect.y + rect.height / 2)
    };
  }
  function addRelationMeasurement(layer, selectedRect, hoverRect){
    var selectedCenter = rectCenter(selectedRect);
    var hoverCenter = rectCenter(hoverRect);
    var horizontalGap = null;
    var verticalGap = null;
    if (hoverRect.x >= selectedRect.x + selectedRect.width) {
      horizontalGap = {
        value: Math.round(hoverRect.x - selectedRect.x - selectedRect.width),
        x1: selectedRect.x + selectedRect.width,
        x2: hoverRect.x,
        y: hoverCenter.y
      };
    } else if (selectedRect.x >= hoverRect.x + hoverRect.width) {
      horizontalGap = {
        value: Math.round(selectedRect.x - hoverRect.x - hoverRect.width),
        x1: hoverRect.x + hoverRect.width,
        x2: selectedRect.x,
        y: hoverCenter.y
      };
    }
    if (hoverRect.y >= selectedRect.y + selectedRect.height) {
      verticalGap = {
        value: Math.round(hoverRect.y - selectedRect.y - selectedRect.height),
        y1: selectedRect.y + selectedRect.height,
        y2: hoverRect.y,
        x: hoverCenter.x
      };
    } else if (selectedRect.y >= hoverRect.y + hoverRect.height) {
      verticalGap = {
        value: Math.round(selectedRect.y - hoverRect.y - hoverRect.height),
        y1: hoverRect.y + hoverRect.height,
        y2: selectedRect.y,
        x: hoverCenter.x
      };
    }
    var chosen = horizontalGap && (!verticalGap || horizontalGap.value <= verticalGap.value)
      ? { orientation: 'horizontal', gap: horizontalGap }
      : verticalGap
        ? { orientation: 'vertical', gap: verticalGap }
        : null;
    if (!chosen) {
      return;
    }
    if (chosen.orientation === 'horizontal') {
      var hg = chosen.gap;
      addGuideNode(layer, 'od-edit-guide-line od-edit-guide-line-h od-edit-guide-line-distance', {
        left: Math.min(hg.x1, hg.x2) + 'px',
        top: hg.y + 'px',
        width: Math.abs(hg.x2 - hg.x1) + 'px'
      });
      addGuideNode(layer, 'od-edit-guide-measure', {
        left: Math.max(6, Math.min(window.innerWidth - 72, Math.min(hg.x1, hg.x2) + Math.abs(hg.x2 - hg.x1) / 2 - 18)) + 'px',
        top: Math.max(6, Math.min(window.innerHeight - 24, hg.y + 8)) + 'px'
      }, hg.value + 'px');
    } else {
      var vg = chosen.gap;
      addGuideNode(layer, 'od-edit-guide-line od-edit-guide-line-v od-edit-guide-line-distance', {
        left: vg.x + 'px',
        top: Math.min(vg.y1, vg.y2) + 'px',
        height: Math.abs(vg.y2 - vg.y1) + 'px'
      });
      addGuideNode(layer, 'od-edit-guide-measure', {
        left: Math.max(6, Math.min(window.innerWidth - 72, vg.x + 8)) + 'px',
        top: Math.max(6, Math.min(window.innerHeight - 24, Math.min(vg.y1, vg.y2) + Math.abs(vg.y2 - vg.y1) / 2 - 10)) + 'px'
      }, vg.value + 'px');
    }
  }
  function renderReferenceGuides(layer, rect){
    [rect.x, rect.x + rect.width].forEach(function(x){
      addGuideNode(layer, 'od-edit-guide-line od-edit-guide-line-v od-edit-guide-line-reference', {
        left: x + 'px',
        top: '0px',
        height: window.innerHeight + 'px'
      });
    });
    [rect.y, rect.y + rect.height].forEach(function(y){
      addGuideNode(layer, 'od-edit-guide-line od-edit-guide-line-h od-edit-guide-line-reference', {
        left: '0px',
        top: y + 'px',
        width: window.innerWidth + 'px'
      });
    });
  }
  function renderHoverRelation(hoverTarget){
    if (!enabled || !guidesEnabled || !hoverTarget || !hoverTarget.rect) {
      clearGuidesLayer();
      return;
    }
    var selectedEl = selectedTargetId ? findById(selectedTargetId) : null;
    if (selectedEl && stableId(selectedEl) === hoverTarget.id) {
      // Hovering the selected element itself: the selection outline already
      // marks it, and self-relative guides would only double-draw.
      renderSelectedChromeForCurrent();
      return;
    }
    dragGuideNodes = null;
    var layer = ensureGuidesLayer();
    var frag = document.createDocumentFragment();
    renderReferenceGuides(frag, hoverTarget.rect);
    var selectedRect = selectedEl ? rectFor(selectedEl) : null;
    if (selectedRect) {
      renderSelectedChromeRect(frag, selectedRect);
    }
    renderBoxRect(frag, hoverTarget.rect, 'hover');
    if (selectedRect) {
      addRelationMeasurement(frag, selectedRect, hoverTarget.rect);
    }
    layer.replaceChildren(frag);
  }
  function postHoverTarget(el){
    if (!enabled || !el) return;
    var id = stableId(el);
    if (id === lastHoverId) return;
    lastHoverId = id;
    lastHoverEl = el;
    var target = targetFrom(el, true);
    renderHoverRelation(target);
    postToParent({ type: 'od-edit-hover', target: target });
  }
  function renderHoverRelationOnly(el){
    if (!enabled || !el) return;
    var id = stableId(el);
    if (id === lastHoverId) return;
    lastHoverId = id;
    lastHoverEl = el;
    var hoverRect = rectFor(el);
    if (hoverRect) renderHoverRelation({ id: id, rect: hoverRect });
  }
  function flushPendingHover(){
    hoverRafId = 0;
    var el = pendingHoverEl;
    var relationOnly = pendingHoverRelationOnly;
    pendingHoverEl = null;
    pendingHoverRelationOnly = false;
    if (!enabled || (dragPending && dragPending.started) || !el || !el.isConnected) return;
    if (relationOnly) renderHoverRelationOnly(el);
    else postHoverTarget(el);
  }
  function scheduleHoverUpdate(el, relationOnly){
    if (!enabled || !el) return;
    var id = stableId(el);
    if (id === lastHoverId && !pendingHoverEl) return;
    pendingHoverEl = el;
    pendingHoverRelationOnly = !!relationOnly;
    if (!hoverRafId) {
      hoverRafId = scheduleGuideFrame(flushPendingHover);
    }
  }
  function isTouchDraggableElement(el){
    if (!el || el === document.body || el === document.documentElement) return false;
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'html' || tag === 'body' || tag === 'main') return false;
    var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    var vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    var vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
    if (r && vw > 0 && vh > 0 && r.width >= vw * 0.85 && r.height >= vh * 0.75) {
      return false;
    }
    return true;
  }
  function clearSelectedTarget(){
    var selected = document.querySelectorAll('[data-od-edit-selected]');
    for (var i = 0; i < selected.length; i++) {
      selected[i].removeAttribute('data-od-edit-selected');
      selected[i].removeAttribute('data-od-edit-touch-draggable');
    }
    var touchDraggables = document.querySelectorAll('[data-od-edit-touch-draggable]');
    for (var j = 0; j < touchDraggables.length; j++) {
      touchDraggables[j].removeAttribute('data-od-edit-touch-draggable');
    }
  }
  function setSelectedTarget(id){
    clearSelectedTarget();
    selectedTargetId = id || null;
    selectedTargetIds = id ? [id] : [];
    if (!id) return;
    var el = findById(id);
    if (el) {
      el.setAttribute('data-od-edit-selected', 'true');
      if (!inspectOnly && isTouchDraggableElement(el)) {
        el.setAttribute('data-od-edit-touch-draggable', 'true');
      }
    }
    renderSelectedChromeForCurrent();
  }
  function toggleMultiSelectedTarget(id){
    if (!id) return;
    if (!selectedTargetIds || selectedTargetIds.length === 0) {
      setSelectedTarget(id);
      return;
    }
    var idx = selectedTargetIds.indexOf(id);
    if (idx >= 0) {
      if (selectedTargetIds.length === 1) return;
      selectedTargetIds.splice(idx, 1);
      selectedTargetId = selectedTargetIds[selectedTargetIds.length - 1] || null;
    } else {
      selectedTargetIds.push(id);
      selectedTargetId = id;
    }
    clearSelectedTarget();
    for (var i = 0; i < selectedTargetIds.length; i++) {
      var mEl = findById(selectedTargetIds[i]);
      if (mEl) {
        mEl.setAttribute('data-od-edit-selected', 'true');
        if (selectedTargetIds[i] === selectedTargetId && isTouchDraggableElement(mEl)) {
          mEl.setAttribute('data-od-edit-touch-draggable', 'true');
        }
      }
    }
    renderSelectedChromeForCurrent();
  }
  function getRenderableSiblings(parentEl){
    if (!parentEl || !parentEl.children) return [];
    return Array.prototype.slice.call(parentEl.children).filter(function(c){
      if (!c || isHostNode(c)) return false;
      var ct = c.tagName ? c.tagName.toLowerCase() : '';
      return ct !== 'script' && ct !== 'style' && ct !== 'template' && ct !== 'noscript';
    });
  }
  function syncFullBodySourceFromHost(nextHtml, selectIdAfter){
    if (typeof nextHtml !== 'string' || !document.body) return;
    try {
      var parser = typeof DOMParser !== 'undefined' ? new DOMParser() : null;
      var parsedDoc = parser ? parser.parseFromString(nextHtml, 'text/html') : null;
      if (!parsedDoc || !parsedDoc.body) return;
      var hostNodes = Array.prototype.slice.call(document.body.children).filter(function(c){ return isHostNode(c); });
      var nonHostExisting = Array.prototype.slice.call(document.body.childNodes).filter(function(n){
        return !(n.nodeType === 1 && isHostNode(n));
      });
      for (var r = 0; r < nonHostExisting.length; r++) {
        if (nonHostExisting[r].parentNode) nonHostExisting[r].parentNode.removeChild(nonHostExisting[r]);
      }
      var incomingNodes = Array.prototype.slice.call(parsedDoc.body.childNodes);
      var firstHost = hostNodes[0] || null;
      for (var j = 0; j < incomingNodes.length; j++) {
        var inc = incomingNodes[j];
        if (inc.nodeType === 1 && inc.tagName && inc.tagName.toLowerCase() === 'script') continue;
        var adopted = document.importNode ? document.importNode(inc, true) : inc.cloneNode(true);
        if (firstHost) document.body.insertBefore(adopted, firstHost);
        else document.body.appendChild(adopted);
      }
      postTargets();
      if (selectIdAfter) {
        var nextSel = findById(selectIdAfter);
        if (nextSel) {
          setSelectedTarget(selectIdAfter);
          renderSelectedChromeForCurrent();
          postToParent({ type: 'od-edit-select', target: targetFrom(nextSel, true), selectedIds: [selectIdAfter] });
          return;
        }
      }
      if (selectedTargetId) {
        var curSel = findById(selectedTargetId);
        if (curSel) {
          setSelectedTarget(selectedTargetId);
          renderSelectedChromeForCurrent();
          postToParent({ type: 'od-edit-select', target: targetFrom(curSel, true), selectedIds: selectedTargetIds.slice() });
        } else {
          setSelectedTarget(null);
          clearGuidesLayer();
          postToParent({ type: 'od-edit-background' });
        }
      }
    } catch (e) {}
  }
  function isInteractiveControlEl(node){
    if (!node || !node.tagName) return false;
    var t = node.tagName.toLowerCase();
    if (t === 'button' || t === 'a' || t === 'summary' || t === 'label') return true;
    var role = node.getAttribute ? String(node.getAttribute('role') || '').toLowerCase() : '';
    return role === 'button' || role === 'tab' || role === 'menuitem';
  }
  function isDecorativeAriaHiddenSvgInInteractive(el){
    if (!el || !el.tagName) return false;
    var tag = el.tagName.toLowerCase();
    var isIconWrap = (tag === 'span' || tag === 'i') && el.getAttribute && el.getAttribute('aria-hidden') === 'true' && String(el.textContent || '').trim() === '' && !!(el.querySelector && el.querySelector('svg'));
    if (tag !== 'svg' && !isIconWrap) return false;
    var sawAriaHidden = !!(el.getAttribute && el.getAttribute('aria-hidden') === 'true');
    var cur = el.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (isInteractiveControlEl(cur)) return sawAriaHidden;
      if (cur.getAttribute && cur.getAttribute('aria-hidden') === 'true') sawAriaHidden = true;
      cur = cur.parentElement;
    }
    return false;
  }
  function climbToMappable(node){
    var el = node;
    while (el && el !== document.documentElement) {
      if (
        el !== document.body &&
        el !== document.documentElement &&
        !isDecorativeAriaHiddenSvgInInteractive(el) &&
        isSourceMappable(el) &&
        isDiscoveryTarget(el)
      ) {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }
  function hasOnlyTinyOrInvisibleChildren(el){
    if (!el.children || el.children.length === 0) return true;
    for (var i = 0; i < el.children.length; i++) {
      var ch = el.children[i];
      if (!ch || isHostNode(ch)) continue;
      if (!isNodeSelfVisible(ch)) continue;
      var cr = ch.getBoundingClientRect ? ch.getBoundingClientRect() : null;
      if (cr && (cr.width >= 4 && cr.height >= 4)) return false;
    }
    return true;
  }
  function hasDirectNonWsText(el){
    if (!el || !el.childNodes) return false;
    for (var i = 0; i < el.childNodes.length; i++) {
      var n = el.childNodes[i];
      if (n && n.nodeType === 3 && String(n.nodeValue || '').trim() !== '') return true;
    }
    return false;
  }
  function isEmptyPositionedOverlay(el){
    if (!el || !el.tagName) return false;
    var tag = el.tagName.toLowerCase();
    if (tag !== 'div' && tag !== 'span' && tag !== 'a' && tag !== 'i') return false;
    if (!hasOnlyTinyOrInvisibleChildren(el)) return false;
    try {
      var cs = window.getComputedStyle(el);
      if (hasDirectNonWsText(el)) {
        var fSize = cs ? parseFloat(cs.fontSize || '16') : 16;
        var textInvisible = (!isNaN(fSize) && fSize <= 0.5) || (cs && isTransparentCssVal(cs.color));
        if (!textInvisible) return false;
      }
      if (cs && (cs.position === 'absolute' || cs.position === 'fixed')) {
        if (cs.backgroundImage && /url\\(/i.test(cs.backgroundImage)) return false;
        return true;
      }
    } catch (e) {
      if (hasDirectNonWsText(el)) return false;
    }
    return false;
  }
  function isPointInsideRect(x, y, r){
    if (!r || r.width <= 0 || r.height <= 0) return false;
    var left = typeof r.left === 'number' ? r.left : r.x;
    var top = typeof r.top === 'number' ? r.top : r.y;
    return x >= left && x <= left + r.width && y >= top && y <= top + r.height;
  }
  function isNodeSelfVisible(el){
    if (!el) return false;
    if (el.hasAttribute && el.hasAttribute('hidden')) return false;
    if (isInactiveStateViewSlot(el)) return false;
    try {
      var cs = window.getComputedStyle(el);
      if (cs) {
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
        var op = parseFloat(cs.opacity);
        if (!isNaN(op) && op <= 0.02) return false;
      }
    } catch (e) {}
    return true;
  }
  function isChainVisible(el){
    var cur = el;
    while (cur && cur !== document.documentElement) {
      if (!isNodeSelfVisible(cur)) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  function doesNodeClipOutsidePoint(el, x, y){
    if (!el || !el.getBoundingClientRect) return false;
    try {
      var cs = window.getComputedStyle(el);
      if (cs && (cs.overflowX === 'hidden' || cs.overflowX === 'clip' || cs.overflowX === 'scroll' || cs.overflowX === 'auto' || cs.overflowY === 'hidden' || cs.overflowY === 'clip' || cs.overflowY === 'scroll' || cs.overflowY === 'auto')) {
        return !isPointInsideRect(x, y, el.getBoundingClientRect());
      }
    } catch (e) {}
    return false;
  }
  function deepestMappableDescendantAtPoint(rootEl, x, y, afterDirectChild){
    if (!rootEl || !rootEl.children || rootEl.children.length === 0) return null;
    if (doesNodeClipOutsidePoint(rootEl, x, y)) return null;
    var rootRect = rootEl.getBoundingClientRect ? rootEl.getBoundingClientRect() : null;
    var rootArea = rootRect ? Math.max(1, rootRect.width * rootRect.height) : Infinity;
    var best = null;
    var bestArea = Infinity;
    var bestDepth = -1;
    var passedAnchor = !afterDirectChild;
    function walk(parent, depth){
      var kids = parent && parent.children;
      if (!kids) return;
      for (var i = 0; i < kids.length; i++) {
        var child = kids[i];
        if (!child || isHostNode(child)) continue;
        if (parent === rootEl && !passedAnchor) {
          if (child === afterDirectChild) passedAnchor = true;
          continue;
        }
        if (!isNodeSelfVisible(child)) continue;
        var clipsOutside = doesNodeClipOutsidePoint(child, x, y);
        var tag = child.tagName ? child.tagName.toLowerCase() : '';
        if (!clipsOutside && tag !== 'svg') walk(child, depth + 1);
        if (!isDecorativeAriaHiddenSvgInInteractive(child) && isSourceMappable(child) && isDiscoveryTarget(child)) {
          var r = rawRectFor(child);
          if (!r || r.width < 4 || r.height < 4) continue;
          if (!isPointInsideRect(x, y, r)) continue;
          var area = r.width * r.height;
          if (isEmptyPositionedOverlay(child) && area >= rootArea * 0.45) continue;
          if (area < bestArea - 1 || (Math.abs(area - bestArea) <= 1 && depth >= bestDepth)) {
            best = child;
            bestArea = area;
            bestDepth = depth;
          }
        }
      }
    }
    walk(rootEl, 1);
    return best;
  }
  function hasAnyVisibleChildAtPoint(el, x, y){
    if (!el || !el.children || el.children.length === 0) return false;
    for (var i = 0; i < el.children.length; i++) {
      var ch = el.children[i];
      if (!ch || isHostNode(ch) || !isNodeSelfVisible(ch)) continue;
      var cr = rawRectFor(ch);
      if (cr && isPointInsideRect(x, y, cr)) return true;
      if (ch.children && ch.children.length > 0 && !doesNodeClipOutsidePoint(ch, x, y) && hasAnyVisibleChildAtPoint(ch, x, y)) {
        return true;
      }
    }
    return false;
  }
  function isPseudoOverlayHitOutsideOwnBox(el, x, y){
    if (!el || !el.getBoundingClientRect) return false;
    if (isDisplayContents(el)) {
      var dcRect = rawRectFor(el);
      return !(dcRect && isPointInsideRect(x, y, dcRect));
    }
    var r = el.getBoundingClientRect();
    if (isPointInsideRect(x, y, r)) return false;
    if (el.children && el.children.length > 0) {
      if (deepestMappableDescendantAtPoint(el, x, y, null) || hasAnyVisibleChildAtPoint(el, x, y)) {
        return false;
      }
    }
    return true;
  }
  function closestTarget(event){
    var hasCoords = !!(event && typeof event.clientX === 'number' && typeof event.clientY === 'number');
    var x = hasCoords ? event.clientX : 0;
    var y = hasCoords ? event.clientY : 0;
    var baseEl = climbToMappable(event && event.target);
    if (hasCoords && typeof document.elementsFromPoint === 'function') {
      try {
        var stack = document.elementsFromPoint(x, y) || [];
        var candidates = [];
        for (var i = 0; i < stack.length; i++) {
          var cand = climbToMappable(stack[i]);
          if (cand && candidates.indexOf(cand) === -1) candidates.push(cand);
        }
        if (candidates.length > 0) {
          var chosen = candidates[0];
          for (var j = 0; j < candidates.length - 1; j++) {
            var topCand = candidates[j];
            var underCand = candidates[j + 1];
            if (!isChainVisible(topCand) || isPseudoOverlayHitOutsideOwnBox(topCand, x, y)) {
              chosen = underCand;
              continue;
            }
            if (!isEmptyPositionedOverlay(topCand)) { chosen = topCand; break; }
            var topR = topCand.getBoundingClientRect();
            var underR = underCand.getBoundingClientRect();
            var topArea = Math.max(1, topR.width * topR.height);
            var underArea = Math.max(1, underR.width * underR.height);
            if (topArea >= underArea * 0.45) {
              chosen = underCand;
            } else {
              chosen = topCand;
              break;
            }
          }
          baseEl = chosen;
        }
      } catch (e) {}
    }
    if (baseEl && hasCoords && (!isChainVisible(baseEl) || isPseudoOverlayHitOutsideOwnBox(baseEl, x, y))) {
      var anc = baseEl.parentElement;
      while (anc && anc !== document.body && anc !== document.documentElement) {
        if (isChainVisible(anc) && isSourceMappable(anc) && isDiscoveryTarget(anc) && isPointInsideRect(x, y, anc.getBoundingClientRect())) {
          baseEl = anc;
          break;
        }
        anc = anc.parentElement;
      }
    }
    if (baseEl && hasCoords) {
      if (baseEl.children && baseEl.children.length > 0) {
        var deeper = deepestMappableDescendantAtPoint(baseEl, x, y, null);
        if (deeper) return deeper;
      } else if (baseEl.parentElement && baseEl.parentElement !== document.body && baseEl.parentElement !== document.documentElement) {
        var bRect = baseEl.getBoundingClientRect ? baseEl.getBoundingClientRect() : null;
        var pRect = baseEl.parentElement.getBoundingClientRect ? baseEl.parentElement.getBoundingClientRect() : null;
        if (bRect && pRect) {
          var bArea = Math.max(1, bRect.width * bRect.height);
          var pArea = Math.max(1, pRect.width * pRect.height);
          if (bArea >= pArea * 0.75) {
            var overSibling = deepestMappableDescendantAtPoint(baseEl.parentElement, x, y, baseEl);
            if (!overSibling && isEmptyPositionedOverlay(baseEl)) {
              overSibling = deepestMappableDescendantAtPoint(baseEl.parentElement, x, y, null);
              if (overSibling === baseEl) overSibling = null;
            }
            if (overSibling) {
              var sRect = rawRectFor(overSibling);
              if (sRect && sRect.width * sRect.height < bArea * 0.95) return overSibling;
            }
          }
        }
      }
    }
    return baseEl;
  }
  function caretRangeFromClick(clickEvent){
    try {
      if (document.caretPositionFromPoint) {
        var position = document.caretPositionFromPoint(clickEvent.clientX, clickEvent.clientY);
        if (!position) return null;
        var positionRange = document.createRange();
        positionRange.setStart(position.offsetNode, position.offset);
        positionRange.collapse(true);
        return positionRange;
      }
      if (document.caretRangeFromPoint) {
        return document.caretRangeFromPoint(clickEvent.clientX, clickEvent.clientY);
      }
    } catch (e) {}
    return null;
  }
  function placeCaretFromClick(clickEvent, el){
    var range = caretRangeFromClick(clickEvent);
    var outsideEditEl = range && el && typeof el.contains === 'function' && range.startContainer && !el.contains(range.startContainer);
    if (!range || outsideEditEl) {
      range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
    }
    try {
      var sel = window.getSelection();
      if (!sel) return;
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) {}
  }
  var guard = window.__odEditGuard || null;
  // A single in-flight inline text edit. The session is deliberately NOT tied
  // to iframe blur: moving the pointer to the host's floating inspector blurs
  // the iframe, and committing/ending on blur is exactly the #3646 focus-loss
  // bug. The session ends only on an explicit action — Enter, Escape, picking
  // another target, clicking empty background, leaving edit mode, or an
  // od-edit-text-finish message from the host.
  var activeTextEdit = null;
  function postTextSession(el, active, extra){
    if (!el) return;
    postToParent(Object.assign({
      type: 'od-edit-text-session',
      id: stableId(el),
      active: !!active
    }, extra || {}));
  }
  function detachActiveTextEditDom(session){
    var editEl = session.editEl || session.el;
    editEl.removeAttribute('contenteditable');
    editEl.removeAttribute('data-od-editing');
    editEl.removeEventListener('keydown', session.onKey);
    if (session.onInput) editEl.removeEventListener('input', session.onInput);
    if (session.onCompStart) editEl.removeEventListener('compositionstart', session.onCompStart);
    if (session.onCompEnd) editEl.removeEventListener('compositionend', session.onCompEnd);
    if (guard) guard.editingEl = null;
  }
  function caretNodeAndOffsetFromClick(clickEvent){
    if (!clickEvent || typeof clickEvent.clientX !== 'number') return null;
    try {
      if (document.caretPositionFromPoint) {
        var position = document.caretPositionFromPoint(clickEvent.clientX, clickEvent.clientY);
        if (position && position.offsetNode) {
          return { node: position.offsetNode, offset: Number(position.offset) || 0 };
        }
      }
      if (document.caretRangeFromPoint) {
        var cr = document.caretRangeFromPoint(clickEvent.clientX, clickEvent.clientY);
        if (cr && cr.startContainer) {
          return { node: cr.startContainer, offset: Number(cr.startOffset) || 0 };
        }
      }
    } catch (e) {}
    return null;
  }
  function findNearestSegmentBySlot(segments, targetSlot){
    var best = segments[0];
    var bestDiff = Infinity;
    for (var i = 0; i < segments.length; i++) {
      var diff = Math.abs(segments[i].slot - targetSlot);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = segments[i];
      }
    }
    return best;
  }
  function pickDirectSegmentForClick(el, segments, clickEvent){
    if (!segments || segments.length === 0) return null;
    if (!clickEvent || typeof clickEvent.clientX !== 'number') return segments[0];
    var cx = clickEvent.clientX;
    var cy = clickEvent.clientY;
    var caretHit = caretNodeAndOffsetFromClick(clickEvent);
    if (caretHit && caretHit.node) {
      for (var i = 0; i < segments.length; i++) {
        if (segments[i].nodes && segments[i].nodes.indexOf(caretHit.node) !== -1) {
          return segments[i];
        }
      }
      if (caretHit.node === el && el.childNodes) {
        var slotBefore = 0;
        var limit = Math.min(el.childNodes.length, Math.max(0, caretHit.offset));
        for (var ci = 0; ci < limit; ci++) {
          var cn = el.childNodes[ci];
          if (cn && cn.nodeType === 1 && !isHostNode(cn)) {
            var cTag = cn.tagName ? cn.tagName.toLowerCase() : '';
            if (cTag !== 'br') slotBefore++;
          }
        }
        return findNearestSegmentBySlot(segments, slotBefore);
      }
    }
    if (typeof document.createRange === 'function') {
      var bestSeg = null;
      var bestDist = Infinity;
      for (var j = 0; j < segments.length; j++) {
        var seg = segments[j];
        if (!seg.nodes || seg.nodes.length === 0) continue;
        try {
          var r = document.createRange();
          r.setStartBefore(seg.nodes[0]);
          r.setEndAfter(seg.nodes[seg.nodes.length - 1]);
          if (typeof r.getBoundingClientRect === 'function') {
            var br = r.getBoundingClientRect();
            if (br && br.width > 0 && br.height > 0) {
              if (isPointInsideRect(cx, cy, br)) return seg;
              var dx = cx < br.left ? br.left - cx : cx > br.left + br.width ? cx - (br.left + br.width) : 0;
              var dy = cy < br.top ? br.top - cy : cy > br.top + br.height ? cy - (br.top + br.height) : 0;
              var dist = dx * dx + dy * dy;
              if (dist < bestDist) {
                bestDist = dist;
                bestSeg = seg;
              }
            }
          }
        } catch (e) {}
      }
      if (bestSeg) return bestSeg;
    }
    var slotInfo = collectDirectTextSlots(el);
    if (slotInfo && slotInfo.elementAnchors && slotInfo.elementAnchors.length > 0) {
      var targetSlot = 0;
      for (var ai = 0; ai < slotInfo.elementAnchors.length; ai++) {
        var anc = slotInfo.elementAnchors[ai];
        var ar = anc && anc.getBoundingClientRect ? anc.getBoundingClientRect() : null;
        if (!ar || (ar.width <= 0 && ar.height <= 0)) continue;
        var belowLine = cy > ar.top + ar.height;
        var sameLineRight = cy >= ar.top && cx >= ar.left + ar.width / 2;
        if (belowLine || sameLineRight) {
          targetSlot = ai + 1;
        }
      }
      return findNearestSegmentBySlot(segments, targetSlot);
    }
    return segments[0];
  }
  function finishActiveTextEdit(commit, silentAbort){
    if (!activeTextEdit) return false;
    var session = activeTextEdit;
    activeTextEdit = null;
    var el = session.el;
    var editEl = session.editEl || el;
    detachActiveTextEditDom(session);
    var value = readEditableDomText(editEl, false);
    var changed = value !== session.originalText.trim();
    var segIndex = typeof session.segmentIndex === 'number' ? session.segmentIndex : undefined;
    if (session.mode === 'segments' && session.wrapSpan) {
      removeNodeCompat(el, session.wrapSpan);
      if (commit) {
        writeDirectTextSlotInDom(el, session.segmentIndex, value, session.originalSlotRaw);
      } else if (session.originalSlotNodes) {
        for (var si = 0; si < session.originalSlotNodes.length; si++) {
          insertNodeBeforeCompat(el, session.originalSlotNodes[si], session.segmentRefAnchor || null);
        }
      }
    } else if (session.wrapSpan && session.textNode) {
      session.textNode.nodeValue = session.originalRawNodeValue;
      if (session.wrapSpan.parentNode) {
        session.wrapSpan.parentNode.replaceChild(session.textNode, session.wrapSpan);
      }
      if (commit) {
        replaceTextNodePreservingSpace(session.textNode, value);
      }
    } else if (commit) {
      writeMultilineDomText(el, value);
    } else if (!silentAbort) {
      if (session.mode === 'br') {
        writeMultilineDomText(el, session.originalText);
      } else {
        el.textContent = session.originalRawText;
      }
    }
    if (silentAbort) return true;
    var targetId = stableId(el);
    if (commit && changed) {
      var commitMsg = {
        type: 'od-edit-text-commit',
        id: targetId,
        value: value
      };
      if (segIndex !== undefined) commitMsg.segmentIndex = segIndex;
      postToParent(commitMsg);
    }
    if (enabled && el.isConnected) {
      setSelectedTarget(targetId);
      renderSelectedChromeForCurrent();
      postToParent({ type: 'od-edit-select', target: targetFrom(el, true) });
    }
    var sessionExtra = { committed: !!commit, changed: changed };
    if (segIndex !== undefined) sessionExtra.segmentIndex = segIndex;
    postTextSession(el, false, sessionExtra);
    return true;
  }
  function enablePlaintextContentEditable(node){
    try {
      node.setAttribute('contenteditable', 'plaintext-only');
      if (node.contentEditable !== 'plaintext-only' && !node.isContentEditable) {
        node.setAttribute('contenteditable', 'true');
      }
    } catch (e) {
      node.setAttribute('contenteditable', 'true');
    }
  }
  function makeEditable(el, clickEvent){
    if (!el) return;
    if (activeTextEdit && activeTextEdit.el === el) {
      placeCaretFromClick(clickEvent, activeTextEdit.editEl || el);
      return;
    }
    if (activeTextEdit) finishActiveTextEdit(true);
    var tInfo = editableTextInfo(el);
    if (!tInfo.canEdit && !tInfo.hasSegments) return;
    captureInitialMeta(el, tInfo);
    var editEl = el;
    var wrapSpan = null;
    var textNode = null;
    var originalRawNodeValue = '';
    var originalRawText = el.textContent || '';
    var originalText = tInfo.text;
    var segmentIndex = undefined;
    var originalSlotNodes = null;
    var originalSlotRaw = '';
    var segmentRefAnchor = null;
    if (tInfo.mode === 'segments' && tInfo.segments && tInfo.segments.length > 0 && document.createElement) {
      var chosenSeg = pickDirectSegmentForClick(el, tInfo.segments, clickEvent);
      if (!chosenSeg) return;
      segmentIndex = chosenSeg.slot;
      originalText = chosenSeg.text;
      originalSlotRaw = chosenSeg.rawText;
      originalSlotNodes = chosenSeg.nodes ? chosenSeg.nodes.slice() : [];
      segmentRefAnchor = chosenSeg.refAnchor || null;
      wrapSpan = document.createElement('span');
      wrapSpan.setAttribute('data-od-runtime-edit-wrap', 'true');
      writeMultilineDomText(wrapSpan, originalText);
      for (var ri = 0; ri < originalSlotNodes.length; ri++) {
        removeNodeCompat(el, originalSlotNodes[ri]);
      }
      insertNodeBeforeCompat(el, wrapSpan, segmentRefAnchor);
      editEl = wrapSpan;
    } else if (tInfo.mode === 'node' && tInfo.textNode && tInfo.textNode.parentNode && document.createElement) {
      textNode = tInfo.textNode;
      originalRawNodeValue = String(textNode.nodeValue || '');
      wrapSpan = document.createElement('span');
      wrapSpan.setAttribute('data-od-runtime-edit-wrap', 'true');
      writeMultilineDomText(wrapSpan, originalText);
      textNode.parentNode.replaceChild(wrapSpan, textNode);
      editEl = wrapSpan;
    }
    if (editEl.getAttribute('contenteditable') === 'true') return;
    clearSelectedTarget();
    enablePlaintextContentEditable(editEl);
    editEl.setAttribute('data-od-editing', 'true');
    if (guard) guard.editingEl = editEl;
    try { if (typeof editEl.focus === 'function') editEl.focus(); } catch (e) {}
    if (clickEvent) placeCaretFromClick(clickEvent, editEl);
    var composing = false;
    function emitLiveInput(){
      if (!activeTextEdit || activeTextEdit.el !== el) return;
      var liveVal = readEditableDomText(editEl, true);
      var inputMsg = {
        type: 'od-edit-text-input',
        id: stableId(el),
        value: liveVal
      };
      if (segmentIndex !== undefined) inputMsg.segmentIndex = segmentIndex;
      postToParent(inputMsg);
    }
    function onCompStart(){
      composing = true;
    }
    function onCompEnd(){
      composing = false;
      emitLiveInput();
    }
    function onInput(ev){
      if (composing || (ev && ev.isComposing)) return;
      emitLiveInput();
    }
    function onKey(ev){
      if (composing || ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        finishActiveTextEdit(true);
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        finishActiveTextEdit(false);
      }
    }
    activeTextEdit = {
      el: el,
      editEl: editEl,
      mode: tInfo.mode,
      segmentIndex: segmentIndex,
      originalSlotNodes: originalSlotNodes,
      originalSlotRaw: originalSlotRaw,
      segmentRefAnchor: segmentRefAnchor,
      wrapSpan: wrapSpan,
      textNode: textNode,
      originalRawNodeValue: originalRawNodeValue,
      originalRawText: originalRawText,
      originalText: originalText,
      onKey: onKey,
      onInput: onInput,
      onCompStart: onCompStart,
      onCompEnd: onCompEnd
    };
    editEl.addEventListener('keydown', onKey);
    editEl.addEventListener('input', onInput);
    editEl.addEventListener('compositionstart', onCompStart);
    editEl.addEventListener('compositionend', onCompEnd);
    var startExtra = segmentIndex !== undefined ? { segmentIndex: segmentIndex } : undefined;
    postTextSession(el, true, startExtra);
  }
  function camelToKebab(name){ return String(name).replace(/[A-Z]/g, function(m){ return '-' + m.toLowerCase(); }); }
  function cssEscapeId(value){ if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(value); return String(value).replace(/"/g, '\\\\"'); }
  function resolveDynamicId(id){
    if (typeof id !== 'string' || id.indexOf('od-dyn:') !== 0) return null;
    var existing = document.querySelector('[' + sourcePathAttr + '="' + cssEscapeId(id) + '"]');
    if (existing) return existing;
    var rest = id.slice('od-dyn:'.length);
    var slashIdx = rest.indexOf('/');
    if (slashIdx <= 0) return null;
    var anchorId = rest.slice(0, slashIdx);
    var anchorEl = anchorId === '__body__'
      ? document.body
      : document.querySelector('[data-od-id="' + cssEscapeId(anchorId) + '"]');
    if (!anchorEl) return null;
    stampDynamicSubtreeUnderAnchor(anchorEl, anchorId);
    return document.querySelector('[' + sourcePathAttr + '="' + cssEscapeId(id) + '"]');
  }
  function findById(id){
    if (!id) return null;
    if (id === '__body__') return document.body;
    var el = document.querySelector('[data-od-id="' + cssEscapeId(id) + '"]')
          || document.querySelector('[data-od-runtime-id="' + cssEscapeId(id) + '"]')
          || document.querySelector('[' + sourcePathAttr + '="' + cssEscapeId(id) + '"]');
    if (el) return el;
    if (typeof id === 'string' && id.indexOf('od-dyn:') === 0) {
      return resolveDynamicId(id);
    }
    if (typeof id === 'string' && id.indexOf('path-') === 0) {
      var parts = id.slice('path-'.length).split('-').map(function(s){ return Number(s); });
      var node = document.body;
      for (var i = 0; i < parts.length; i++) {
        if (!node) return null;
        var idx = parts[i];
        if (!Number.isInteger(idx) || idx < 0) return null;
        var children = Array.prototype.slice.call(node.children).filter(function(c){ return !isHostNode(c); });
        node = children[idx] || null;
      }
      return node;
    }
    return null;
  }
  function applyPreviewStyles(id, styles, version){
    var el = findById(id);
    if (!el) {
      postToParent({ type: 'od-edit-preview-style-applied', id: id || '', version: Number(version) || 0, ok: false, error: 'Target not found' });
      return;
    }
    var keys = Object.keys(styles || {});
    try {
      var deferredFontFamily = null;
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var value = styles[key];
        var cssName = camelToKebab(key);
        if (
          cssName === 'font-family' &&
          typeof value === 'string' &&
          value.trim() !== '' &&
          typeof window !== 'undefined' &&
          window.__HD_WEBFONT_RUNTIME__ &&
          typeof window.__HD_WEBFONT_RUNTIME__.ensureDynamicGoogleFonts === 'function'
        ) {
          deferredFontFamily = value.trim();
          continue;
        }
        if (cssName === 'font-family') {
          el.__odFontStyleSeq = (el.__odFontStyleSeq || 0) + 1;
        }
        if (typeof value !== 'string' || value.trim() === '') el.style.removeProperty(cssName);
        else el.style.setProperty(cssName, value.trim());
      }
      if (deferredFontFamily !== null) {
        var fontSeq = (el.__odFontStyleSeq = (el.__odFontStyleSeq || 0) + 1);
        window.__HD_WEBFONT_RUNTIME__.ensureDynamicGoogleFonts(deferredFontFamily, function () {
          if (el.__odFontStyleSeq !== fontSeq) return;
          try {
            el.style.setProperty('font-family', deferredFontFamily);
            if (selectedTargetId === id) renderSelectedChromeForCurrent();
            postToParent({ type: 'od-edit-preview-style-applied', id: id, version: Number(version) || 0, ok: true });
          } catch (err) {
            postToParent({ type: 'od-edit-preview-style-applied', id: id, version: Number(version) || 0, ok: false, error: err && err.message ? String(err.message) : 'Could not apply preview styles' });
          }
        });
        return;
      }
      if (selectedTargetId === id) renderSelectedChromeForCurrent();
      postToParent({ type: 'od-edit-preview-style-applied', id: id, version: Number(version) || 0, ok: true });
    } catch (e) {
      postToParent({ type: 'od-edit-preview-style-applied', id: id, version: Number(version) || 0, ok: false, error: e && e.message ? String(e.message) : 'Could not apply preview styles' });
    }
  }
  var liveSyncedOps = [];
  var liveSyncBoundByOpId = {};
  var liveSyncObserver = null;
  var liveSyncApplying = false;
  function isLiveSyncHostOrEditMutation(records){
    if (!records || !records.length) return false;
    for (var i = 0; i < records.length; i++) {
      var rec = records[i];
      var cur = rec && rec.target ? (rec.target.nodeType === 1 ? rec.target : rec.target.parentElement) : null;
      var inHostOrEdit = false;
      while (cur) {
        if (isHostNode(cur) || (cur.getAttribute && cur.getAttribute('data-od-editing') === 'true')) {
          inHostOrEdit = true;
          break;
        }
        cur = cur.parentElement;
      }
      if (!inHostOrEdit) return false;
    }
    return true;
  }
  function matchesLiveSyncedSegments(el, op){
    if (!op.beforeSegments) return false;
    var bKeys = Object.keys(op.beforeSegments);
    if (bKeys.length === 0) return false;
    var slotsNow = collectDirectTextSlots(el);
    for (var i = 0; i < bKeys.length; i++) {
      var sk = bKeys[i];
      var curSeg = slotsNow.slots[Number(sk)] ? slotsNow.slots[Number(sk)].text : '';
      var expBefore = op.beforeSegments[sk];
      var expAfter = op.textSegments && op.textSegments[sk] !== undefined ? op.textSegments[sk] : undefined;
      if (curSeg !== expBefore && (expAfter === undefined || curSeg !== expAfter)) return false;
    }
    return true;
  }
  function resolveLiveSyncedDynEl(op){
    var rest = op.id.slice('od-dyn:'.length);
    var slash = rest.indexOf('/');
    if (slash <= 0) return null;
    var anchorId = rest.slice(0, slash);
    var relStr = rest.slice(slash + 1);
    var anchorEl = anchorId === '__body__'
      ? document.body
      : document.querySelector('[data-od-id="' + cssEscapeId(anchorId) + '"]');
    if (!anchorEl) return null;
    stampDynamicSubtreeUnderAnchor(anchorEl, anchorId);
    var isAlreadyRm = function(node){
      var p = node && (node.parentElement || node.parentNode);
      return !!(p && p.__odRemovedOps && p.__odRemovedOps[op.id]);
    };
    var checkItemKey = function(node){
      if (!op.itemKey || !op.itemKey.attr || !op.itemKey.value) return true;
      var d = Math.max(0, Math.floor(Number(op.itemKey.depthUp) || 0));
      var a = node;
      for (var k = 0; k < d && a; k++) a = a.parentElement;
      return !!(a && a.getAttribute && a.getAttribute(op.itemKey.attr) === op.itemKey.value);
    };
    if (!op.removed) {
      var bound = liveSyncBoundByOpId[op.id];
      if (bound && bound.isConnected !== false && anchorEl.contains && anchorEl.contains(bound)) {
        var bTagOk = !op.tag || !bound.tagName || bound.tagName.toLowerCase() === op.tag;
        if (bTagOk && checkItemKey(bound)) return bound;
      }
    }
    var cand = anchorEl.querySelector('[' + sourcePathAttr + '="' + cssEscapeId(op.id) + '"]');
    if (cand && op.tag && cand.tagName && cand.tagName.toLowerCase() !== op.tag) cand = null;
    if (op.itemKey && op.itemKey.attr && op.itemKey.value) {
      var depth = Math.max(0, Math.floor(Number(op.itemKey.depthUp) || 0));
      if (!cand || !checkItemKey(cand)) {
        var keyedRoot = anchorEl.querySelector('[' + op.itemKey.attr + '="' + cssEscapeId(op.itemKey.value) + '"]');
        if (!keyedRoot) return null;
        if (depth === 0) cand = keyedRoot;
        else {
          var allParts = relStr.split('/').map(function(s){ return Number(s); });
          var tail = allParts.slice(allParts.length - depth);
          var cur = keyedRoot;
          for (var ti = 0; ti < tail.length && cur; ti++) {
            var kids = Array.prototype.slice.call(cur.children || []).filter(function(c){
              if (!c || isHostNode(c)) return false;
              var ct = c.tagName ? c.tagName.toLowerCase() : '';
              return ct !== 'script' && ct !== 'style' && ct !== 'template' && ct !== 'noscript';
            });
            cur = kids[tail[ti]] || null;
          }
          cand = cur;
        }
      }
      if (cand && op.tag && cand.tagName && cand.tagName.toLowerCase() !== op.tag) return null;
      if (cand && op.removed && isAlreadyRm(cand)) return null;
      if (cand && !op.removed) liveSyncBoundByOpId[op.id] = cand;
      return cand;
    }
    var pCls = op.cls ? String(op.cls).trim().split(/\\s+/)[0] : '';
    var hasCls = function(n){
      if (!pCls) return true;
      return (' ' + String(n.className || '') + ' ').indexOf(' ' + pCls + ' ') !== -1;
    };
    if (cand && !hasCls(cand)) cand = null;
    if (op.beforeText || op.beforeSegments) {
      var matchesNode = function(n){
        if (op.beforeSegments && Object.keys(op.beforeSegments).length > 0) {
          return matchesLiveSyncedSegments(n, op);
        }
        var inf = editableTextInfo(n);
        var txt = inf && inf.canEdit
          ? inf.text
          : String(n.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 180);
        return txt === op.beforeText || (op.text !== undefined && txt === op.text);
      };
      if (cand && matchesNode(cand)) {
        if (op.removed && isAlreadyRm(cand)) return null;
        if (!op.removed) liveSyncBoundByOpId[op.id] = cand;
        return cand;
      }
      var all = anchorEl.querySelectorAll(op.tag || '*');
      var matched = null;
      var ambig = false;
      for (var mi = 0; mi < all.length; mi++) {
        var mNode = all[mi];
        if (!mNode || isHostNode(mNode) || !hasCls(mNode)) continue;
        if (matchesNode(mNode)) {
          if (matched) { ambig = true; break; }
          matched = mNode;
        }
      }
      if (!ambig && matched) {
        if (op.removed && isAlreadyRm(matched)) return null;
        if (!op.removed) liveSyncBoundByOpId[op.id] = matched;
        return matched;
      }
      return null;
    }
    if (cand && op.removed && isAlreadyRm(cand)) return null;
    if (cand && !op.removed) liveSyncBoundByOpId[op.id] = cand;
    return cand;
  }
  function applyLiveSyncedOpsNow(){
    if (liveSyncApplying || !liveSyncedOps || liveSyncedOps.length === 0) return;
    liveSyncApplying = true;
    try {
      var toRemove = [];
      for (var i = 0; i < liveSyncedOps.length; i++) {
        var op = liveSyncedOps[i];
        if (!op || !op.id) continue;
        var isDyn = op.id.indexOf('od-dyn:') === 0;
        var el = isDyn
          ? resolveLiveSyncedDynEl(op)
          : document.querySelector('[data-od-id="' + cssEscapeId(op.id) + '"]');
        var isActiveEditSubtree = activeTextEdit && activeTextEdit.el && (activeTextEdit.el === el || (el && el.contains && el.contains(activeTextEdit.el)));
        if (!el || isActiveEditSubtree) continue;
        if (isDyn && op.removed) {
          var pNode = el.parentElement || el.parentNode;
          if (pNode) {
            if (!pNode.__odRemovedOps) pNode.__odRemovedOps = {};
            pNode.__odRemovedOps[op.id] = true;
          }
          toRemove.push(el);
          continue;
        }
        if (isDyn && op.outerHtml && el.outerHTML !== op.outerHtml && document.createElement) {
          var tpl = document.createElement('template');
          tpl.innerHTML = op.outerHtml;
          var nextEl = tpl.content && tpl.content.firstElementChild;
          if (nextEl && el.parentNode) {
            var sp = el.getAttribute(sourcePathAttr);
            if (sp) nextEl.setAttribute(sourcePathAttr, sp);
            el.parentNode.replaceChild(nextEl, el);
            liveSyncBoundByOpId[op.id] = nextEl;
            continue;
          }
        }
        if (op.text !== undefined) {
          var tInfo = editableTextInfo(el);
          var cur = tInfo.canEdit ? tInfo.text : (el.textContent || '').trim();
          if (isDyn ? cur !== op.text : (op.beforeText && cur === op.beforeText)) {
            if (!el.children || el.children.length === 0 || hasOnlyBrChildren(el)) {
              writeMultilineDomText(el, op.text);
            } else {
              var tn = findSoleMeaningfulTextNode(el) || findSoleDirectTextNode(el);
              if (tn) replaceTextNodePreservingSpace(tn, op.text);
            }
          }
        }
        if (op.textSegments) {
          var sks = Object.keys(op.textSegments);
          for (var s = 0; s < sks.length; s++) {
            var sIdx = Number(sks[s]);
            var targetSeg = op.textSegments[sks[s]];
            var slotsNow = collectDirectTextSlots(el);
            var curSeg = slotsNow.slots[sIdx] ? slotsNow.slots[sIdx].text : '';
            var expSeg = op.beforeSegments ? op.beforeSegments[sks[s]] : undefined;
            if (isDyn ? curSeg !== targetSeg : (expSeg !== undefined && curSeg === expSeg)) {
              writeDirectTextSlotInDom(el, sIdx, targetSeg);
            }
          }
        }
        if (isDyn) {
          if (op.attrs) {
            var aks = Object.keys(op.attrs);
            for (var a = 0; a < aks.length; a++) {
              var ak = aks[a];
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
            var stks = Object.keys(op.styles);
            for (var k = 0; k < stks.length; k++) {
              var stk = stks[k];
              var stv = op.styles[stk];
              if (stv === '') el.style.removeProperty(stk);
              else el.style.setProperty(stk, stv);
            }
          }
        }
      }
      for (var r = 0; r < toRemove.length; r++) {
        if (toRemove[r].parentNode) removeNodeCompat(toRemove[r].parentNode, toRemove[r]);
      }
    } catch (e) {}
    if (liveSyncObserver && typeof liveSyncObserver.takeRecords === 'function') {
      try { liveSyncObserver.takeRecords(); } catch (e) {}
    }
    liveSyncApplying = false;
  }
  function syncLiveDirectEditOps(ops){
    if (typeof window.__odUpdateDirectEditOps === 'function') {
      window.__odUpdateDirectEditOps(ops);
      return;
    }
    liveSyncedOps = Array.isArray(ops) ? ops : [];
    liveSyncBoundByOpId = {};
    if (!liveSyncObserver && typeof MutationObserver !== 'undefined' && document.documentElement) {
      liveSyncObserver = new MutationObserver(function(records){
        if (!liveSyncApplying && !isLiveSyncHostOrEditMutation(records)) applyLiveSyncedOpsNow();
      });
      liveSyncObserver.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    }
    applyLiveSyncedOpsNow();
  }
  window.addEventListener('message', function(ev){
    if (!ev.data) return;
    if (ev.data.type === 'od-edit-mode') {
      enabled = !!ev.data.enabled;
      inspectOnly = !!ev.data.inspectOnly;
      document.documentElement.toggleAttribute('data-od-edit-mode', enabled);
      document.documentElement.toggleAttribute('data-od-inspect-only', enabled && inspectOnly);
      if (inspectOnly) {
        cancelActiveDrag(false);
        finishActiveTextEdit(false, true);
      }
      if (!enabled) {
        lastPostedCanvasFocus = null;
        if (resizeTargetsTimer) {
          clearTimeout(resizeTargetsTimer);
          resizeTargetsTimer = 0;
        }
        if (justDraggedTimer) {
          clearTimeout(justDraggedTimer);
          justDraggedTimer = 0;
        }
        justDragged = false;
        cancelActiveDrag(false);
        // Leaving edit mode commits the pending inline edit rather than
        // dropping it (the #3647 exit-path regression).
        finishActiveTextEdit(true);
        clearSelectedTarget();
        clearGuidesLayer();
        // Re-entering Edit must treat the first pointerover as fresh. Keeping
        // lastHoverId here made the same element look deduplicated forever
        // after an exit -> enter cycle, so its green guides never came back.
        clearHoverTracking();
      }
      if (enabled) {
        if (typeof ev.data.canvasFocused === 'boolean') {
          syncCanvasInteractionFocus(ev.data.canvasFocused);
        } else if (canvasInteractionFocused || isCanvasOrHotkeyCaptureNode(document.activeElement)) {
          syncCanvasInteractionFocus(true);
        }
        setTimeout(postTargets, 0);
      }
      return;
    }
    if (ev.data.type === 'od-edit-selected-target') {
      var selId = ev.data.id || null;
      if (activeTextEdit && activeTextEdit.el && selId && stableId(activeTextEdit.el) === selId) {
        return;
      }
      if (activeTextEdit) finishActiveTextEdit(true);
      setSelectedTarget(selId);
      if (!selId) {
        clearGuidesLayer();
        if (ev.data.emitSelect) {
          postToParent({ type: 'od-edit-background' });
        }
      } else {
        var selEl = findById(selId);
        syncCanvasInteractionFocus(isCanvasOrHotkeyCaptureNode(selEl));
        if (selEl && ev.data.scrollIntoView && typeof selEl.getBoundingClientRect === 'function') {
          try {
            var pNode = selEl.parentElement;
            while (pNode && pNode !== document.body && pNode !== document.documentElement) {
              var pcs = window.getComputedStyle ? window.getComputedStyle(pNode) : null;
              var poy = pcs ? pcs.overflowY : '';
              if (
                (poy === 'auto' || poy === 'scroll' || poy === 'overlay') &&
                pNode.scrollHeight > pNode.clientHeight + 2 &&
                typeof pNode.getBoundingClientRect === 'function'
              ) {
                var pBox = pNode.getBoundingClientRect();
                var sBox = selEl.getBoundingClientRect();
                if (sBox.top < pBox.top + 12) {
                  pNode.scrollTop = Math.max(0, pNode.scrollTop + (sBox.top - pBox.top) - 16);
                } else if (sBox.bottom > pBox.bottom - 12) {
                  pNode.scrollTop = Math.max(0, pNode.scrollTop + (sBox.bottom - pBox.bottom) + 16);
                }
              }
              pNode = pNode.parentElement;
            }
            var vhNow = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
            var sRect = selEl.getBoundingClientRect();
            if (vhNow > 24 && (sRect.top < 16 || sRect.bottom > vhNow - 16)) {
              var curWinY = window.scrollY || window.pageYOffset || 0;
              var nextWinY = sRect.top < 16
                ? Math.max(0, curWinY + sRect.top - 24)
                : Math.max(0, curWinY + (sRect.bottom - vhNow) + 24);
              window.scrollTo(0, nextWinY);
            }
          } catch (e) {}
        }
        renderSelectedChromeForCurrent();
        if (ev.data.emitSelect) {
          if (selEl) {
            postToParent({ type: 'od-edit-select', target: targetFrom(selEl, true) });
          } else {
            setSelectedTarget(null);
            clearGuidesLayer();
            postToParent({ type: 'od-edit-background' });
          }
        }
      }
      return;
    }
    if (ev.data.type === 'od-edit-hover-target') {
      if (!enabled) return;
      var hovId = ev.data.id || null;
      if (!hovId) {
        clearHoverTracking();
        renderSelectedChromeForCurrent();
        return;
      }
      var hovEl = findById(hovId);
      if (hovEl) {
        var hovRect = rectFor(hovEl);
        if (hovRect) renderHoverRelation({ id: hovId, rect: hovRect });
      }
      return;
    }
    if (ev.data.type === 'od-edit-hover-reset') {
      // Host signals the cursor truly left the canvas, so the next pointerover
      // re-announces the hovered element (defeats the per-element dedupe) and
      // any hover guides stop lingering over the preview.
      clearHoverTracking();
      renderSelectedChromeForCurrent();
      return;
    }
    if (ev.data.type === 'od-edit-preview-style') {
      applyPreviewStyles(ev.data.id, ev.data.styles || {}, ev.data.version);
      return;
    }
    if (ev.data.type === 'od-edit-preview-text') {
      var ptEl = findById(ev.data.id || '');
      if (ptEl && ptEl !== document.body) {
        captureInitialMeta(ptEl, editableTextInfo(ptEl));
        if (activeTextEdit && activeTextEdit.el === ptEl) {
          finishActiveTextEdit(false, true);
          setSelectedTarget(ev.data.id);
        }
        var nextTextVal = String(ev.data.value == null ? '' : ev.data.value);
        if (!ptEl.children || ptEl.children.length === 0 || hasOnlyBrChildren(ptEl)) {
          writeMultilineDomText(ptEl, nextTextVal);
        } else {
          var ptNode = findSoleMeaningfulTextNode(ptEl) || findSoleDirectTextNode(ptEl);
          if (ptNode) replaceTextNodePreservingSpace(ptNode, nextTextVal);
        }
        if (selectedTargetId === ev.data.id) renderSelectedChromeForCurrent();
      }
      return;
    }
    if (ev.data.type === 'od-edit-preview-text-segment') {
      var segEl = findById(ev.data.id || '');
      var segIdx = Number(ev.data.segmentIndex);
      if (segEl && segEl !== document.body && Number.isInteger(segIdx) && segIdx >= 0) {
        captureInitialMeta(segEl, editableTextInfo(segEl));
        if (activeTextEdit && activeTextEdit.el === segEl) {
          finishActiveTextEdit(false, true);
          setSelectedTarget(ev.data.id);
        }
        writeDirectTextSlotInDom(segEl, segIdx, String(ev.data.value == null ? '' : ev.data.value));
        if (selectedTargetId === ev.data.id) renderSelectedChromeForCurrent();
      }
      return;
    }
    if (ev.data.type === 'od-direct-edits-sync') {
      syncLiveDirectEditOps(Array.isArray(ev.data.ops) ? ev.data.ops : []);
      return;
    }
    if (ev.data.type === 'od-edit-refresh-selected') {
      if (enabled && selectedTargetId && !activeTextEdit) {
        var refEl = findById(selectedTargetId);
        if (refEl) {
          renderSelectedChromeForCurrent();
          postToParent({ type: 'od-edit-select', target: targetFrom(refEl, true) });
        }
      }
      return;
    }
    if (ev.data.type === 'od-edit-preview-attributes') {
      var attrEl = findById(ev.data.id || '');
      var attrsMap = ev.data.attributes || {};
      if (attrEl && attrEl !== document.body) {
        var attrKeys = Object.keys(attrsMap);
        for (var ai = 0; ai < attrKeys.length; ai++) {
          var ak = attrKeys[ai];
          if (ak === 'data-od-id' || ak === 'data-od-edit' || ak === 'data-od-label' || ak === 'data-od-runtime-id' || ak === 'data-od-comment-id') continue;
          var av = String(attrsMap[ak] == null ? '' : attrsMap[ak]);
          if (ak === 'href' && /^(?:javascript|vbscript):/i.test(av.trim())) continue;
          if (av.trim() === '') attrEl.removeAttribute(ak);
          else attrEl.setAttribute(ak, av);
          if (ak === 'placeholder' && 'placeholder' in attrEl) {
            try { attrEl.placeholder = av; } catch (e) {}
          }
        }
        if (selectedTargetId === ev.data.id) renderSelectedChromeForCurrent();
      }
      return;
    }
    if (ev.data.type === 'od-edit-preview-image') {
      var imgEl = findById(ev.data.id || '');
      if (imgEl && imgEl.tagName && imgEl.tagName.toLowerCase() === 'img') {
        if (typeof ev.data.src === 'string') {
          var nextSrc = ev.data.src.trim();
          if (!/^(?:javascript|vbscript):/i.test(nextSrc)) {
            if (nextSrc.toLowerCase().indexOf('res://') === 0) {
              imgEl.removeAttribute('data-hd-light-src');
              imgEl.removeAttribute('data-hd-dark-src');
              imgEl.setAttribute('data-hd-res', nextSrc);
              if (window.HiDesignAssets && typeof window.HiDesignAssets.hydrateDom === 'function') {
                window.HiDesignAssets.hydrateDom(imgEl);
              }
            } else {
              imgEl.removeAttribute('data-hd-res');
              imgEl.removeAttribute('data-hd-light-src');
              imgEl.removeAttribute('data-hd-dark-src');
              imgEl.setAttribute('src', ev.data.src);
            }
          }
        }
        if (typeof ev.data.alt === 'string') imgEl.setAttribute('alt', ev.data.alt);
        if (selectedTargetId === ev.data.id) renderSelectedChromeForCurrent();
      }
      return;
    }
    if (ev.data.type === 'od-edit-remove-element') {
      if (activeTextEdit) finishActiveTextEdit(false);
      var rmEl = findById(ev.data.id || '');
      if (rmEl && rmEl !== document.body && rmEl.parentElement) {
        if (selectedTargetId === ev.data.id) {
          setSelectedTarget(null);
          clearGuidesLayer();
        }
        clearHoverTracking();
        if (typeof rmEl.remove === 'function') rmEl.remove();
        else rmEl.parentElement.removeChild(rmEl);
        postTargets();
      }
      return;
    }
    if (ev.data.type === 'od-edit-text-finish') {
      finishActiveTextEdit(ev.data.commit !== false);
      return;
    }
    if (ev.data.type === 'od-edit-set-flow-reorder') {
      flowReorderMode = !!ev.data.enabled;
      return;
    }
    if (ev.data.type === 'od-edit-sync-structural-html') {
      if (activeTextEdit) finishActiveTextEdit(false);
      syncFullBodySourceFromHost(ev.data.html || '', ev.data.selectId || null);
      return;
    }
    if (ev.data.type === 'HIDESIGN_SET_STATE') {
      if (activeTextEdit) finishActiveTextEdit(true);
      cancelActiveDrag(false);
      clearHoverTracking();
      setSelectedTarget(null);
      clearGuidesLayer();
      if (enabled) {
        postToParent({ type: 'od-edit-background' });
        scheduleGuideFrame(function(){ if (enabled) postTargets(); });
      }
      return;
    }
    if (ev.data.type === 'HIDESIGN_SET_THEME') {
      if (enabled) {
        scheduleGuideFrame(function(){ if (enabled) renderSelectedChromeForCurrent(); });
      }
      return;
    }
  });
  function cancelActiveDrag(redrawChrome){
    if (dragRafId) {
      cancelGuideFrame(dragRafId);
      dragRafId = 0;
    }
    if (!dragPending) return;
    var drag = dragPending;
    dragPending = null;
    if (!drag.started) return;
    if (drag.flowReorder) {
      try {
        if (drag.parentEl && drag.initialSiblings && drag.initialSiblings.length > 0) {
          var anchorAfter = drag.initialSiblings[drag.initialSiblingIdx + 1] || null;
          if (anchorAfter && anchorAfter.parentNode === drag.parentEl) {
            drag.parentEl.insertBefore(drag.el, anchorAfter);
          } else {
            drag.parentEl.appendChild(drag.el);
          }
        }
        if (typeof drag.el.releasePointerCapture === 'function' && drag.pointerId !== undefined) {
          drag.el.releasePointerCapture(drag.pointerId);
        }
      } catch (e) {}
      if (redrawChrome !== false && enabled) renderSelectedChromeForCurrent();
      return;
    }
    try {
      drag.el.style.transform = drag.origTransform;
      if (drag.bumpedDisplay) drag.el.style.display = drag.origDisplay;
      drag.el.style.willChange = drag.prevWillChange || '';
      if (typeof drag.el.releasePointerCapture === 'function' && drag.pointerId !== undefined) {
        drag.el.releasePointerCapture(drag.pointerId);
      }
    } catch (e) {}
    if (redrawChrome !== false && enabled) renderSelectedChromeForCurrent();
  }
  function finishDragCommit(ev){
    if (!dragPending) return;
    var drag = dragPending;
    dragPending = null;
    if (dragRafId) {
      cancelGuideFrame(dragRafId);
      dragRafId = 0;
    }
    if (!drag.started) return; // never moved past threshold → let click select
    if (drag.flowReorder) {
      try {
        if (typeof drag.el.releasePointerCapture === 'function' && drag.pointerId !== undefined) {
          drag.el.releasePointerCapture(drag.pointerId);
        }
      } catch (e) {}
      justDragged = true;
      if (justDraggedTimer) clearTimeout(justDraggedTimer);
      justDraggedTimer = setTimeout(function(){
        justDragged = false;
        justDraggedTimer = 0;
      }, 0);
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      var finalSiblings = getRenderableSiblings(drag.parentEl);
      var finalIdx = finalSiblings.indexOf(drag.el);
      var delta = finalIdx >= 0 ? (finalIdx - drag.initialSiblingIdx) : 0;
      renderSelectedChromeForCurrent();
      postToParent({ type: 'od-edit-select', target: targetFrom(drag.el, true), selectedIds: selectedTargetIds.slice() });
      if (delta !== 0) {
        postToParent({
          type: 'od-edit-reorder-commit',
          id: drag.id,
          direction: delta < 0 ? 'prev' : 'next',
          steps: Math.abs(delta)
        });
      }
      return;
    }
    var dx = (ev && typeof ev.clientX === 'number' ? ev.clientX : drag.latestX) - drag.startX;
    var dy = (ev && typeof ev.clientY === 'number' ? ev.clientY : drag.latestY) - drag.startY;
    var sx = drag.scaleX || 1;
    var sy = drag.scaleY || 1;
    drag.el.style.transform = composeTransform(drag.prefix, drag.baseTx + dx / sx, drag.baseTy + dy / sy);
    drag.el.style.willChange = drag.prevWillChange;
    try {
      if (typeof drag.el.releasePointerCapture === 'function' && drag.pointerId !== undefined) {
        drag.el.releasePointerCapture(drag.pointerId);
      }
    } catch (e) {}
    justDragged = true;
    if (justDraggedTimer) clearTimeout(justDraggedTimer);
    justDraggedTimer = setTimeout(function(){
      justDragged = false;
      justDraggedTimer = 0;
    }, 0);
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
    renderSelectedChromeForCurrent();
    var transform = drag.el.style.transform || '';
    var msg = { type: 'od-edit-drag-commit', id: drag.id, transform: transform };
    if (drag.bumpedDisplay) msg.display = 'inline-block';
    postToParent({ type: 'od-edit-select', target: targetFrom(drag.el, true) });
    postToParent(msg);
  }
  function applyDragFrame(){
    dragRafId = 0;
    var drag = dragPending;
    if (!drag || !drag.started || !drag.el || !drag.el.isConnected) return;
    var dx = Math.round(drag.latestX - drag.startX);
    var dy = Math.round(drag.latestY - drag.startY);
    var sx = drag.scaleX || 1;
    var sy = drag.scaleY || 1;
    drag.el.style.transform = composeTransform(drag.prefix, drag.baseTx + dx / sx, drag.baseTy + dy / sy);
    if (guidesEnabled) {
      if (drag.canProjectRect && drag.startRect && !drag.rectDirty) {
        updateDragGuidesForRect({
          x: drag.startRect.x + dx,
          y: drag.startRect.y + dy,
          width: drag.startRect.width,
          height: drag.startRect.height
        });
      } else {
        var liveRect = rectFor(drag.el);
        if (liveRect && drag.canProjectRect) {
          drag.startRect = {
            x: liveRect.x - dx,
            y: liveRect.y - dy,
            width: liveRect.width,
            height: liveRect.height
          };
          drag.rectDirty = false;
        }
        updateDragGuidesForRect(liveRect);
      }
    } else {
      clearGuidesLayer();
    }
  }
  // pointerdown records a candidate drag; the actual move/commit happens in
  // pointermove/pointerup. We don't preventDefault here so a plain press that
  // never moves still behaves as a normal click (select / enter text-edit).
  var lastTouchTap = null;
  var touchDownCandidate = null;
  var lastPointerType = '';
  var suppressNextClickAfterTouchDblTap = false;
  var suppressNextDblClickAfterTouchDblTap = false;
  var touchDblTapSuppressUntil = 0;
  function isCoarseOrPenPointer(pt){
    return pt === 'touch' || pt === 'pen';
  }
  function clearTouchDblTapSuppression(){
    suppressNextClickAfterTouchDblTap = false;
    suppressNextDblClickAfterTouchDblTap = false;
    touchDblTapSuppressUntil = 0;
  }
  function triggerInlineEditOrDrillDown(el, ev){
    if (!el) return false;
    var tInfo = editableTextInfo(el);
    if (tInfo.canEdit || tInfo.hasSegments) {
      makeEditable(el, ev);
      return true;
    }
    var kids = childrenFor(el);
    if (kids.length > 0) {
      var childEl = findById(kids[0].id);
      if (childEl) {
        syncCanvasInteractionFocus(isCanvasOrHotkeyCaptureNode(childEl));
        var childTarget = targetFrom(childEl, true);
        setSelectedTarget(childTarget.id);
        renderSelectedChromeForCurrent();
        postToParent({ type: 'od-edit-select', target: childTarget });
        return true;
      }
    }
    return false;
  }
  var canvasInteractionFocused = false;
  var lastPostedCanvasFocus = null;
  var lastLockOrFsExitAt = 0;
  function syncCanvasInteractionFocus(nextFocused){
    var next = !!nextFocused;
    canvasInteractionFocused = next;
    if (
      enabled &&
      !next &&
      document.activeElement &&
      isCanvasOrHotkeyCaptureNode(document.activeElement) &&
      typeof document.activeElement.blur === 'function'
    ) {
      try { document.activeElement.blur(); } catch (e) {}
    }
    if (enabled && lastPostedCanvasFocus !== next) {
      lastPostedCanvasFocus = next;
      postToParent({ type: 'od-edit-canvas-focus', focused: next });
    }
  }
  function onLockOrFsTransition(){
    if (!document.pointerLockElement && !document.fullscreenElement && !document.webkitFullscreenElement) {
      lastLockOrFsExitAt = Date.now();
    }
  }
  document.addEventListener('pointerlockchange', onLockOrFsTransition, true);
  document.addEventListener('fullscreenchange', onLockOrFsTransition, true);
  document.addEventListener('webkitfullscreenchange', onLockOrFsTransition, true);
  function hasActiveOrJustExitedLockOrFs(){
    if (document.pointerLockElement || document.fullscreenElement || document.webkitFullscreenElement) {
      return true;
    }
    return lastLockOrFsExitAt > 0 && Date.now() - lastLockOrFsExitAt < 180;
  }
  document.addEventListener('mousedown', function(ev){
    syncCanvasInteractionFocus(isCanvasOrHotkeyCaptureNode(ev && ev.target));
  }, true);
  document.addEventListener('pointerdown', function(ev){
    syncCanvasInteractionFocus(isCanvasOrHotkeyCaptureNode(ev && ev.target));
    if (!enabled || inspectOnly || activeTextEdit) return;
    lastPointerType = String(ev.pointerType || '');
    clearTouchDblTapSuppression();
    if (justDraggedTimer) {
      clearTimeout(justDraggedTimer);
      justDraggedTimer = 0;
    }
    justDragged = false;
    if (ev.button !== undefined && ev.button !== 0) return;
    if (ev.target && ev.target.closest && ev.target.closest('[data-od-editing="true"]')) return;
    var el = closestTarget(ev);
    if (!el) {
      dragPending = null;
      touchDownCandidate = null;
      return;
    }
    var elId = stableId(el);
    if (isCoarseOrPenPointer(ev.pointerType)) {
      touchDownCandidate = {
        pointerId: ev.pointerId,
        el: el,
        id: elId,
        startX: ev.clientX || 0,
        startY: ev.clientY || 0
      };
      var canTouchDrag =
        !!selectedTargetId &&
        elId === selectedTargetId &&
        !!(el.getAttribute && el.getAttribute('data-od-edit-touch-draggable') === 'true');
      if (!canTouchDrag) {
        dragPending = null;
        return;
      }
    } else {
      touchDownCandidate = null;
    }
    var base = readTranslateBase(el);
    var pEl = el.parentElement;
    var pSibs = getRenderableSiblings(pEl);
    var initSibIdx = pSibs.indexOf(el);
    var useFlowReorder = !!(
      !ev.shiftKey &&
      (flowReorderMode || ev.altKey) &&
      pEl &&
      pSibs.length > 1 &&
      initSibIdx >= 0 &&
      typeof el.getAttribute === 'function' &&
      el.getAttribute('data-od-id')
    );
    var isHorizontalFlow = false;
    if (useFlowReorder && pEl && window.getComputedStyle) {
      try {
        var fpcs = window.getComputedStyle(pEl);
        var fdisp = String(fpcs.display || '').toLowerCase();
        var fdir = String(fpcs.flexDirection || '').toLowerCase();
        if (fdisp.indexOf('flex') !== -1) {
          isHorizontalFlow = fdir.indexOf('column') === -1;
        } else if (fdisp.indexOf('grid') !== -1) {
          isHorizontalFlow = true;
        }
      } catch (e) {}
    }
    dragPending = {
      el: el,
      id: elId,
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      latestX: ev.clientX,
      latestY: ev.clientY,
      prefix: base.prefix,
      baseTx: base.tx,
      baseTy: base.ty,
      origTransform: (el.style && el.style.transform) || '',
      origDisplay: (el.style && el.style.display) || '',
      prevWillChange: (el.style && el.style.willChange) || '',
      startRect: null,
      scaleX: 1,
      scaleY: 1,
      canProjectRect: false,
      rectDirty: false,
      flowReorder: useFlowReorder,
      isHorizontalFlow: isHorizontalFlow,
      parentEl: pEl,
      initialSiblings: useFlowReorder ? pSibs.slice() : null,
      initialSiblingIdx: initSibIdx,
      started: false
    };
  }, true);
  document.addEventListener('pointerup', function(ev){
    var wasDragging = !!(dragPending && dragPending.started);
    if (dragPending) {
      if (dragPending.pointerId === undefined || ev.pointerId === undefined || ev.pointerId === dragPending.pointerId) {
        finishDragCommit(ev);
      }
    }
    if (
      enabled &&
      !activeTextEdit &&
      !wasDragging &&
      isCoarseOrPenPointer(ev.pointerType) &&
      touchDownCandidate &&
      (touchDownCandidate.pointerId === undefined || ev.pointerId === undefined || ev.pointerId === touchDownCandidate.pointerId)
    ) {
      var cand = touchDownCandidate;
      touchDownCandidate = null;
      var movedDist =
        Math.abs((ev.clientX || 0) - cand.startX) + Math.abs((ev.clientY || 0) - cand.startY);
      if (movedDist <= 14 && cand.el && cand.el.isConnected) {
        var nowUp = Date.now();
        if (
          lastTouchTap &&
          lastTouchTap.id === cand.id &&
          nowUp - lastTouchTap.time <= 380 &&
          Math.abs((ev.clientX || 0) - lastTouchTap.x) <= 28 &&
          Math.abs((ev.clientY || 0) - lastTouchTap.y) <= 28
        ) {
          lastTouchTap = null;
          cancelPendingHover();
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
          suppressNextClickAfterTouchDblTap = true;
          suppressNextDblClickAfterTouchDblTap = true;
          touchDblTapSuppressUntil = nowUp + 420;
          setSelectedTarget(cand.id);
          renderSelectedChromeForCurrent();
          triggerInlineEditOrDrillDown(cand.el, ev);
          return;
        }
        lastTouchTap = {
          id: cand.id,
          time: nowUp,
          x: ev.clientX || 0,
          y: ev.clientY || 0
        };
      } else {
        lastTouchTap = null;
      }
    }
  }, true);
  document.addEventListener('pointercancel', function(ev){
    touchDownCandidate = null;
    if (!dragPending) return;
    if (dragPending.pointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== dragPending.pointerId) return;
    cancelActiveDrag(true);
  }, true);
  document.addEventListener('click', function(ev){
    if (!enabled) return;
    if (suppressNextClickAfterTouchDblTap) {
      var activeClickSuppress = Date.now() <= touchDblTapSuppressUntil;
      suppressNextClickAfterTouchDblTap = false;
      if (activeClickSuppress) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
        return;
      }
    }
    if (justDragged) {
      justDragged = false;
      if (justDraggedTimer) {
        clearTimeout(justDraggedTimer);
        justDraggedTimer = 0;
      }
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    if (ev.target && ev.target.closest && ev.target.closest('[data-od-editing="true"]')) {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
      return;
    }
    cancelPendingHover();
    ev.preventDefault();
    ev.stopPropagation();
    var el = closestTarget(ev);
    if (!el) {
      syncCanvasInteractionFocus(isCanvasOrHotkeyCaptureNode(ev && ev.target));
      if (activeTextEdit) finishActiveTextEdit(true);
      setSelectedTarget(null);
      clearGuidesLayer();
      postToParent({ type: 'od-edit-background' });
      return;
    }
    if (activeTextEdit && activeTextEdit.el === el) {
      syncCanvasInteractionFocus(isCanvasOrHotkeyCaptureNode(el));
      return;
    }
    if (activeTextEdit && activeTextEdit.el !== el) finishActiveTextEdit(true);
    var selectedTarget = targetFrom(el, true);
    if (!inspectOnly && ev.shiftKey && selectedTargetId) {
      toggleMultiSelectedTarget(selectedTarget.id);
      var primaryEl = selectedTargetId ? findById(selectedTargetId) : el;
      syncCanvasInteractionFocus(isCanvasOrHotkeyCaptureNode(primaryEl));
      var primaryTarget = primaryEl ? targetFrom(primaryEl, true) : selectedTarget;
      postToParent({
        type: 'od-edit-select',
        target: primaryTarget,
        selectedIds: selectedTargetIds.slice()
      });
      return;
    }
    syncCanvasInteractionFocus(isCanvasOrHotkeyCaptureNode(el));
    setSelectedTarget(selectedTarget.id);
    renderSelectedChromeForCurrent();
    postToParent({
      type: 'od-edit-select',
      target: selectedTarget,
      selectedIds: [selectedTarget.id]
    });
  }, true);
  document.addEventListener('dblclick', function(ev){
    if (!enabled || inspectOnly) return;
    if (suppressNextDblClickAfterTouchDblTap) {
      var activeDblSuppress = Date.now() <= touchDblTapSuppressUntil;
      clearTouchDblTapSuppression();
      if (activeDblSuppress) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
        return;
      }
    }
    if (ev.target && ev.target.closest && ev.target.closest('[data-od-editing="true"]')) return;
    cancelPendingHover();
    ev.preventDefault();
    ev.stopPropagation();
    lastTouchTap = null;
    var el = closestTarget(ev);
    if (!el) return;
    triggerInlineEditOrDrillDown(el, ev);
  }, true);
  if (window.__odEditGuard && window.__odEditGuard.hasPreCaptureHook) {
    window.__odEditGuard.claimNextBridgeKeydown = true;
  }
  window.addEventListener('keydown', function(ev){
    if (!enabled || inspectOnly) return;
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.defaultPrevented) return;
    if (hasActiveOrJustExitedLockOrFs()) return;
    var t = ev.target;
    var activeEl = document.activeElement;
    var selTargetEl = selectedTargetId ? findById(selectedTargetId) : null;
    var isCanvasFocus =
      canvasInteractionFocused ||
      isCanvasOrHotkeyCaptureNode(t) ||
      isCanvasOrHotkeyCaptureNode(activeEl) ||
      isCanvasOrHotkeyCaptureNode(selTargetEl);
    if (isCanvasFocus) return;
    var inNativeField =
      !activeTextEdit &&
      ((t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) ||
        (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT' || activeEl.isContentEditable)));
    var key = String(ev.key || '');
    var lower = key.toLowerCase();
    var isMod = !!(ev.metaKey || ev.ctrlKey) && !ev.altKey;
    if (isMod && (lower === 'z' || (!ev.shiftKey && lower === 'y'))) {
      if (inNativeField) return;
      var isRedo = lower === 'y' || !!ev.shiftKey;
      if (activeTextEdit) {
        var editEl = activeTextEdit.editEl || activeTextEdit.el;
        var curVal = readEditableDomText(editEl, false);
        if (curVal !== activeTextEdit.originalText.trim()) {
          // Let native contenteditable undo/redo operate on active inline typing
          return;
        }
        finishActiveTextEdit(false);
      }
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
      else if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
      postToParent({ type: 'od-edit-history-hotkey', action: isRedo ? 'redo' : 'undo' });
      return;
    }
    if (activeTextEdit || inNativeField) return;
    if (isMod && !ev.shiftKey && lower === 'd' && selectedTargetId) {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
      postToParent({ type: 'od-edit-duplicate-hotkey', id: selectedTargetId });
      return;
    }
    if ((key === 'Delete' || key === 'Backspace') && selectedTargetId && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
      postToParent({ type: 'od-edit-delete-hotkey', id: selectedTargetId });
      return;
    }
    if (key === 'Enter' && selectedTargetId && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
      var curEl = findById(selectedTargetId);
      if (!curEl) return;
      if (ev.shiftKey) {
        var ancs = ancestorsFor(curEl);
        if (ancs.length > 0) {
          var parentEl = findById(ancs[ancs.length - 1].id);
          if (parentEl) {
            if (typeof ev.preventDefault === 'function') ev.preventDefault();
            if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
            syncCanvasInteractionFocus(isCanvasOrHotkeyCaptureNode(parentEl));
            var pTarget = targetFrom(parentEl, true);
            setSelectedTarget(pTarget.id);
            renderSelectedChromeForCurrent();
            postToParent({ type: 'od-edit-select', target: pTarget });
          }
        }
        return;
      }
      var curTextInfo = editableTextInfo(curEl);
      if (curTextInfo.canEdit || curTextInfo.hasSegments) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
        makeEditable(curEl, null);
        return;
      }
      var curKids = childrenFor(curEl);
      if (curKids.length > 0) {
        var firstKidEl = findById(curKids[0].id);
        if (firstKidEl) {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          syncCanvasInteractionFocus(isCanvasOrHotkeyCaptureNode(firstKidEl));
          var kTarget = targetFrom(firstKidEl, true);
          setSelectedTarget(kTarget.id);
          renderSelectedChromeForCurrent();
          postToParent({ type: 'od-edit-select', target: kTarget });
        }
      }
    }
  }, true);
  document.addEventListener('pointerover', function(ev){
    if (!enabled) return;
    // A drag in progress owns the overlay (selection chrome only); pointerover
    // must not surface hover reference guides that would clutter the move.
    if (dragPending && dragPending.started) return;
    // While editing, hovering must not retarget the inspector or surface a new
    // affordance — that's the other half of the #3646 instability. It should
    // still draw the selected-vs-hover spacing overlay, though.
    if (activeTextEdit) {
      var hoverEditEl = closestTarget(ev);
      if (!hoverEditEl) {
        clearHoverTracking();
        renderSelectedChromeForCurrent();
        return;
      }
      scheduleHoverUpdate(hoverEditEl, true);
      return;
    }
    if (isCoarseOrPenPointer(ev.pointerType)) return;
    if (ev.target && ev.target.closest && ev.target.closest('[data-od-editing="true"]')) return;
    var el = closestTarget(ev);
    if (!el) return;
    scheduleHoverUpdate(el, false);
  }, true);
  document.addEventListener('pointermove', function(ev){
    if (!enabled) return;
    // Active/candidate drag takes over pointermove: translate the element live
    // inside a single rAF frame and reuse GPU-composited guide nodes with zero forced reflows.
    if (dragPending) {
      if (dragPending.pointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== dragPending.pointerId) {
        return;
      }
      if ((ev.pointerType === 'mouse' || ev.pointerType === undefined) && typeof ev.buttons === 'number' && (ev.buttons & 1) === 0) {
        finishDragCommit(ev);
        return;
      }
      dragPending.latestX = ev.clientX;
      dragPending.latestY = ev.clientY;
      var dx = ev.clientX - dragPending.startX;
      var dy = ev.clientY - dragPending.startY;
      if (!dragPending.started && (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD)) {
        cancelPendingHover();
        dragPending.started = true;
        dragPending.el.style.willChange = 'transform';
        try {
          if (typeof dragPending.el.setPointerCapture === 'function' && ev.pointerId !== undefined) {
            dragPending.el.setPointerCapture(ev.pointerId);
          }
        } catch (e) {}
        // transform() has no effect on non-replaced inline elements (plain
        // <span>/<a>), so bump those to inline-block once so the drag is
        // visible; the change is persisted with the transform on commit.
        try {
          var disp = window.getComputedStyle(dragPending.el).display;
          if (disp === 'inline') {
            dragPending.el.style.display = 'inline-block';
            dragPending.bumpedDisplay = true;
          }
        } catch (e) {}
        dragPending.startRect = rectFor(dragPending.el);
        if (dragPending.startRect && dragPending.el.offsetWidth > 0 && dragPending.startRect.width > 0) {
          var rx = dragPending.startRect.width / dragPending.el.offsetWidth;
          if (rx > 0.05 && rx < 20) dragPending.scaleX = rx;
        }
        if (dragPending.startRect && dragPending.el.offsetHeight > 0 && dragPending.startRect.height > 0) {
          var ry = dragPending.startRect.height / dragPending.el.offsetHeight;
          if (ry > 0.05 && ry < 20) dragPending.scaleY = ry;
        }
        dragPending.canProjectRect = !dragPending.prefix && !hasTransformedAncestor(dragPending.el);
        dragPending.rectDirty = false;
        // Grabbing an unselected element selects it first, so the panel + the
        // selection chrome follow the element being moved.
        if (selectedTargetId !== dragPending.id) {
          setSelectedTarget(dragPending.id);
          postToParent({ type: 'od-edit-select', target: targetFrom(dragPending.el, true) });
        }
      }
      if (dragPending.started) {
        ev.preventDefault();
        if (dragPending.flowReorder && dragPending.parentEl) {
          var liveSibs = getRenderableSiblings(dragPending.parentEl);
          var curIdx = liveSibs.indexOf(dragPending.el);
          if (curIdx >= 0) {
            for (var si = 0; si < liveSibs.length; si++) {
              if (si === curIdx) continue;
              var sibEl = liveSibs[si];
              var sibRect = sibEl.getBoundingClientRect ? sibEl.getBoundingClientRect() : null;
              if (!sibRect || sibRect.width <= 0 || sibRect.height <= 0) continue;
              var midX = sibRect.left + sibRect.width / 2;
              var midY = sibRect.top + sibRect.height / 2;
              if (dragPending.isHorizontalFlow) {
                if (si < curIdx && ev.clientX < midX) {
                  dragPending.parentEl.insertBefore(dragPending.el, sibEl);
                  renderSelectedChromeForCurrent();
                  break;
                }
                if (si > curIdx && ev.clientX > midX) {
                  var afterSib = liveSibs[si + 1] || null;
                  if (afterSib) dragPending.parentEl.insertBefore(dragPending.el, afterSib);
                  else dragPending.parentEl.appendChild(dragPending.el);
                  renderSelectedChromeForCurrent();
                  break;
                }
              } else {
                if (si < curIdx && ev.clientY < midY) {
                  dragPending.parentEl.insertBefore(dragPending.el, sibEl);
                  renderSelectedChromeForCurrent();
                  break;
                }
                if (si > curIdx && ev.clientY > midY) {
                  var afterVSib = liveSibs[si + 1] || null;
                  if (afterVSib) dragPending.parentEl.insertBefore(dragPending.el, afterVSib);
                  else dragPending.parentEl.appendChild(dragPending.el);
                  renderSelectedChromeForCurrent();
                  break;
                }
              }
            }
          }
          return;
        }
        if (!dragRafId) {
          dragRafId = scheduleGuideFrame(applyDragFrame);
        }
      }
      return;
    }
    if (isCoarseOrPenPointer(ev.pointerType)) return;
    var hoveredEl = closestTarget(ev);
    if (activeTextEdit) {
      if (!hoveredEl || (activeTextEdit.el && stableId(activeTextEdit.el) === stableId(hoveredEl))) {
        if (lastHoverId !== null || pendingHoverEl !== null) {
          clearHoverTracking();
          renderSelectedChromeForCurrent();
        }
      }
      return;
    }
    if (!hoveredEl) {
      if (lastHoverId !== null || pendingHoverEl !== null) {
        clearHoverTracking();
        renderSelectedChromeForCurrent();
      }
      return;
    }
    // A toolbar toggle or iframe visibility swap can leave the pointer inside
    // the same DOM element without producing a fresh pointerover. Treat normal
    // movement as the recovery path; scheduleHoverUpdate coalesces rapid sweeps into rAF.
    scheduleHoverUpdate(hoveredEl, false);
  }, true);
  var resizeTargetsTimer = 0;
  var resizeChromeScheduled = false;
  window.addEventListener('resize', function(){
    if (!enabled) return;
    if (!resizeChromeScheduled) {
      resizeChromeScheduled = true;
      scheduleGuideFrame(function(){
        resizeChromeScheduled = false;
        if (enabled) renderSelectedChromeForCurrent();
      });
    }
    if (resizeTargetsTimer) clearTimeout(resizeTargetsTimer);
    resizeTargetsTimer = setTimeout(function(){
      resizeTargetsTimer = 0;
      postTargets();
    }, 150);
  });
  var hoverGuidesScrollScheduled = false;
  // Guides are drawn in viewport (fixed) coordinates, so any scroll — page or
  // inner container — invalidates them; re-measure the tracked hover & selected elements.
  window.addEventListener('scroll', function(){
    if (!enabled || hoverGuidesScrollScheduled) return;
    hoverGuidesScrollScheduled = true;
    scheduleGuideFrame(function(){
      hoverGuidesScrollScheduled = false;
      if (!enabled) return;
      if (dragPending && dragPending.started) {
        dragPending.rectDirty = true;
        if (guidesEnabled && dragPending.el && dragPending.el.isConnected) {
          var scrolledRect = rectFor(dragPending.el);
          if (scrolledRect && dragPending.canProjectRect) {
            var sdx = Math.round(dragPending.latestX - dragPending.startX);
            var sdy = Math.round(dragPending.latestY - dragPending.startY);
            dragPending.startRect = {
              x: scrolledRect.x - sdx,
              y: scrolledRect.y - sdy,
              width: scrolledRect.width,
              height: scrolledRect.height
            };
            dragPending.rectDirty = false;
          }
          updateDragGuidesForRect(scrolledRect);
        }
        return;
      }
      if (!lastHoverEl) {
        renderSelectedChromeForCurrent();
        return;
      }
      if (!lastHoverEl.isConnected) {
        lastHoverEl = null;
        clearGuidesLayer();
        renderSelectedChromeForCurrent();
        return;
      }
      var hoverRect = rectFor(lastHoverEl);
      if (hoverRect) {
        renderHoverRelation({ id: stableId(lastHoverEl), rect: hoverRect });
      }
    });
  }, true);
  window.addEventListener('blur', function(){
    cancelActiveDrag(true);
  });
  document.addEventListener('dragover', function(ev){
    if (!enabled || inspectOnly || !ev.dataTransfer) return;
    var types = ev.dataTransfer.types ? Array.prototype.slice.call(ev.dataTransfer.types) : [];
    var hasComp = types.indexOf('application/x-hidesign-component') !== -1;
    var hasRes = types.indexOf('application/x-hidesign-resource') !== -1;
    if (!hasComp && !hasRes) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
    var el = closestTarget(ev);
    if (el) scheduleHoverUpdate(el, false);
  }, true);
  document.addEventListener('drop', function(ev){
    if (!enabled || inspectOnly || !ev.dataTransfer) return;
    var rawResPayload = '';
    try {
      rawResPayload = ev.dataTransfer.getData('application/x-hidesign-resource');
    } catch (e) {}
    if (rawResPayload) {
      ev.preventDefault();
      ev.stopPropagation();
      clearHoverTracking();
      clearGuidesLayer();
      var parsedRes = null;
      try { parsedRes = JSON.parse(rawResPayload); } catch (e) {}
      if (!parsedRes || typeof parsedRes.uri !== 'string' || !parsedRes.uri.trim()) return;
      var rawDropNode = ev.target && ev.target.nodeType === 1 ? ev.target : null;
      var hitEl = closestTarget(ev) || (selectedTargetId ? findById(selectedTargetId) : null) || document.body;
      var candidateSvg =
        (rawDropNode && rawDropNode.closest && rawDropNode.closest('svg')) ||
        (hitEl && hitEl !== document.body && hitEl.closest && hitEl.closest('svg')) ||
        null;
      if (candidateSvg && !isHostNode(candidateSvg) && isSourceMappable(candidateSvg)) {
        hitEl = candidateSvg;
      }
      var hitId = hitEl === document.body ? '__body__' : stableId(hitEl);
      var hitTag = hitEl && hitEl.tagName ? hitEl.tagName.toLowerCase() : 'body';
      var resCanInside =
        hitEl === document.body ||
        (isLayoutContainer(hitEl) &&
          hitTag !== 'button' &&
          hitTag !== 'a' &&
          hitTag !== 'img' &&
          hitTag !== 'svg');
      var resPos = resCanInside ? 'inside' : 'after';
      var targetBox = undefined;
      if (hitEl && hitEl !== document.body && hitEl.getBoundingClientRect) {
        var hdr = hitEl.getBoundingClientRect();
        if (!resCanInside && ev.clientY < hdr.top + hdr.height / 2) resPos = 'before';
        targetBox = {
          width: Math.round(hdr.width),
          height: Math.round(hdr.height),
          className: (hitEl.getAttribute && hitEl.getAttribute('class')) || '',
          style: (hitEl.getAttribute && hitEl.getAttribute('style')) || ''
        };
      }
      postToParent({
        type: 'od-edit-drop-resource',
        id: hitId,
        tagName: hitTag,
        position: resPos,
        targetBox: targetBox,
        resource: parsedRes
      });
      return;
    }
    var rawPayload = '';
    try {
      rawPayload = ev.dataTransfer.getData('application/x-hidesign-component');
    } catch (e) {}
    if (!rawPayload) return;
    ev.preventDefault();
    ev.stopPropagation();
    var parsed = null;
    try { parsed = JSON.parse(rawPayload); } catch (e) {}
    if (!parsed || typeof parsed.html !== 'string' || !parsed.html.trim()) return;
    var dropEl = closestTarget(ev) || (selectedTargetId ? findById(selectedTargetId) : null) || document.body;
    var dropId = dropEl === document.body ? '__body__' : stableId(dropEl);
    var dropTag = dropEl && dropEl.tagName ? dropEl.tagName.toLowerCase() : '';
    var canDropInside = dropEl === document.body || (isLayoutContainer(dropEl) && dropTag !== 'button' && dropTag !== 'a');
    var pos = canDropInside ? 'inside' : 'after';
    if (!canDropInside && dropEl && dropEl.getBoundingClientRect) {
      var dr = dropEl.getBoundingClientRect();
      if (ev.clientY < dr.top + dr.height / 2) pos = 'before';
    }
    postToParent({
      type: 'od-edit-drop-insert',
      id: dropId,
      position: pos,
      html: parsed.html,
      label: parsed.label || ''
    });
  }, true);
  function bootEditBridge(){
    postTargets();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootEditBridge);
  else setTimeout(bootEditBridge, 0);
  document.documentElement.toggleAttribute('data-od-edit-mode', enabled);
})();</script>`;
}

export function buildManualEditBridgeStyle(): string {
  return `<style data-od-edit-bridge-style>
html[data-od-edit-mode] body * { cursor: pointer !important; }
html[data-od-edit-mode] [data-od-edit-selected] {
  outline: none !important;
}
html[data-od-edit-mode] [data-od-edit-touch-draggable="true"] {
  touch-action: none !important;
}
html[data-od-edit-mode] [data-od-editing="true"] {
  outline: none !important;
  cursor: text !important;
}
[data-od-edit-guides-layer] {
  position: fixed;
  inset: 0;
  z-index: 2147483646;
  pointer-events: none;
  font: 11px/1.2 Inter, system-ui, sans-serif;
}
[data-od-edit-guides-layer] .od-edit-guide-box {
  position: fixed;
  border: 1px solid var(--selected, var(--accent, CanvasText));
  box-sizing: border-box;
}
[data-od-edit-guides-layer] .od-edit-guide-box-hover {
  border-style: dashed;
}
[data-od-edit-guides-layer] .od-edit-guide-box-selected {
  border-style: solid;
}
[data-od-edit-guides-layer] .od-edit-guide-box-multi {
  border-style: dashed;
  border-width: 1.5px;
  background: color-mix(in srgb, var(--selected, var(--accent, CanvasText)) 7%, transparent);
}
[data-od-edit-guides-layer] .od-edit-guide-handle {
  position: fixed;
  width: 10px;
  height: 10px;
  margin-left: -5px;
  margin-top: -5px;
  border: 2px solid var(--selected, var(--accent, CanvasText));
  border-radius: 999px;
  background: Canvas;
  box-sizing: border-box;
}
[data-od-edit-guides-layer] .od-edit-guide-line {
  position: fixed;
  background: color-mix(in srgb, var(--amber, var(--selected, var(--accent, CanvasText))) 70%, transparent);
}
[data-od-edit-guides-layer] .od-edit-guide-line-v {
  width: 1px;
}
[data-od-edit-guides-layer] .od-edit-guide-line-h {
  height: 1px;
}
[data-od-edit-guides-layer] .od-edit-guide-line-distance {
  background: var(--amber, var(--selected, var(--accent, CanvasText)));
}
[data-od-edit-guides-layer] .od-edit-guide-line-reference {
  background: color-mix(in srgb, var(--amber, var(--selected, var(--accent, CanvasText))) 36%, transparent);
}
[data-od-edit-guides-layer] .od-edit-guide-measure {
  position: fixed;
  padding: 3px 6px;
  border-radius: 4px;
  background: var(--amber, var(--selected, var(--accent, CanvasText)));
  color: var(--accent-contrast, Canvas);
  box-shadow: 0 5px 16px color-mix(in srgb, var(--selected, var(--accent, CanvasText)) 18%, transparent);
}
</style>`;
}

import { registerManualEditInjectorHooks } from './manualEditHooks';
registerManualEditInjectorHooks({
  buildManualEditKeyboardGuard,
  buildManualEditBridgeStyle,
  buildManualEditBridge,
});
