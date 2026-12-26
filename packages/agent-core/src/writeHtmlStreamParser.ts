import { normalizeScreenFilePath } from '@hidesign/shared';

export interface WriteHtmlStreamSnapshot {
  filePath: string;
  html: string;
  htmlComplete: boolean;
}

export interface WriteHtmlStreamExtractor {
  push: (jsonDelta: string) => WriteHtmlStreamSnapshot;
  getSnapshot: () => WriteHtmlStreamSnapshot;
}

/**
 * Decodes a JSON string literal's interior (starting right after its opening `"`) incrementally.
 * Holds back any trailing incomplete escape sequence (`\`, `\u12`, or lone high surrogate `\uD83D`
 * awaiting `\uDC..`) so arbitrarily chunked 1-byte token deltas never emit broken characters.
 */
function decodePartialJsonStringValue(
  buf: string,
  startIdx: number
): { value: string; closed: boolean; endIdx: number } {
  let out = '';
  let i = startIdx;
  const n = buf.length;

  while (i < n) {
    const ch = buf[i];
    if (ch === '"') {
      return { value: out, closed: true, endIdx: i + 1 };
    }
    if (ch !== '\\') {
      // Fast scan until next quote or backslash
      let nextSpecial = i + 1;
      while (nextSpecial < n && buf[nextSpecial] !== '"' && buf[nextSpecial] !== '\\') {
        nextSpecial += 1;
      }
      out += buf.slice(i, nextSpecial);
      i = nextSpecial;
      continue;
    }

    // Backslash escape: hold if incomplete at tail
    if (i + 1 >= n) {
      break;
    }
    const esc = buf[i + 1];
    switch (esc) {
      case '"':
      case '\\':
      case '/':
        out += esc;
        i += 2;
        break;
      case 'n':
        out += '\n';
        i += 2;
        break;
      case 'r':
        out += '\r';
        i += 2;
        break;
      case 't':
        out += '\t';
        i += 2;
        break;
      case 'b':
        out += '\b';
        i += 2;
        break;
      case 'f':
        out += '\f';
        i += 2;
        break;
      case 'u': {
        if (i + 6 > n) {
          // Incomplete \uXXXX at end of current buffer
          return { value: out, closed: false, endIdx: n };
        }
        const hex = buf.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += esc;
          i += 2;
          break;
        }
        const code = parseInt(hex, 16);
        // Handle UTF-16 high surrogate paired with trailing \uDCxx
        if (code >= 0xd800 && code <= 0xdbff) {
          if (i + 12 > n) {
            if (i + 6 >= n || (buf[i + 6] === '\\' && (i + 7 >= n || buf[i + 7] === 'u'))) {
              return { value: out, closed: false, endIdx: n };
            }
          } else if (buf[i + 6] === '\\' && buf[i + 7] === 'u') {
            const lowHex = buf.slice(i + 8, i + 12);
            if (/^[0-9a-fA-F]{4}$/.test(lowHex)) {
              const low = parseInt(lowHex, 16);
              if (low >= 0xdc00 && low <= 0xdfff) {
                out += String.fromCharCode(code, low);
                i += 12;
                break;
              }
            }
          }
        }
        out += String.fromCharCode(code);
        i += 6;
        break;
      }
      default:
        out += esc;
        i += 2;
        break;
    }
  }

  return { value: out, closed: false, endIdx: i };
}

/**
 * Finds the start index (right after opening `"`) of a top-level JSON string property `targetKey`
 * inside a partial JSON object buffer, regardless of property order or nested objects/arrays.
 */
function findTopLevelJsonStringPropertyValueStart(buf: string, targetKey: string): number {
  let i = 0;
  const n = buf.length;
  let depth = 0;
  let expectingKey = false;

  while (i < n) {
    const ch = buf[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      if (depth === 1) expectingKey = true;
      i += 1;
      continue;
    }
    if (ch === '}') {
      depth = Math.max(0, depth - 1);
      expectingKey = false;
      i += 1;
      continue;
    }
    if (ch === '[') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (ch === ',' && depth === 1) {
      expectingKey = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      const parsedKeyOrVal = decodePartialJsonStringValue(buf, i + 1);
      if (!parsedKeyOrVal.closed) {
        return -1;
      }
      if (depth === 1 && expectingKey) {
        const keyName = parsedKeyOrVal.value;
        let k = parsedKeyOrVal.endIdx;
        while (k < n && (buf[k] === ' ' || buf[k] === '\t' || buf[k] === '\n' || buf[k] === '\r')) {
          k += 1;
        }
        if (k >= n || buf[k] !== ':') {
          return -1;
        }
        k += 1;
        while (k < n && (buf[k] === ' ' || buf[k] === '\t' || buf[k] === '\n' || buf[k] === '\r')) {
          k += 1;
        }
        expectingKey = false;
        if (keyName === targetKey) {
          if (k < n && buf[k] === '"') {
            return k + 1;
          }
          return -1;
        }
        i = k;
        continue;
      }
      i = parsedKeyOrVal.endIdx;
      continue;
    }
    if (depth === 1 && expectingKey) {
      expectingKey = false;
    }
    i += 1;
  }

  return -1;
}

