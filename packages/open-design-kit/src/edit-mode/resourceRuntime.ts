export type SandboxRenderProfile = 'live' | 'flow' | 'thumbnail' | 'pdf';

export interface PreInlinedResourceEntry {
  uri: string;
  mimeType: string;
  /** Content SHA-256 of this pre-inlined entry so `resourceLock` historical pins never silently inline a newer version */
  sha256?: string;
  /** Synchronous `data:...` URI for `<24KB` vectors/icons or offline standalone/PDF compilation */
  dataUrl?: string;
  /** Optional raw UTF-8 text (for `dataset`, `svg`, `motion`, `glossary`) */
  text?: string;
  /** Optional paired dark-mode `data:...` URI for dual-polarity `res://vector/...` logos */
  darkDataUrl?: string;
  darkMimeType?: string;
  /** Optional static first-frame poster `data:image/...` for `flow` / `thumbnail` / `pdf` degradation */
  posterDataUrl?: string;
  /** Optional lightweight metadata (e.g. spritesheet `frameWidth`, `frameHeight`, `fps`, `animations`) */
  meta?: Record<string, unknown>;
}

export const TRANSPARENT_1X1_GIF_DATA_URI =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function escapeHtmlAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function splitRawScriptAndStyleSegments(
  html: string
): Array<{ isRaw: boolean; tag?: 'script' | 'style'; text: string }> {
  const out: Array<{ isRaw: boolean; tag?: 'script' | 'style'; text: string }> = [];
  const re = /<(script|style)\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m.index > last) {
      out.push({ isRaw: false, text: html.slice(last, m.index) });
    }
    const tag = m[1]!.toLowerCase() === 'script' ? 'script' : 'style';
    out.push({ isRaw: true, tag, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < html.length) {
    out.push({ isRaw: false, text: html.slice(last) });
  }
  return out;
}

function resolveLockedInlineEntry(
  uri: string,
  inlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>,
  resourceLock?: Readonly<Record<string, string>>
): PreInlinedResourceEntry | undefined {
  const hit = inlineMap?.[uri];
  if (!hit) return undefined;
  const lockedSha = resourceLock?.[uri];
  if (lockedSha && hit.sha256 && lockedSha.toLowerCase() !== hit.sha256.toLowerCase()) {
    return undefined;
  }
  return hit;
}

function rewriteCssResUrls(
  cssText: string,
  inlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>,
  resourceLock?: Readonly<Record<string, string>>
): string {
  if (!cssText || !cssText.includes('res://') || !inlineMap) return cssText;
  return cssText.replace(
    /url\(\s*(?:"(res:\/\/[^"]+)"|'(res:\/\/[^']+)'|(res:\/\/[^)\s"']+))\s*\)/gi,
    (full, dq?: string, sq?: string, bare?: string) => {
      const uri = (dq || sq || bare || '').trim();
      const hit = resolveLockedInlineEntry(uri, inlineMap, resourceLock);
      if (hit?.dataUrl) {
        return `url("${hit.dataUrl.replace(/"/g, '%22')}")`;
      }
      return full;
    }
  );
}

export interface CompileResourceMarkupOptions {
  renderProfile?: SandboxRenderProfile;
  effectiveTheme?: 'light' | 'dark';
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
  resourceLock?: Readonly<Record<string, string>>;
}

/**
 * Compile-time zero-race transformer for `res://...` attributes in prototype HTML:
 * - Prevents browser `ERR_UNKNOWN_URL_SCHEME` & false `img.onerror` events by rewriting
 *   un-inlined `<img src="res://...">` to `src="data:image/gif;base64,..."` + `data-hd-res="res://..."`.
 * - Synchronously inlines `<24KB` vectors/icons (with dual-polarity `data-hd-light-src` / `data-hd-dark-src`)
 *   or full offline bundle entries when provided in `resourceInlineMap`.
 * - Enforces 4-tier `renderProfile`: `'flow' | 'thumbnail' | 'pdf'` automatically mute `<audio>`/`<video>`
 *   and degrade `<video>` loops to static `posterDataUrl` covers.
 */
