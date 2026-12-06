import crypto from 'node:crypto';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap per frame/message
// Server-side per-socket backpressure thresholds:
// - Drop ephemeral frames (e.g. cursor moves) once socket write buffer exceeds 64 KiB
// - Terminate stalled/zombie consumers if write buffer exceeds 8 MiB to protect server heap
export const WS_DROPPABLE_BACKPRESSURE_BYTES = 64 * 1024;
export const WS_MAX_BACKPRESSURE_BYTES = 8 * 1024 * 1024;

export function computeWebSocketAcceptKey(clientKey) {
  return crypto
    .createHash('sha1')
    .update(String(clientKey || '').trim() + WS_MAGIC_GUID)
    .digest('base64');
}

/**
 * Encodes a single unmasked server->client RFC 6455 WebSocket frame into a single
 * contiguous Buffer allocation (no intermediate Buffer.from/Buffer.concat copies).
 * @param {number} opcode 0x1=text, 0x2=binary, 0x8=close, 0x9=ping, 0xA=pong
 * @param {Buffer|string} payload
 */
export function encodeWebSocketFrame(opcode, payload = Buffer.alloc(0)) {
  const isBuf = Buffer.isBuffer(payload);
  const strPayload = isBuf ? '' : String(payload);
  const len = isBuf ? payload.length : Buffer.byteLength(strPayload, 'utf8');
  const headerLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const frame = Buffer.allocUnsafe(headerLen + len);

  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = len;
  } else if (len < 65536) {
    frame[1] = 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }

  if (len > 0) {
    if (isBuf) {
      payload.copy(frame, headerLen);
    } else {
      frame.write(strPayload, headerLen, len, 'utf8');
    }
  }
  return frame;
}

export function encodeTextFrame(text) {
  return encodeWebSocketFrame(0x1, typeof text === 'string' ? text : String(text));
}

export function encodePongFrame(payload = Buffer.alloc(0)) {
  return encodeWebSocketFrame(0x0a, payload);
}

export function encodePingFrame(payload = Buffer.alloc(0)) {
  return encodeWebSocketFrame(0x09, payload);
}