/**
 * Incremental parser for streaming `write_html` tool call JSON arguments
 * (supports both cloud AI SDK `tool-call-delta` and local CLI `input_json_delta` in any key order).
 */
export function createWriteHtmlStreamExtractor(
  defaultFilePath = 'index.html'
): WriteHtmlStreamExtractor {
  const fallbackFp = normalizeScreenFilePath(defaultFilePath) || 'index.html';
  let rawJson = '';
  let resolvedFilePath = fallbackFp;
  let filePathLocked = false;
  let htmlValueStartIdx = -1;
  let latestHtml = '';
  let htmlComplete = false;

  const updateSnapshot = (): WriteHtmlStreamSnapshot => {
    if (!filePathLocked) {
      const fpStart = findTopLevelJsonStringPropertyValueStart(rawJson, 'filePath');
      if (fpStart >= 0) {
        const fpDecoded = decodePartialJsonStringValue(rawJson, fpStart);
        if (fpDecoded.value.trim()) {
          const norm = normalizeScreenFilePath(fpDecoded.value.trim());
          if (norm) resolvedFilePath = norm;
        }
        if (fpDecoded.closed) {
          filePathLocked = true;
        }
      }
    }

    if (htmlValueStartIdx < 0) {
      htmlValueStartIdx = findTopLevelJsonStringPropertyValueStart(rawJson, 'html');
    }

    if (htmlValueStartIdx >= 0 && !htmlComplete) {
      const decoded = decodePartialJsonStringValue(rawJson, htmlValueStartIdx);
      latestHtml = decoded.value;
      htmlComplete = decoded.closed;
    }

    return {
      filePath: resolvedFilePath,
      html: latestHtml,
      htmlComplete,
    };
  };

  return {
    push(jsonDelta: string): WriteHtmlStreamSnapshot {
      if (jsonDelta) {
        rawJson += jsonDelta;
      }
      return updateSnapshot();
    },
    getSnapshot(): WriteHtmlStreamSnapshot {
      return {
        filePath: resolvedFilePath,
        html: latestHtml,
        htmlComplete,
      };
    },
  };
}

export interface ThrottledWriteHtmlPreviewOptions {
  toolCallId: string;
  defaultFilePath?: string;
  minFirstFrameChars?: number;
  minGrowthChars?: number;
  minIntervalMs?: number;
  now?: () => number;
  onEmit: (frame: {
    toolCallId: string;
    filePath: string;
    html: string;
    done?: boolean;
  }) => void;
}

/**
 * Wraps `createWriteHtmlStreamExtractor` with low-overhead frame pacing (~110ms / >=200 chars growth)
 * so SSE clients receive smooth progressive DOM/CSS updates starting within 2–3s without flooding.
 */
export function createThrottledWriteHtmlPreviewController(
  options: ThrottledWriteHtmlPreviewOptions
): {
  pushDelta: (jsonDelta: string) => void;
  finish: () => void;
} {
  const extractor = createWriteHtmlStreamExtractor(options.defaultFilePath || 'index.html');
  const minFirstChars = options.minFirstFrameChars ?? 160;
  const minGrowthChars = options.minGrowthChars ?? 220;
  const minIntervalMs = options.minIntervalMs ?? 110;
  const readNow = options.now ?? (() => Date.now());

  let lastEmittedLen = 0;
  let lastEmittedAt = 0;
  let emittedAny = false;
  let finished = false;

  const hasRenderableMarkup = (html: string): boolean =>
    html.length >= minFirstChars && /<(?:html|head|style|body|header|main|div|section|nav)\b/i.test(html);

  return {
    pushDelta(jsonDelta: string) {
      if (finished || !jsonDelta) return;
      const snap = extractor.push(jsonDelta);
      if (!snap.html) return;

      const now = readNow();
      if (!emittedAny) {
        if (!hasRenderableMarkup(snap.html) && !snap.htmlComplete) return;
        emittedAny = true;
        lastEmittedLen = snap.html.length;
        lastEmittedAt = now;
        options.onEmit({
          toolCallId: options.toolCallId,
          filePath: snap.filePath,
          html: snap.html,
          ...(snap.htmlComplete ? { done: true } : {}),
        });
        if (snap.htmlComplete) finished = true;
        return;
      }

      if (snap.htmlComplete) {
        finished = true;
        if (snap.html.length !== lastEmittedLen) {
          lastEmittedLen = snap.html.length;
          lastEmittedAt = now;
          options.onEmit({
            toolCallId: options.toolCallId,
            filePath: snap.filePath,
            html: snap.html,
            done: true,
          });
        }
        return;
      }

      const growth = snap.html.length - lastEmittedLen;
      if (growth >= minGrowthChars && now - lastEmittedAt >= minIntervalMs) {
        lastEmittedLen = snap.html.length;
        lastEmittedAt = now;
        options.onEmit({
          toolCallId: options.toolCallId,
          filePath: snap.filePath,
          html: snap.html,
        });
      }
    },
    finish() {
      if (finished) return;
      finished = true;
      const snap = extractor.getSnapshot();
      if (emittedAny && snap.html && snap.html.length > lastEmittedLen) {
        options.onEmit({
          toolCallId: options.toolCallId,
          filePath: snap.filePath,
          html: snap.html,
          done: true,
        });
      }
    },
  };
}