export function compilePrototypeResourceMarkup(
  rawHtml: string,
  opts?: CompileResourceMarkupOptions
): string {
  if (!rawHtml || !rawHtml.includes('res://')) return rawHtml;

  const profile: SandboxRenderProfile = opts?.renderProfile || 'live';
  const isStaticDegraded = profile === 'flow' || profile === 'thumbnail' || profile === 'pdf';
  const isDark = opts?.effectiveTheme === 'dark';
  const inlineMap = opts?.resourceInlineMap;
  const resourceLock = opts?.resourceLock;

  return splitRawScriptAndStyleSegments(rawHtml)
    .map((seg) => {
      if (seg.isRaw) {
        if (seg.tag === 'style') {
          return rewriteCssResUrls(seg.text, inlineMap, resourceLock);
        }
        return seg.text;
      }

      let chunk = seg.text;
      if (inlineMap && chunk.includes('res://')) {
        chunk = chunk.replace(
          /(\bstyle\s*=\s*)(?:"([^"]*res:\/\/[^"]*)"|'([^']*res:\/\/[^']*)')/gi,
          (full, prefix: string, dq?: string, sq?: string) => {
            const q = dq !== undefined ? '"' : "'";
            const body = dq ?? sq ?? '';
            const nextBody = rewriteCssResUrls(body, inlineMap, resourceLock);
            return `${prefix}${q}${nextBody}${q}`;
          }
        );
      }

      return chunk.replace(
        /<(img|audio|video|source)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi,
        (fullTag, rawTag: string, rawAttrs: string) => {
          const tag = rawTag.toLowerCase();
          if (!rawAttrs.includes('res://')) return fullTag;

          const srcAttrRe = /\s+src\s*=\s*(?:"(res:\/\/[^"]*)"|'(res:\/\/[^']*)'|(res:\/\/[^\s>"']+))/i;
          const posterAttrRe =
            /\s+poster\s*=\s*(?:"(res:\/\/[^"]*)"|'(res:\/\/[^']*)'|(res:\/\/[^\s>"']+))/i;
          const srcMatch = srcAttrRe.exec(rawAttrs);
          const posterMatch = posterAttrRe.exec(rawAttrs);
          if (!srcMatch && !posterMatch) return fullTag;

          let attrs = rawAttrs;
          if (posterMatch) {
            const posterUri = (posterMatch[1] || posterMatch[2] || posterMatch[3] || '').trim();
            const posterEntry = resolveLockedInlineEntry(posterUri, inlineMap, resourceLock);
            const resolvedPoster = posterEntry?.posterDataUrl || posterEntry?.dataUrl;
            attrs = attrs.replace(
              posterAttrRe,
              resolvedPoster
                ? ` poster="${escapeHtmlAttr(resolvedPoster)}" data-hd-res-poster="${escapeHtmlAttr(posterUri)}"`
                : ` data-hd-res-poster="${escapeHtmlAttr(posterUri)}"`
            );
          }

          if (!srcMatch) {
            return `<${rawTag}${attrs}>`;
          }

          const uri = (srcMatch[1] || srcMatch[2] || srcMatch[3] || '').trim();
          const pre = resolveLockedInlineEntry(uri, inlineMap, resourceLock);

          if (tag === 'img') {
            const isSprite = /^res:\/\/spritesheet\//i.test(uri);
            if (isStaticDegraded && isSprite && pre?.posterDataUrl) {
              attrs = attrs.replace(
                srcAttrRe,
                ` src="${escapeHtmlAttr(pre.posterDataUrl)}" data-hd-res="${escapeHtmlAttr(uri)}" data-hd-res-static="1"`
              );
              return `<${rawTag}${attrs}>`;
            }
            if (pre?.dataUrl) {
              const activeSrc = isDark && pre.darkDataUrl ? pre.darkDataUrl : pre.dataUrl;
              const dualAttrs = pre.darkDataUrl
                ? ` data-hd-light-src="${escapeHtmlAttr(pre.dataUrl)}" data-hd-dark-src="${escapeHtmlAttr(pre.darkDataUrl)}"`
                : '';
              attrs = attrs.replace(
                srcAttrRe,
                ` src="${escapeHtmlAttr(activeSrc)}" data-hd-res="${escapeHtmlAttr(uri)}"${dualAttrs}`
              );
              return `<${rawTag}${attrs}>`;
            }
            attrs = attrs.replace(
              srcAttrRe,
              ` src="${TRANSPARENT_1X1_GIF_DATA_URI}" data-hd-res="${escapeHtmlAttr(uri)}"`
            );
            return `<${rawTag}${attrs}>`;
          }

          if (tag === 'audio') {
            if (isStaticDegraded) {
              attrs = attrs
                .replace(/\s+autoplay(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?/gi, '')
                .replace(
                  srcAttrRe,
                  ` muted data-hd-res="${escapeHtmlAttr(uri)}" data-hd-res-muted="1"`
                );
              return `<${rawTag}${attrs}>`;
            }
            if (pre?.dataUrl) {
              attrs = attrs.replace(
                srcAttrRe,
                ` src="${escapeHtmlAttr(pre.dataUrl)}" data-hd-res="${escapeHtmlAttr(uri)}"`
              );
              return `<${rawTag}${attrs}>`;
            }
            attrs = attrs.replace(srcAttrRe, ` data-hd-res="${escapeHtmlAttr(uri)}"`);
            return `<${rawTag}${attrs}>`;
          }

          if (tag === 'video') {
            if (isStaticDegraded) {
              const poster = pre?.posterDataUrl || TRANSPARENT_1X1_GIF_DATA_URI;
              attrs = attrs
                .replace(/\s+autoplay(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?/gi, '')
                .replace(
                  srcAttrRe,
                  ` muted poster="${escapeHtmlAttr(poster)}" data-hd-res="${escapeHtmlAttr(uri)}" data-hd-res-static="1"`
                );
              return `<${rawTag}${attrs}>`;
            }
            if (pre?.dataUrl) {
              attrs = attrs.replace(
                srcAttrRe,
                ` src="${escapeHtmlAttr(pre.dataUrl)}" data-hd-res="${escapeHtmlAttr(uri)}"`
              );
              return `<${rawTag}${attrs}>`;
            }
            attrs = attrs.replace(srcAttrRe, ` data-hd-res="${escapeHtmlAttr(uri)}"`);
            return `<${rawTag}${attrs}>`;
          }

          // <source>
          if (isStaticDegraded) {
            attrs = attrs.replace(
              srcAttrRe,
              ` data-hd-res="${escapeHtmlAttr(uri)}" data-hd-res-static="1"`
            );
            return `<${rawTag}${attrs}>`;
          }
          if (pre?.dataUrl) {
            attrs = attrs.replace(
              srcAttrRe,
              ` src="${escapeHtmlAttr(pre.dataUrl)}" data-hd-res="${escapeHtmlAttr(uri)}"`
            );
            return `<${rawTag}${attrs}>`;
          }
          attrs = attrs.replace(srcAttrRe, ` data-hd-res="${escapeHtmlAttr(uri)}"`);
          return `<${rawTag}${attrs}>`;
        }
      );
    })
    .join('');
}

export interface BuildHiDesignAssetsBridgeOptions {
  renderProfile?: SandboxRenderProfile;
  parentOrigin?: string;
  resourceLock?: Record<string, string>;
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
}