function truncateUtf8Bytes(str, maxBytes) {
  const input = String(str || '');
  if (!input || maxBytes <= 0) return Buffer.alloc(0);
  const full = Buffer.from(input, 'utf8');
  if (full.length <= maxBytes) return full;
  // Walk Unicode code points so we never split a multi-byte UTF-8 sequence or surrogate pair
  const chunks = [];
  let used = 0;
  for (const ch of input) {
    const b = Buffer.from(ch, 'utf8');
    if (used + b.length > maxBytes) break;
    chunks.push(b);
    used += b.length;
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
}

export function encodeCloseFrame(code = 1000, reason = '') {
  // RFC 6455 §5.5: control frame payload MUST be <= 125 bytes (2-byte status code + <= 123 UTF-8 bytes reason)
  const reasonBuf = reason ? truncateUtf8Bytes(reason, 123) : Buffer.alloc(0);
  const body = Buffer.alloc(2 + reasonBuf.length);
  body.writeUInt16BE(code, 0);
  if (reasonBuf.length > 0) {
    reasonBuf.copy(body, 2);
  }
  return encodeWebSocketFrame(0x08, body);
}

/**
 * Stateful streaming RFC 6455 WebSocket frame parser supporting fragmented messages,
 * client-to-server masking, control frames interleaved mid-fragment, and payload size guards.
 */
export class WebSocketFrameDecoder {
  constructor(opts = {}) {
    this.maxPayloadBytes = opts.maxPayloadBytes || MAX_WS_PAYLOAD_BYTES;
    /** @type {Buffer[]} */
    this.chunks = [];
    this.headOffset = 0;
    this.bufferedBytes = 0;
    this.fragmentOpcode = null;
    this.fragmentChunks = [];
    this.fragmentTotalBytes = 0;
  }

  /**
   * Peeks the byte at `relOffset` from the current read cursor without allocating or concatenating.
   * @param {number} relOffset
   */
  _peekByte(relOffset) {
    let remaining = relOffset;
    for (let i = 0; i < this.chunks.length; i += 1) {
      const chunk = this.chunks[i];
      const start = i === 0 ? this.headOffset : 0;
      const avail = chunk.length - start;
      if (remaining < avail) {
        return chunk[start + remaining];
      }
      remaining -= avail;
    }
    return 0;
  }

  /**
   * Peeks an unsigned 16-bit big-endian integer at `relOffset`.
   * @param {number} relOffset
   */
  _peekUInt16BE(relOffset) {
    return (this._peekByte(relOffset) << 8) | this._peekByte(relOffset + 1);
  }

  /**
   * Peeks an unsigned 64-bit big-endian integer at `relOffset` as a BigInt.
   * @param {number} relOffset
   */
  _peekBigUInt64BE(relOffset) {
    let val = 0n;
    for (let i = 0; i < 8; i += 1) {
      val = (val << 8n) | BigInt(this._peekByte(relOffset + i));
    }
    return val;
  }

  /**
   * Consumes and discards `byteCount` bytes from the front of the chunk queue.
   * @param {number} byteCount
   */
  _skip(byteCount) {
    let remaining = byteCount;
    this.bufferedBytes -= byteCount;
    while (remaining > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      const avail = head.length - this.headOffset;
      if (remaining < avail) {
        this.headOffset += remaining;
        return;
      }
      remaining -= avail;
      this.chunks.shift();
      this.headOffset = 0;
    }
  }

  /**
   * Consumes `byteCount` bytes from the front of the chunk queue into a fresh Buffer.
   * @param {number} byteCount
   */
  _readBytes(byteCount) {
    if (byteCount === 0) return Buffer.alloc(0);
    const out = Buffer.allocUnsafe(byteCount);
    let written = 0;
    let remaining = byteCount;
    this.bufferedBytes -= byteCount;
    while (remaining > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      const avail = head.length - this.headOffset;
      const toCopy = remaining < avail ? remaining : avail;
      head.copy(out, written, this.headOffset, this.headOffset + toCopy);
      written += toCopy;
      remaining -= toCopy;
      if (toCopy < avail) {
        this.headOffset += toCopy;
      } else {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return out;
  }

  /**
   * Feeds a raw TCP chunk and returns parsed frames:
   *   `Array<{ opcode: number, payload: Buffer }>`
   * Throws an Error with `.closeCode` if protocol violation or size overflow occurs.
   */
  push(chunk) {
    if (!chunk || chunk.length === 0) return [];
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.chunks.push(buf);
    this.bufferedBytes += buf.length;
    const frames = [];

    while (this.bufferedBytes >= 2) {
      const byte0 = this._peekByte(0);
      const byte1 = this._peekByte(1);
      const fin = (byte0 & 0x80) !== 0;
      const rsv = byte0 & 0x70;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        const err = new Error('Unsupported WebSocket RSV bits');
        err.closeCode = 1002;
        throw err;
      }

      if (payloadLen === 126) {
        if (this.bufferedBytes < offset + 2) break;
        payloadLen = this._peekUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.bufferedBytes < offset + 8) break;
        const bigLen = this._peekBigUInt64BE(offset);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          const err = new Error('WebSocket frame exceeds max payload size');
          err.closeCode = 1009;
          throw err;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > this.maxPayloadBytes) {
        const err = new Error('WebSocket frame exceeds max payload size');
        err.closeCode = 1009;
        throw err;
      }

      const maskBytes = masked ? 4 : 0;
      if (this.bufferedBytes < offset + maskBytes + payloadLen) {
        break;
      }

      let m0 = 0;
      let m1 = 0;
      let m2 = 0;
      let m3 = 0;
      if (masked) {
        m0 = this._peekByte(offset);
        m1 = this._peekByte(offset + 1);
        m2 = this._peekByte(offset + 2);
        m3 = this._peekByte(offset + 3);
        offset += 4;
      }

      this._skip(offset);
      const payload = this._readBytes(payloadLen);

      if (masked && payloadLen > 0) {
        let i = 0;
        const limit = payloadLen & ~3;
        for (; i < limit; i += 4) {
          payload[i] ^= m0;
          payload[i + 1] ^= m1;
          payload[i + 2] ^= m2;
          payload[i + 3] ^= m3;
        }
        if (i < payloadLen) payload[i++] ^= m0;
        if (i < payloadLen) payload[i++] ^= m1;
        if (i < payloadLen) payload[i++] ^= m2;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl) {
        if (opcode !== 0x8 && opcode !== 0x9 && opcode !== 0x0a) {
          const err = new Error(`Unsupported WebSocket control opcode ${opcode}`);
          err.closeCode = 1002;
          throw err;
        }
        if (!fin || payloadLen > 125) {
          const err = new Error('Invalid WebSocket control frame');
          err.closeCode = 1002;
          throw err;
        }
        frames.push({ opcode, payload });
        continue;
      }

      if (opcode === 0x0) {
        // Continuation frame
        if (this.fragmentOpcode === null) {
          const err = new Error('Unexpected WebSocket continuation frame');
          err.closeCode = 1002;
          throw err;
        }
        this.fragmentTotalBytes += payload.length;
        if (this.fragmentTotalBytes > this.maxPayloadBytes) {
          const err = new Error('Fragmented WebSocket message exceeds max size');
          err.closeCode = 1009;
          throw err;
        }
        this.fragmentChunks.push(payload);
        if (fin) {
          frames.push({
            opcode: this.fragmentOpcode,
            payload: Buffer.concat(this.fragmentChunks),
          });
          this.fragmentOpcode = null;
          this.fragmentChunks = [];
          this.fragmentTotalBytes = 0;
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragmentOpcode !== null) {
          const err = new Error('Interleaved non-control WebSocket frame');
          err.closeCode = 1002;
          throw err;
        }
        if (fin) {
          frames.push({ opcode, payload });
        } else {
          this.fragmentOpcode = opcode;
          this.fragmentChunks = [payload];
          this.fragmentTotalBytes = payload.length;
        }
      } else {
        const err = new Error(`Unsupported WebSocket opcode ${opcode}`);
        err.closeCode = 1002;
        throw err;
      }
    }

    return frames;
  }
}

/**
 * Completes an RFC 6455 HTTP -> WebSocket upgrade on a raw Node TCP socket
 * and returns a clean ergonomic socket wrapper (`sendJson`, `close`, `onMessage`, `onClose`).
 */
export function upgradeHttpToWebSocket(req, socket, head) {
  const wsKey = req.headers['sec-websocket-key'];
  const upgradeHdr = String(req.headers['upgrade'] || '').toLowerCase();
  if (!wsKey || upgradeHdr !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const acceptKey = computeWebSocketAcceptKey(wsKey);
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '\r\n',
    ].join('\r\n')
  );
  if (typeof socket.setNoDelay === 'function') {
    socket.setNoDelay(true);
  }

  const decoder = new WebSocketFrameDecoder();
  let closed = false;
  let messageHandler = null;
  let closeHandler = null;
  let pongHandler = null;

  const finishClose = () => {
    if (closed) return;
    closed = true;
    try {
      closeHandler?.();
    } catch {
      // ignore close listener errors
    }
  };

  const handleChunk = (chunk) => {
    if (closed || !chunk || chunk.length === 0) return;
    let frames;
    try {
      frames = decoder.push(chunk);
    } catch (err) {
      if (!socket.destroyed) {
        socket.write(encodeCloseFrame(err.closeCode || 1002, err.message || 'Protocol error'));
        socket.end();
      }
      finishClose();
      return;
    }
    for (const frame of frames) {
      if (frame.opcode === 0x8) {
        if (!socket.destroyed) {
          socket.write(encodeCloseFrame(1000));
          socket.end();
        }
        finishClose();
        return;
      }
      if (frame.opcode === 0x9) {
        if (!socket.destroyed) {
          socket.write(encodePongFrame(frame.payload));
        }
        continue;
      }
      if (frame.opcode === 0x0a) {
        // Pong received — notify runtime so idle connections stay alive past the stale reaper window
        try {
          pongHandler?.(frame.payload);
        } catch {
          // ignore pong listener errors
        }
        continue;
      }
      if (frame.opcode === 0x1) {
        try {
          messageHandler?.(frame.payload.toString('utf8'));
        } catch {
          // isolate handler errors per frame
        }
      }
    }
  };

  socket.on('data', handleChunk);
  socket.on('close', finishClose);
  socket.on('end', finishClose);
  socket.on('error', () => {
    finishClose();
  });

  const conn = {
    get isOpen() {
      return !closed && !socket.destroyed && socket.writable;
    },
    get writableLength() {
      return typeof socket.writableLength === 'number' ? socket.writableLength : 0;
    },
    /**
     * Writes an already-encoded RFC 6455 frame Buffer directly to the socket with
     * server-side backpressure protection:
     * - Drops ephemeral frames (`opts.droppable === true`) when buffered bytes exceed 64 KiB
     * - Terminates stalled/zombie connections when buffered bytes exceed 8 MiB
     */
    sendRawFrame(frameBuf, opts = {}) {
      if (!conn.isOpen) return false;
      const queued = typeof socket.writableLength === 'number' ? socket.writableLength : 0;
      if (queued > WS_MAX_BACKPRESSURE_BYTES) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        finishClose();
        return false;
      }
      if (opts && opts.droppable && queued > WS_DROPPABLE_BACKPRESSURE_BYTES) {
        return true;
      }
      try {
        socket.write(frameBuf);
        return true;
      } catch {
        finishClose();
        return false;
      }
    },
    sendText(text, opts) {
      if (!conn.isOpen) return false;
      return conn.sendRawFrame(encodeTextFrame(text), opts);
    },
    sendJson(obj, opts) {
      if (!conn.isOpen) return false;
      return conn.sendRawFrame(encodeTextFrame(JSON.stringify(obj)), opts);
    },
    ping() {
      if (!conn.isOpen) return false;
      try {
        socket.write(encodePingFrame());
        return true;
      } catch {
        finishClose();
        return false;
      }
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      if (!socket.destroyed && socket.writable) {
        try {
          socket.write(encodeCloseFrame(code, reason));
          socket.end();
        } catch {
          socket.destroy();
        }
      }
      finishClose();
    },
    onMessage(fn) {
      messageHandler = fn;
    },
    onClose(fn) {
      closeHandler = fn;
    },
    onPong(fn) {
      pongHandler = fn;
    },
  };

  if (head && head.length > 0) {
    queueMicrotask(() => handleChunk(head));
  }

  return conn;
}