/**
 * Generates the `<script>` payload defining `window.HiDesignAssets`, intercepting `fetch('res://...')`,
 * `XMLHttpRequest`, `new Audio('res://...')`, dynamic DOM `res://` mutations, dual-polarity dark/light
 * Logo switching, and 4-tier `renderProfile` media degradation — all inside `connect-src 'none'`.
 */
export function buildHiDesignAssetsRuntimeJs(
  opts?: BuildHiDesignAssetsBridgeOptions
): string {
  const profile: SandboxRenderProfile = opts?.renderProfile || 'live';
  const expectedOriginJson = JSON.stringify(opts?.parentOrigin || '*');
  const lockMap = opts?.resourceLock || {};
  const lockJson = JSON.stringify(lockMap).replace(/<\//g, '<\\/');
  const inlineSeed: Record<string, PreInlinedResourceEntry> = {};
  if (opts?.resourceInlineMap) {
    for (const [k, v] of Object.entries(opts.resourceInlineMap)) {
      const lockedSha = lockMap[k];
      if (lockedSha && v.sha256 && lockedSha.toLowerCase() !== v.sha256.toLowerCase()) {
        continue;
      }
      inlineSeed[k] = v;
    }
  }
  const seedJson = JSON.stringify(inlineSeed).replace(/<\//g, '<\\/');

  return `(function(){
  if (window.HiDesignAssets) return;
  var PROFILE = ${JSON.stringify(profile)};
  var IS_STATIC = PROFILE === 'flow' || PROFILE === 'thumbnail' || PROFILE === 'pdf';
  var EXPECTED_ORIGIN = ${expectedOriginJson};
  var RESOURCE_LOCK = ${lockJson};
  var INLINE_MAP = ${seedJson};
  var resolvedCache = Object.create(null);
  var inflight = Object.create(null);
  var pendingRpc = Object.create(null);
  var reqSeq = 0;

  function isResUri(u) {
    return typeof u === 'string' && /^res:\\/\\//i.test(u.trim());
  }

  function isDarkDocument() {
    var d = document.documentElement;
    if (!d) return false;
    var dt = (d.getAttribute('data-theme') || d.getAttribute('data-mode') || '').toLowerCase();
    if (dt === 'dark') return true;
    if (dt === 'light') return false;
    return Boolean(d.classList && d.classList.contains('dark'));
  }

  function dataUrlToBytes(dataUrl) {
    var m = /^data:([^;,]+)(?:;charset=[^;,]+)?(;base64)?,([\\s\\S]*)$/.exec(dataUrl || '');
    if (!m) return null;
    var mime = m[1] || 'application/octet-stream';
    var isB64 = Boolean(m[2]);
    var body = m[3] || '';
    if (isB64) {
      var bin = atob(body.replace(/\\s+/g, ''));
      var arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return { bytes: arr, mime: mime };
    }
    var txt = decodeURIComponent(body);
    return { bytes: new TextEncoder().encode(txt), mime: mime };
  }

  var inlineMetaSeed = Object.create(null);

  function finalizeEntry(uri, raw) {
    if (!raw || raw.ok === false) return null;
    var seedMeta = inlineMetaSeed[uri] || null;
    var mime = raw.mimeType || (seedMeta && seedMeta.mimeType) || 'application/octet-stream';
    var blobUrl = raw.dataUrl || null;
    var textVal = typeof raw.text === 'string' ? raw.text : null;
    var bytesVal = null;
    if (raw.buffer instanceof ArrayBuffer) {
      bytesVal = new Uint8Array(raw.buffer);
      try {
        blobUrl = URL.createObjectURL(new Blob([raw.buffer], { type: mime }));
      } catch (e) {}
    } else if (raw.dataUrl) {
      var dec = dataUrlToBytes(raw.dataUrl);
      if (dec) bytesVal = dec.bytes;
    } else if (textVal !== null) {
      bytesVal = new TextEncoder().encode(textVal);
      try {
        blobUrl = URL.createObjectURL(new Blob([bytesVal], { type: mime }));
      } catch (e) {}
    }

    var darkUrl = raw.darkDataUrl || null;
    if (raw.darkBuffer instanceof ArrayBuffer) {
      try {
        darkUrl = URL.createObjectURL(
          new Blob([raw.darkBuffer], { type: raw.darkMimeType || mime })
        );
      } catch (e) {}
    }

    var entry = {
      uri: uri,
      mimeType: mime,
      url: blobUrl,
      darkUrl: darkUrl,
      posterDataUrl: raw.posterDataUrl || (seedMeta && seedMeta.posterDataUrl) || null,
      bytes: bytesVal,
      text: textVal,
      meta: raw.meta || (seedMeta && seedMeta.meta) || null
    };
    resolvedCache[uri] = entry;
    return entry;
  }

  Object.keys(INLINE_MAP).forEach(function(k) {
    var seed = INLINE_MAP[k];
    if (!seed) return;
    // Only pre-populate resolvedCache when actual payload bytes/dataUrl/text are present;
    // metadata-only seeds (e.g. spritesheet dimensions or video poster covers before binary hydration)
    // stay in inlineMetaSeed so loadEntry() still fetches the real binary from the parent host!
    if (seed.dataUrl || seed.buffer instanceof ArrayBuffer || typeof seed.text === 'string') {
      finalizeEntry(k, seed);
    } else {
      inlineMetaSeed[k] = seed;
    }
  });

  function resendPendingRpcs() {
    if (!window.parent || window.parent === window) return;
    Object.keys(pendingRpc).forEach(function(id) {
      var item = pendingRpc[id];
      if (!item || !item.payload) return;
      try {
        window.parent.postMessage(item.payload, '*');
      } catch (e) {}
    });
  }

  window.addEventListener('message', function(ev) {
    if (ev.source !== window.parent) return;
    if (EXPECTED_ORIGIN !== '*' && ev.origin !== EXPECTED_ORIGIN && ev.origin !== 'null') return;
    var d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'HIDESIGN_RES_HOST_READY') {
      resendPendingRpcs();
      return;
    }
    if (d.type === 'HIDESIGN_RES_DATA' && d.reqId && pendingRpc[d.reqId]) {
      var item = pendingRpc[d.reqId];
      delete pendingRpc[d.reqId];
      if (item && typeof item.cb === 'function') {
        item.cb(d);
      }
    }
  });

  function loadEntry(rawUri) {
    var uri = String(rawUri || '').trim();
    if (!isResUri(uri)) return Promise.resolve(null);
    if (resolvedCache[uri]) return Promise.resolve(resolvedCache[uri]);
    if (inflight[uri]) return inflight[uri];

    if (!window.parent || window.parent === window) {
      return Promise.resolve(null);
    }

    var reqId = 'hdres-' + (++reqSeq) + '-' + Date.now();
    var lockedSha = RESOURCE_LOCK[uri] || undefined;
    var payload = {
      type: 'HIDESIGN_RES_FETCH',
      reqId: reqId,
      uri: uri,
      sha256: lockedSha,
      renderProfile: PROFILE
    };
    var p = new Promise(function(resolve) {
      var retryTimers = [];
      function clearAllTimers() {
        clearTimeout(timer);
        for (var i = 0; i < retryTimers.length; i++) clearTimeout(retryTimers[i]);
      }
      var timer = setTimeout(function() {
        if (pendingRpc[reqId]) {
          clearAllTimers();
          delete pendingRpc[reqId];
          delete inflight[uri];
          resolve(null);
        }
      }, 6000);
      [120, 450, 1200].forEach(function(delayMs) {
        retryTimers.push(
          setTimeout(function() {
            if (pendingRpc[reqId] && window.parent && window.parent !== window) {
              try {
                window.parent.postMessage(payload, '*');
              } catch (e) {}
            }
          }, delayMs)
        );
      });
      pendingRpc[reqId] = {
        payload: payload,
        cb: function(msg) {
          clearAllTimers();
          delete inflight[uri];
          resolve(finalizeEntry(uri, msg));
        }
      };
      try {
        window.parent.postMessage(payload, '*');
      } catch (e) {
        clearAllTimers();
        delete pendingRpc[reqId];
        delete inflight[uri];
        resolve(null);
      }
    });
    inflight[uri] = p;
    return p;
  }

  function applyPolarityToImg(img, entry) {
    var dark = isDarkDocument();
    var lightSrc = img.getAttribute('data-hd-light-src') || (entry && entry.url) || '';
    var darkSrc = img.getAttribute('data-hd-dark-src') || (entry && entry.darkUrl) || '';
    var target = dark && darkSrc ? darkSrc : lightSrc;
    if (target && img.getAttribute('src') !== target) {
      img.setAttribute('src', target);
    }
  }

  function hydrateElement(el) {
    if (!el || el.nodeType !== 1) return;
    var tag = (el.tagName || '').toLowerCase();
    var rawSrc = el.getAttribute('src');
    if (rawSrc && isResUri(rawSrc)) {
      el.setAttribute('data-hd-res', rawSrc.trim());
      if (tag === 'img') {
        el.setAttribute('src', '${TRANSPARENT_1X1_GIF_DATA_URI}');
      } else {
        el.removeAttribute('src');
      }
    }
    var uri = el.getAttribute('data-hd-res');
    if (uri && isResUri(uri)) {
      if (IS_STATIC && (tag === 'audio' || tag === 'video' || tag === 'source')) {
        if (tag === 'audio' || tag === 'video') {
          try { el.muted = true; el.pause && el.pause(); } catch (e) {}
          el.removeAttribute('autoplay');
        }
        if (tag === 'video') {
          loadEntry(uri).then(function(entry) {
            if (entry && entry.posterDataUrl) {
              el.setAttribute('poster', entry.posterDataUrl);
            }
          });
        }
        return;
      }
      var hasPreLight = el.hasAttribute('data-hd-light-src');
      if (tag === 'img' && hasPreLight) {
        el.removeAttribute('data-hd-res-loading');
        el.removeAttribute('data-hd-res-error');
        applyPolarityToImg(el, null);
        return;
      }
      el.setAttribute('data-hd-res-loading', '1');
      loadEntry(uri).then(function(entry) {
        el.removeAttribute('data-hd-res-loading');
        if (!entry || !entry.url) {
          el.setAttribute('data-hd-res-error', '1');
          return;
        }
        el.removeAttribute('data-hd-res-error');
        if (tag === 'img') {
          if (entry.darkUrl) {
            el.setAttribute('data-hd-light-src', entry.url);
            el.setAttribute('data-hd-dark-src', entry.darkUrl);
          }
          applyPolarityToImg(el, entry);
        } else if (tag === 'audio' || tag === 'video' || tag === 'source') {
          if (el.getAttribute('src') !== entry.url) {
            el.setAttribute('src', entry.url);
            if (tag === 'source' && el.parentElement && typeof el.parentElement.load === 'function') {
              try { el.parentElement.load(); } catch (e) {}
            }
          }
        }
      });
    }

    var inlineStyle = el.getAttribute('style');
    if (inlineStyle && inlineStyle.indexOf('res://') !== -1) {
      var matches = inlineStyle.match(/res:\\/\\/[a-zA-Z0-9_./#-]+/g) || [];
      matches.forEach(function(u) {
        loadEntry(u).then(function(entry) {
          if (!entry || !entry.url) return;
          var cur = el.getAttribute('style') || '';
          if (cur.indexOf(u) !== -1) {
            el.setAttribute('style', cur.split(u).join(entry.url));
          }
        });
      });
    }

    var spriteUri = el.getAttribute('data-hd-sprite');
    if (spriteUri && isResUri(spriteUri) && window.HiDesignAssets) {
      var spriteAnim = el.getAttribute('data-hd-sprite-anim') || '';
      var spriteSig = spriteUri.trim() + '|' + spriteAnim;
      if (el.__hdSpriteSig !== spriteSig) {
        if (typeof el.__hdSpriteStop === 'function') {
          try { el.__hdSpriteStop(); } catch (e) {}
        }
        el.__hdSpriteSig = spriteSig;
        el.__hdSpriteStop = window.HiDesignAssets.mountSprite(
          el,
          spriteUri.trim(),
          spriteAnim || undefined
        );
      }
    }

    var motionUri = el.getAttribute('data-hd-motion');
    if (motionUri && isResUri(motionUri) && window.HiDesignAssets) {
      var cleanMotionUri = motionUri.trim();
      var motionAuto = el.getAttribute('data-hd-motion-autoplay');
      var motionLoop = el.getAttribute('data-hd-motion-loop');
      var motionSig = cleanMotionUri + '|' + (motionAuto || '') + '|' + (motionLoop || '');
      if (el.__hdMotionSig !== motionSig) {
        if (typeof el.__hdMotionStop === 'function') {
          try { el.__hdMotionStop(); } catch (e) {}
        }
        el.__hdMotionSig = motionSig;
        el.__hdMotionStop = window.HiDesignAssets.mountMotion(el, cleanMotionUri, {
          autoplay: motionAuto === 'false' ? false : true,
          loop: motionLoop === 'false' ? false : true
        });
      }
    }

    var dsUri = el.getAttribute('data-hd-dataset');
    if (dsUri && isResUri(dsUri) && window.HiDesignAssets) {
      var cleanDsUri = dsUri.trim();
      if (el.__hdDatasetUri !== cleanDsUri) {
        el.__hdDatasetUri = cleanDsUri;
        if (!el.__hdDatasetTpl && el.firstElementChild) {
          if (!el.hasAttribute('data-hd-runtime-tpl')) {
            el.setAttribute('data-hd-runtime-tpl', el.innerHTML);
          }
          var firstEl = el.firstElementChild;
          if ((firstEl.tagName || '').toLowerCase() === 'template' && firstEl.content && firstEl.content.firstElementChild) {
            el.__hdDatasetTpl = firstEl.content.firstElementChild.cloneNode(true);
          } else {
            el.__hdDatasetTpl = firstEl.cloneNode(true);
          }
        }
        el.setAttribute('data-hd-res-loading', '1');
        window.HiDesignAssets.getDataset(cleanDsUri).then(function(rows) {
          el.removeAttribute('data-hd-res-loading');
          if (!rows || !Array.isArray(rows)) {
            el.setAttribute('data-hd-res-error', '1');
            return;
          }
          el.removeAttribute('data-hd-res-error');
          var tpl = el.__hdDatasetTpl;
          if (!tpl) return;
          el.innerHTML = '';
          for (var rIdx = 0; rIdx < rows.length; rIdx++) {
            var rowObj = rows[rIdx];
            if (!rowObj || typeof rowObj !== 'object') continue;
            var clone = tpl.cloneNode(true);
            var bindTargets = clone.querySelectorAll ? Array.prototype.slice.call(clone.querySelectorAll('[data-hd-field]')) : [];
            if (clone.hasAttribute && clone.hasAttribute('data-hd-field')) bindTargets.unshift(clone);
            for (var b = 0; b < bindTargets.length; b++) {
              var bNode = bindTargets[b];
              var fKey = bNode.getAttribute('data-hd-field') || '';
              var resolvedField = resolveDatasetFieldValue(rowObj, fKey);
              if (!resolvedField.found) continue;
              var fVal = resolvedField.value;
              var targetAttr = bNode.getAttribute('data-hd-field-attr') || '';
              var bTag = (bNode.tagName || '').toLowerCase();
              if (targetAttr && fVal !== null && fVal !== undefined) {
                bNode.setAttribute(targetAttr, String(fVal));
              } else if (bTag === 'img' && typeof fVal === 'string') {
                if (isResUri(fVal)) {
                  bNode.setAttribute('data-hd-res', fVal.trim());
                  bNode.setAttribute('src', '${TRANSPARENT_1X1_GIF_DATA_URI}');
                } else {
                  bNode.setAttribute('src', fVal);
                }
              } else if (fVal !== null && fVal !== undefined) {
                bNode.textContent = typeof fVal === 'object' ? JSON.stringify(fVal) : String(fVal);
              }
            }
            el.appendChild(clone);
            hydrateSubtree(clone);
          }
        });
      }
    }
  }

  function resolveDatasetFieldValue(rowObj, rawKey) {
    var key = String(rawKey || '').trim();
    if (!key || !rowObj || typeof rowObj !== 'object') return { found: false, value: undefined };
    if (key in rowObj) return { found: true, value: rowObj[key] };
    if (key.indexOf('.') === -1) return { found: false, value: undefined };
    var parts = key.split('.');
    var cur = rowObj;
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined || typeof cur !== 'object') {
        return { found: false, value: undefined };
      }
      var seg = parts[i];
      if (!(seg in cur)) return { found: false, value: undefined };
      cur = cur[seg];
    }
    return { found: true, value: cur };
  }

  function parseCsvRowsRuntime(csvText) {
    var text = String(csvText || '').replace(/^\\uFEFF/, '');
    if (!text.trim()) return null;
    var rows = [];
    var row = [];
    var cell = '';
    var inQuotes = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (inQuotes) {
        if (ch === '"') {
          if (text.charAt(i + 1) === '"') {
            cell += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          cell += ch;
        }
        continue;
      }
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell.trim());
        cell = '';
      } else if (ch === '\\n' || ch === '\\r') {
        if (ch === '\\r' && text.charAt(i + 1) === '\\n') i++;
        row.push(cell.trim());
        cell = '';
        if (row.some(function(c) { return c.length > 0; })) rows.push(row);
        row = [];
      } else {
        cell += ch;
      }
    }
    if (cell.length > 0 || row.length > 0) {
      row.push(cell.trim());
      if (row.some(function(c) { return c.length > 0; })) rows.push(row);
    }
    if (rows.length < 2) return null;
    var headers = rows[0].map(function(h, idx) { return h || ('col_' + (idx + 1)); });
    var out = [];
    for (var r = 1; r < rows.length; r++) {
      var vals = rows[r];
      var obj = {};
      for (var c = 0; c < headers.length; c++) {
        var rv = vals[c] !== undefined ? vals[c] : '';
        if (rv === '') obj[headers[c]] = null;
        else if (rv === 'true' || rv === 'false') obj[headers[c]] = (rv === 'true');
        else if (/^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?$/.test(rv)) obj[headers[c]] = Number(rv);
        else obj[headers[c]] = rv;
      }
      out.push(obj);
    }
    return out.length > 0 ? out : null;
  }

  function parseDatasetPayloadRuntime(txt) {
    var trimmed = String(txt || '').replace(/^\\uFEFF/, '').trim();
    if (!trimmed) return null;
    var first = trimmed.charAt(0);
    if (first === '[' || first === '{') {
      try {
        var parsed = JSON.parse(trimmed);
        if (!parsed) return null;
        if (Array.isArray(parsed)) return parsed;
        if (typeof parsed === 'object') {
          if (Array.isArray(parsed.data)) return parsed.data;
          if (Array.isArray(parsed.items)) return parsed.items;
          if (Array.isArray(parsed.rows)) return parsed.rows;
          return [parsed];
        }
        return null;
      } catch (e) {}
    }
    return parseCsvRowsRuntime(trimmed);
  }

  function hydrateStyleSheets(root) {
    var styles = (root || document).querySelectorAll ? (root || document).querySelectorAll('style') : [];
    for (var i = 0; i < styles.length; i++) {
      (function(styleEl) {
        var txt = styleEl.textContent || '';
        if (txt.indexOf('res://') === -1) return;
        var uris = txt.match(/res:\\/\\/[a-zA-Z0-9_./#-]+/g) || [];
        uris.forEach(function(u) {
          loadEntry(u).then(function(entry) {
            if (!entry || !entry.url) return;
            var cur = styleEl.textContent || '';
            if (cur.indexOf(u) !== -1) {
              styleEl.textContent = cur.split(u).join(entry.url);
            }
          });
        });
      })(styles[i]);
    }
  }

  function hydrateSubtree(root) {
    if (!root) return;
    if (root.nodeType === 1) hydrateElement(root);
    if (!root.querySelectorAll) return;
    var nodes = root.querySelectorAll('[data-hd-res],[data-hd-sprite],[data-hd-motion],[data-hd-dataset],[src^="res://"],[poster^="res://"],[style*="res://"]');
    for (var i = 0; i < nodes.length; i++) hydrateElement(nodes[i]);
    hydrateStyleSheets(root);
  }

  // 1. Intercept window.fetch for res://... (zero CSP relaxation, works under connect-src 'none')
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      var url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
      if (isResUri(url)) {
        return loadEntry(url).then(function(entry) {
          if (!entry) {
            return new Response(JSON.stringify({ error: 'Resource not found', uri: url }), {
              status: 404,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          var body = entry.bytes !== null
            ? entry.bytes
            : (entry.text !== null ? entry.text : '');
          var resp = new Response(body, {
            status: 200,
            headers: { 'Content-Type': entry.mimeType || 'application/octet-stream' }
          });
          if (/^text\\/csv/i.test(entry.mimeType || '') || /^res:\\/\\/dataset\\//i.test(url)) {
            var origJson = resp.json.bind(resp);
            var rawTxt = entry.text !== null
              ? entry.text
              : (entry.bytes ? new TextDecoder().decode(entry.bytes) : '');
            resp.json = function() {
              return origJson().catch(function(err) {
                var csvParsed = parseCsvRowsRuntime(rawTxt);
                if (csvParsed) return csvParsed;
                throw err;
              });
            };
          }
          return resp;
        });
      }
      return origFetch(input, init);
    };
  }

  // 2. Intercept new Audio('res://...') & mute media playback in flow/thumbnail/pdf profiles
  if (typeof window.HTMLMediaElement !== 'undefined' && IS_STATIC) {
    window.HTMLMediaElement.prototype.play = function() {
      try { this.muted = true; this.pause(); } catch (e) {}
      return Promise.resolve();
    };
  }
  if (typeof window.Audio === 'function') {
    var OrigAudio = window.Audio;
    var WrappedAudio = function(src) {
      if (IS_STATIC) {
        var silent = new OrigAudio();
        silent.muted = true;
        return silent;
      }
      if (isResUri(src)) {
        var aud = new OrigAudio();
        aud.setAttribute('data-hd-res', src);
        var readyP = loadEntry(src).then(function(entry) {
          if (entry && entry.url) aud.src = entry.url;
          return entry;
        });
        var origPlay = aud.play.bind(aud);
        aud.play = function() {
          return readyP.then(function(entry) {
            if (!entry || !entry.url) return;
            return origPlay();
          }).catch(function(){});
        };
        return aud;
      }
      return src !== undefined ? new OrigAudio(src) : new OrigAudio();
    };
    WrappedAudio.prototype = OrigAudio.prototype;
    window.Audio = WrappedAudio;
  }

  // 3. Observe DOM mutations & <html data-theme> polarity switches
  function startObservers() {
    hydrateSubtree(document);
    if (typeof MutationObserver === 'function' && document.documentElement) {
      var domObs = new MutationObserver(function(list) {
        for (var i = 0; i < list.length; i++) {
          var rec = list[i];
          if (rec.type === 'attributes') {
            if (rec.target === document.documentElement) {
              var dualImgs = document.querySelectorAll('img[data-hd-dark-src],img[data-hd-res]');
              for (var d = 0; d < dualImgs.length; d++) {
                var u = dualImgs[d].getAttribute('data-hd-res') || '';
                applyPolarityToImg(dualImgs[d], resolvedCache[u] || null);
              }
            } else {
              hydrateElement(rec.target);
            }
          } else if (rec.type === 'childList') {
            for (var n = 0; n < rec.addedNodes.length; n++) {
              var node = rec.addedNodes[n];
              if (node && node.nodeType === 1) {
                if ((node.tagName || '').toLowerCase() === 'style') hydrateStyleSheets(document);
                else hydrateSubtree(node);
              }
            }
          }
        }
      });
      domObs.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'poster', 'data-hd-res', 'data-hd-sprite', 'data-hd-sprite-anim', 'data-hd-motion', 'data-hd-motion-autoplay', 'data-hd-motion-loop', 'data-hd-dataset', 'style', 'data-theme', 'data-mode', 'class']
      });
    }
  }

  window.HiDesignAssets = {
    renderProfile: PROFILE,
    isStaticProfile: IS_STATIC,
    loadBlobUrl: function(uri) {
      return loadEntry(uri).then(function(e) {
        if (!e) return '';
        return isDarkDocument() && e.darkUrl ? e.darkUrl : (e.url || '');
      });
    },
    loadText: function(uri) {
      return loadEntry(uri).then(function(e) {
        if (!e) return '';
        if (e.text !== null) return e.text;
        if (e.bytes) return new TextDecoder().decode(e.bytes);
        return '';
      });
    },
    loadJson: function(uri) {
      return window.HiDesignAssets.loadText(uri).then(function(t) {
        return t ? JSON.parse(t) : null;
      });
    },
    getDataset: function(uri) {
      return window.HiDesignAssets.loadText(uri).then(function(txt) {
        return parseDatasetPayloadRuntime(txt);
      }).catch(function() { return null; });
    },
    playAudio: function(uri, opts) {
      if (IS_STATIC) return Promise.resolve();
      return loadEntry(uri).then(function(e) {
        if (!e || !e.url) return;
        var a = new Audio(e.url);
        if (opts && typeof opts.volume === 'number') a.volume = Math.max(0, Math.min(1, opts.volume));
        if (opts && opts.loop) a.loop = true;
        return a.play().catch(function(){});
      });
    },
    mountSprite: function(target, uri, animOrOpts) {
      var canvas = typeof target === 'string' ? document.querySelector(target) : target;
      if (!canvas) return function(){};
      var stopped = false;
      var rafId = 0;
      canvas.setAttribute('data-hd-res-loading', '1');
      loadEntry(uri).then(function(entry) {
        canvas.removeAttribute('data-hd-res-loading');
        if (stopped) return;
        if (!entry || !entry.url) {
          canvas.setAttribute('data-hd-res-error', '1');
          return;
        }
        canvas.removeAttribute('data-hd-res-error');
        var img = new Image();
        img.onload = function() {
          if (stopped) return;
          var meta = entry.meta || {};
          var fw = meta.frameWidth || img.naturalHeight || 32;
          var fh = meta.frameHeight || img.naturalHeight || 32;
          var cols = Math.max(1, Math.floor((img.naturalWidth || fw) / fw));
          var total = meta.frameCount || Math.max(1, cols * Math.max(1, Math.floor((img.naturalHeight || fh) / fh)));
          var fps = (typeof animOrOpts === 'object' && animOrOpts && animOrOpts.fps) || meta.fps || 10;
          var animName = typeof animOrOpts === 'string' ? animOrOpts : (animOrOpts && animOrOpts.animation) || 'idle';
          var range = (meta.animations && meta.animations[animName]) || { from: 0, to: total - 1, loop: true };
          if ((canvas.tagName || '').toLowerCase() !== 'canvas') {
            if (!canvas.hasAttribute('data-hd-runtime-tpl')) {
              canvas.setAttribute('data-hd-runtime-tpl', canvas.innerHTML);
            }
            var c = document.createElement('canvas');
            c.width = fw;
            c.height = fh;
            c.style.width = '100%';
            c.style.height = '100%';
            c.style.imageRendering = 'pixelated';
            canvas.innerHTML = '';
            canvas.appendChild(c);
            canvas = c;
          } else {
            if (!canvas.hasAttribute('width')) canvas.width = fw;
            if (!canvas.hasAttribute('height')) canvas.height = fh;
          }
          var ctx = canvas.getContext('2d');
          if (!ctx) return;
          ctx.imageSmoothingEnabled = false;
          var cur = range.from || 0;
          function drawFrame(idx) {
            var col = idx % cols;
            var row = Math.floor(idx / cols);
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, col * fw, row * fh, fw, fh, 0, 0, canvas.width, canvas.height);
          }
          drawFrame(cur);
          if (IS_STATIC || range.to <= range.from) return;
          var lastTs = 0;
          var interval = 1000 / Math.max(1, fps);
          function tick(ts) {
            if (stopped) return;
            if (!lastTs) lastTs = ts;
            if (ts - lastTs >= interval) {
              lastTs = ts;
              cur = cur + 1;
              if (cur > range.to) {
                if (range.loop === false) return;
                cur = range.from || 0;
              }
              drawFrame(cur);
            }
            rafId = requestAnimationFrame(tick);
          }
          rafId = requestAnimationFrame(tick);
        };
        img.src = entry.url;
      });
      return function() {
        stopped = true;
        if (rafId) cancelAnimationFrame(rafId);
      };
    },
    mountMotion: function(target, uri, opts) {
      var box = typeof target === 'string' ? document.querySelector(target) : target;
      if (!box) return function(){};
      var stopped = false;
      var rafId = 0;
      var customCleanup = null;
      var attrAuto = box.getAttribute ? box.getAttribute('data-hd-motion-autoplay') : null;
      var attrLoop = box.getAttribute ? box.getAttribute('data-hd-motion-loop') : null;
      var autoplay = opts && opts.autoplay !== undefined ? Boolean(opts.autoplay) : attrAuto !== 'false';
      var shouldLoop = opts && opts.loop !== undefined ? Boolean(opts.loop) : attrLoop !== 'false';
      box.setAttribute('data-hd-res-loading', '1');
      window.HiDesignAssets.loadText(uri).then(function(txt) {
        box.removeAttribute('data-hd-res-loading');
        if (stopped) return;
        var trimmed = String(txt || '').trim();
        if (!trimmed) {
          box.setAttribute('data-hd-res-error', '1');
          return;
        }
        box.removeAttribute('data-hd-res-error');
        if (!box.hasAttribute('data-hd-runtime-tpl')) {
          box.setAttribute('data-hd-runtime-tpl', box.innerHTML);
        }
        if (trimmed.charAt(0) === '{') {
          try {
            var lottie = JSON.parse(trimmed);
            var w = lottie.w || 200;
            var h = lottie.h || 200;
            var fps = lottie.fr || 30;
            var ip = lottie.ip || 0;
            var op = lottie.op || (ip + fps * 2);
            var c = document.createElement('canvas');
            c.width = w;
            c.height = h;
            c.style.width = '100%';
            c.style.height = '100%';
            box.innerHTML = '';
            box.appendChild(c);
            var ctx = c.getContext('2d');
            if (!ctx) return;
            function renderProgress(p) {
              ctx.clearRect(0, 0, w, h);
              var layers = Array.isArray(lottie.layers) ? lottie.layers : [];
              var cx = w / 2;
              var cy = h / 2;
              var baseR = Math.min(w, h) * 0.28;
              for (var i = 0; i < Math.max(1, Math.min(layers.length, 6)); i++) {
                var phase = (p + i * 0.16) % 1;
                var rad = baseR * (0.45 + 0.55 * Math.sin(phase * Math.PI));
                ctx.save();
                ctx.globalAlpha = 0.25 + 0.65 * (1 - phase * 0.5);
                ctx.strokeStyle = getComputedStyle(box).color || '#181715';
                ctx.lineWidth = Math.max(2, Math.min(w, h) * 0.025);
                ctx.beginPath();
                ctx.arc(cx, cy, Math.max(2, rad), 0, Math.PI * 2);
                ctx.stroke();
                ctx.restore();
              }
            }
            renderProgress(0.35);
            if (IS_STATIC || !autoplay) return;
            var durMs = Math.max(200, ((op - ip) / Math.max(1, fps)) * 1000);
            var t0 = 0;
            function step(ts) {
              if (stopped) return;
              if (!t0) t0 = ts;
              var elapsed = ts - t0;
              if (!shouldLoop && elapsed >= durMs) {
                renderProgress(1);
                return;
              }
              var p = (elapsed % durMs) / durMs;
              renderProgress(p);
              rafId = requestAnimationFrame(step);
            }
            rafId = requestAnimationFrame(step);
            return;
          } catch (e) {}
        }
        if (trimmed.charAt(0) === '<') {
          try {
            box.innerHTML = trimmed;
            if (!IS_STATIC && autoplay) {
              var scripts = box.querySelectorAll('script');
              for (var s = 0; s < scripts.length; s++) {
                var code = scripts[s].textContent || '';
                if (code.trim()) {
                  try {
                    (new Function('container', 'return (function(){\\n' + code + '\\n})();'))(box);
                  } catch (se) {}
                }
              }
            }
            return;
          } catch (e) {}
        }
        try {
          var cJs = (box.tagName || '').toLowerCase() === 'canvas' ? box : document.createElement('canvas');
          if (cJs !== box) {
            cJs.width = 640;
            cJs.height = 360;
            cJs.style.width = '100%';
            cJs.style.height = '100%';
            box.innerHTML = '';
            box.appendChild(cJs);
          } else {
            if (!cJs.hasAttribute('width')) cJs.width = 640;
            if (!cJs.hasAttribute('height')) cJs.height = 360;
          }
          var ctxJs = cJs.getContext('2d');
          var mountOpts = { autoplay: autoplay && !IS_STATIC, loop: shouldLoop, isStatic: IS_STATIC };
          var runnableJs = trimmed.replace(/^\s*export\s+default\s+/, 'return ');
          var ret = (new Function(
            'canvas',
            'ctx',
            'container',
            'options',
            'return (function(){\\n' + runnableJs + '\\n})();'
          ))(cJs, ctxJs, box, mountOpts);
          if (typeof ret === 'function') {
            if (ret.length >= 1) {
              var innerRet = ret(cJs, ctxJs, box, mountOpts);
              if (typeof innerRet === 'function') customCleanup = innerRet;
            } else {
              customCleanup = ret;
            }
          }
        } catch (e) {}
      });
      return function() {
        stopped = true;
        if (rafId) cancelAnimationFrame(rafId);
        if (typeof customCleanup === 'function') {
          try { customCleanup(); } catch (e) {}
        }
      };
    },
    hydrateDom: hydrateSubtree
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObservers, { once: true });
  } else {
    startObservers();
  }
})();`;
}
