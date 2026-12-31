import crypto from 'node:crypto';
import { encodeTextFrame } from './wsCodec.mjs';

const GLOBAL_HUB_KEY = '__hidesignCollabRuntime_v1';
const TICKET_TTL_MS = 1000 * 60 * 5; // 5 minutes (re-minted cleanly on reconnect)
const PEER_STALE_MS = 1000 * 60; // 60 seconds silence reaper
const MAX_SELECTED_ELEMENT_IDS = 500;

function sanitizeSelectedElementIds(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let count = 0;
  for (const key of Object.keys(raw)) {
    if (!raw[key]) continue;
    if (key.length > 128) continue;
    out[key] = true;
    count += 1;
    if (count >= MAX_SELECTED_ELEMENT_IDS) break;
  }
  return { map: out, count };
}

function toPublicPeer(peer) {
  return {
    clientId: peer.clientId,
    userId: peer.userId,
    userName: peer.userName,
    ...(peer.avatarUrl ? { avatarUrl: peer.avatarUrl } : {}),
    role: peer.role,
    ...(peer.isWorkspaceOwner ? { isWorkspaceOwner: true } : {}),
    color: peer.color,
    stage: peer.stage || 'idea',
    ...(peer.screenFilePath ? { screenFilePath: peer.screenFilePath } : {}),
    ...(peer.cursor !== undefined ? { cursor: peer.cursor } : {}),
    ...(peer.selectedElementIds ? { selectedElementIds: peer.selectedElementIds } : {}),
    updatedAt: peer.updatedAt,
  };
}

function createRuntime() {
  const signingSecret = crypto.randomBytes(32);
  /** @type {Map<string, Map<string, any>>} */
  const rooms = new Map();
  /** Secondary index: userId -> Set<peerRecord> for O(1) user notifications, profile updates & revocations */
  /** @type {Map<string, Set<any>>} */
  const userPeers = new Map();
  /** @type {Map<string, Set<any>>} */
  const userStreams = new Map();
  /** Secondary index: workspaceId -> Set<any> for O(1) workspace-wide resource/kit broadcasts */
  /** @type {Map<string, Set<any>>} */
  const workspaceStreams = new Map();
  /** Bounded roomKey -> latest committed project updatedAt ISO timestamp (closes reload vs keepalive PUT window) */
  /** @type {Map<string, string>} */
  const latestProjectUpdatedAtByRoom = new Map();
  const recordRoomUpdatedAt = (roomKey, updatedAt) => {
    if (!roomKey || typeof updatedAt !== 'string' || !updatedAt) return;
    const prev = latestProjectUpdatedAtByRoom.get(roomKey);
    if (prev && Date.parse(prev) >= Date.parse(updatedAt)) return;
    if (!latestProjectUpdatedAtByRoom.has(roomKey) && latestProjectUpdatedAtByRoom.size >= 2048) {
      const oldestKey = latestProjectUpdatedAtByRoom.keys().next().value;
      if (oldestKey !== undefined) latestProjectUpdatedAtByRoom.delete(oldestKey);
    }
    latestProjectUpdatedAtByRoom.set(roomKey, updatedAt);
  };
  /** Monotonic sequence counter for sub-millisecond-safe ticket revocation */
  let seqClock = 0;
  /** @type {Map<string, { seq: number; at: number }>} */
  const userRevokedSeq = new Map();
  /** @type {Map<string, { seq: number; at: number }>} */
  const workspaceUserRevokedSeq = new Map();
  /** @type {Map<string, { seq: number; at: number }>} */
  const workspaceRevokedSeq = new Map();

  const indexPeer = (peer) => {
    const uid = String(peer.userId || '').trim();
    if (!uid) return;
    let set = userPeers.get(uid);
    if (!set) {
      set = new Set();
      userPeers.set(uid, set);
    }
    set.add(peer);
  };

  const unindexPeer = (peer) => {
    const uid = String(peer?.userId || '').trim();
    if (!uid) return;
    const set = userPeers.get(uid);
    if (!set) return;
    set.delete(peer);
    if (set.size === 0) {
      userPeers.delete(uid);
    }
  };

  const runtime = {
    wsServerEnabled: false,
    rooms,
    userStreams,
    workspaceStreams,

    makeRoomKey(workspaceId, projectId) {
      return `${String(workspaceId || 'ws-demo')}::${String(projectId || '')}`;
    },

    signTicket(payload) {
      const now = Date.now();
      const maxExp = now + TICKET_TTL_MS;
      const exp =
        typeof payload?.exp === 'number' && Number.isFinite(payload.exp) && payload.exp <= maxExp
          ? payload.exp
          : maxExp;
      const body = { ...payload, iat: now, seq: ++seqClock, exp };
      const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
      const sig = crypto
        .createHmac('sha256', signingSecret)
        .update(encoded)
        .digest('base64url');
      return `${encoded}.${sig}`;
    },

    verifyTicket(token) {
      if (typeof token !== 'string' || !token.includes('.')) return null;
      const dotIdx = token.lastIndexOf('.');
      if (dotIdx <= 0) return null;
      const encoded = token.slice(0, dotIdx);
      const sig = token.slice(dotIdx + 1);
      const expected = crypto
        .createHmac('sha256', signingSecret)
        .update(encoded)
        .digest('base64url');
      const a = Buffer.from(sig);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
      try {
        const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        if (!parsed || typeof parsed !== 'object') return null;
        if (typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) return null;
        if (!parsed.workspaceId || !parsed.projectId || !parsed.userId) return null;
        const ticketSeq = typeof parsed.seq === 'number' ? parsed.seq : 0;
        const wsId = String(parsed.workspaceId);
        const uid = String(parsed.userId);
        const uRev = userRevokedSeq.get(uid);
        if (uRev && ticketSeq <= uRev.seq) return null;
        const wsRev = workspaceRevokedSeq.get(wsId);
        if (wsRev && ticketSeq <= wsRev.seq) return null;
        const wuRev = workspaceUserRevokedSeq.get(`${wsId}::${uid}`);
        if (wuRev && ticketSeq <= wuRev.seq) return null;
        return parsed;
      } catch {
        return null;
      }
    },

    getPublicPeers(roomKey, excludeClientId) {
      const room = rooms.get(roomKey);
      if (!room) return [];
      const out = [];
      for (const peer of room.values()) {
        if (excludeClientId && peer.clientId === excludeClientId) continue;
        out.push(toPublicPeer(peer));
      }
      return out;
    },

    broadcastToRoom(roomKey, message, excludeClientId, opts = {}) {
      const room = rooms.get(roomKey);
      if (!room || room.size === 0) return 0;
      if (excludeClientId && room.size === 1 && room.has(excludeClientId)) return 0;
      const filter = typeof opts?.filter === 'function' ? opts.filter : null;
      const sendOpts = opts?.droppable ? { droppable: true } : undefined;
      let delivered = 0;
      let jsonStr = null;
      let wsFrameBuf = null;
      let sseChunkBuf = null;
      const deadEntries = [];
      for (const [cid, peer] of room.entries()) {
        if (excludeClientId && cid === excludeClientId) continue;
        if (filter && !filter(peer)) continue;
        try {
          let ok;
          if (typeof peer.sendWsFrame === 'function') {
            if (wsFrameBuf === null) {
              if (jsonStr === null) jsonStr = JSON.stringify(message);
              wsFrameBuf = encodeTextFrame(jsonStr);
            }
            ok = peer.sendWsFrame(wsFrameBuf, sendOpts);
          } else if (typeof peer.sendSseChunk === 'function') {
            if (sseChunkBuf === null) {
              if (jsonStr === null) jsonStr = JSON.stringify(message);
              sseChunkBuf = Buffer.from(`data: ${jsonStr}\n\n`, 'utf8');
            }
            ok = peer.sendSseChunk(sseChunkBuf, sendOpts);
          } else {
            ok = peer.send(message);
          }
          if (ok === false) {
            deadEntries.push([cid, peer]);
          } else {
            delivered += 1;
          }
        } catch {
          deadEntries.push([cid, peer]);
        }
      }
      if (deadEntries.length > 0) {
        let removedAny = false;
        for (const [cid, peer] of deadEntries) {
          if (room.get(cid) === peer) {
            room.delete(cid);
            unindexPeer(peer);
            removedAny = true;
          }
        }
        if (room.size === 0) {
          rooms.delete(roomKey);
        } else if (removedAny) {
          runtime.broadcastPresence(roomKey);
        }
      }
      return delivered;
    },

    broadcastPresence(roomKey, excludeClientId) {
      const room = rooms.get(roomKey);
      if (!room || room.size === 0) return;
      const allPublic = [];
      for (const peer of room.values()) {
        allPublic.push(toPublicPeer(peer));
      }
      for (const [cid, peer] of room.entries()) {
        if (excludeClientId && cid === excludeClientId) continue;
        const peers = [];
        for (let i = 0; i < allPublic.length; i += 1) {
          if (allPublic[i].clientId !== cid) peers.push(allPublic[i]);
        }
        try {
          peer.send({ type: 'presence_state', peers });
        } catch {
          // pruned on next send or close
        }
      }
    },

    isPeerJoined(workspaceId, projectId, clientId, expectedUserId) {
      const roomKey = runtime.makeRoomKey(workspaceId, projectId);
      const peer = rooms.get(roomKey)?.get(clientId);
      if (!peer) return false;
      if (expectedUserId && String(peer.userId) !== String(expectedUserId)) return false;
      return true;
    },

    joinRoom(entry) {
      const roomKey = runtime.makeRoomKey(entry.workspaceId, entry.projectId);
      let room = rooms.get(roomKey);
      if (!room) {
        room = new Map();
        rooms.set(roomKey, room);
      }

      const prev = room.get(entry.clientId);
      if (prev && prev !== entry) {
        // Security guard: NEVER allow a different user to hijack or disconnect another user's clientId!
        if (String(prev.userId) !== String(entry.userId)) {
          try {
            entry.send?.({
              type: 'error',
              code: 'CLIENT_ID_CONFLICT',
              message: '客户端标识冲突，请刷新后重试',
            });
            entry.close?.(4008, 'Client ID conflict');
          } catch {
            // ignore
          }
          return () => {};
        }
        unindexPeer(prev);
        if (prev.close) {
          try {
            prev.close(4000, 'Replaced by newer connection');
          } catch {
            // ignore
          }
        }
      }

      const peerRecord = {
        ...entry,
        roomKey,
        stage: entry.stage || 'idea',
        cursor: null,
        selectedElementIds: undefined,
        lastCursorStage: undefined,
        lastCursorScreen: undefined,
        updatedAt: Date.now(),
      };
      room.set(entry.clientId, peerRecord);
      indexPeer(peerRecord);

      // Send hello snapshot directly to the joining client
      const latestProjectUpdatedAt = latestProjectUpdatedAtByRoom.get(roomKey);
      try {
        peerRecord.send({
          type: 'hello',
          clientId: peerRecord.clientId,
          roomKey,
          transport: peerRecord.transport || 'ws',
          peers: runtime.getPublicPeers(roomKey, peerRecord.clientId),
          serverTime: Date.now(),
          ...(latestProjectUpdatedAt ? { latestProjectUpdatedAt } : {}),
        });
      } catch {
        room.delete(entry.clientId);
        unindexPeer(peerRecord);
        if (room.size === 0) rooms.delete(roomKey);
        return () => {};
      }

      // Notify existing peers about the newly joined peer (joining peer already received peers in `hello`)
      runtime.broadcastPresence(roomKey, peerRecord.clientId);

      return () => {
        const currentRoom = rooms.get(roomKey);
        if (!currentRoom) return;
        if (currentRoom.get(entry.clientId) === peerRecord) {
          currentRoom.delete(entry.clientId);
          unindexPeer(peerRecord);
          if (currentRoom.size === 0) {
            rooms.delete(roomKey);
          } else {
            runtime.broadcastPresence(roomKey);
          }
        }
      };
    },

    touchPeer(workspaceId, projectId, clientId) {
      const roomKey = runtime.makeRoomKey(workspaceId, projectId);
      const peer = rooms.get(roomKey)?.get(clientId);
      if (peer) {
        peer.updatedAt = Date.now();
      }
    },

    handleClientMessage(workspaceId, projectId, clientId, rawMsg, expectedUserId) {
      const roomKey = runtime.makeRoomKey(workspaceId, projectId);
      const room = rooms.get(roomKey);
      const peer = room?.get(clientId);
      if (!peer || !rawMsg || typeof rawMsg !== 'object') return { ok: false, reason: 'NOT_JOINED' };
      if (expectedUserId && String(peer.userId) !== String(expectedUserId)) {
        return { ok: false, reason: 'FORBIDDEN' };
      }

      peer.updatedAt = Date.now();
      const type = rawMsg.type;

      if (type === 'ping') {
        peer.send({ type: 'pong', ts: Date.now() });
        return { ok: true };
      }

      if (type === 'presence') {
        const nextStage =
          rawMsg.stage === 'idea' || rawMsg.stage === 'sketch' || rawMsg.stage === 'prototype'
            ? rawMsg.stage
            : peer.stage;
        const nextScreen =
          typeof rawMsg.screenFilePath === 'string'
            ? rawMsg.screenFilePath.slice(0, 120)
            : peer.screenFilePath;
        const stageChanged = nextStage !== peer.stage;
        const changed = stageChanged || nextScreen !== peer.screenFilePath;
        peer.stage = nextStage;
        peer.screenFilePath = nextScreen;
        if (changed) {
          peer.cursor = null;
          peer.lastCursorStage = undefined;
          peer.lastCursorScreen = undefined;
          if (stageChanged) {
            peer.selectedElementIds = undefined;
          }
          runtime.broadcastPresence(roomKey);
        }
        return { ok: true };
      }

      if (type === 'cursor') {
        const rawCursor = rawMsg.cursor ?? null;
        peer.cursor = rawCursor;

        const sanitizedSel =
          rawMsg.selectedElementIds !== undefined
            ? sanitizeSelectedElementIds(rawMsg.selectedElementIds)
            : null;
        const hasSelectionUpdate = sanitizedSel !== null;
        if (hasSelectionUpdate) {
          peer.selectedElementIds = sanitizedSel.count > 0 ? sanitizedSel.map : undefined;
        }

        // Determine cursor routing target stage & screen so off-stage / off-screen peers
        // never receive wasted cursor traffic (e.g. Stage 1 Idea or other Stage 3 screens).
        let cursorStage = peer.stage || 'idea';
        let cursorScreen;
        if (rawCursor && typeof rawCursor === 'object') {
          if (rawCursor.kind === 'sketch' || rawCursor.kind === 'prototype') {
            cursorStage = rawCursor.kind;
          } else if (rawCursor.stage === 'sketch' || rawCursor.stage === 'prototype') {
            cursorStage = rawCursor.stage;
          }
          if (cursorStage === 'prototype' && typeof rawCursor.screenFilePath === 'string') {
            cursorScreen = rawCursor.screenFilePath;
          }
          peer.lastCursorStage = cursorStage;
          peer.lastCursorScreen = cursorScreen;
        } else {
          cursorStage = hasSelectionUpdate ? 'sketch' : peer.lastCursorStage || peer.stage || 'idea';
          cursorScreen = cursorStage === 'prototype' ? peer.lastCursorScreen : undefined;
          peer.lastCursorStage = undefined;
          peer.lastCursorScreen = undefined;
        }

        if (cursorStage === 'idea' && !hasSelectionUpdate) {
          return { ok: true };
        }

        const filter =
          cursorStage === 'sketch'
            ? (target) => target.stage === 'sketch'
            : cursorStage === 'prototype'
              ? (target) =>
                  target.stage === 'prototype' &&
                  (!cursorScreen || !target.screenFilePath || target.screenFilePath === cursorScreen)
              : undefined;

        runtime.broadcastToRoom(
          roomKey,
          {
            type: 'cursor',
            clientId: peer.clientId,
            userId: peer.userId,
            userName: peer.userName,
            color: peer.color,
            cursor: peer.cursor,
            // Only transmit selectedElementIds when the client explicitly sent a selection delta
            // (prevents re-broadcasting 100+ selected IDs on every 20Hz mousemove frame!)
            ...(hasSelectionUpdate ? { selectedElementIds: sanitizedSel.map } : {}),
            ts: Date.now(),
          },
          peer.clientId,
          {
            filter,
            // Transient pointer coordinates can be dropped under socket backpressure;
            // explicit cursor clears (null) and selection updates are reliable.
            droppable: rawCursor !== null && !hasSelectionUpdate,
          }
        );
        return { ok: true };
      }

      if (type === 'sketch_ops') {
        // Strict RBAC guard: read-only viewers can NEVER broadcast mutating sketch deltas!
        if (!peer.canWrite) {
          peer.send({
            type: 'error',
            code: 'FORBIDDEN',
            message: '当前角色为只读权限，无法同步草图修改',
          });
          return { ok: false, reason: 'FORBIDDEN' };
        }
        const delta = rawMsg.delta;
        if (!delta || typeof delta !== 'object' || !Array.isArray(delta.elements)) {
          return { ok: false, reason: 'INVALID_DELTA' };
        }
        // Cap element batch size to avoid memory abuse while preserving both full elements & slim patches
        const safeElements = [];
        for (let i = 0; i < delta.elements.length && safeElements.length < 600; i += 1) {
          const item = delta.elements[i];
          if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string' && item.id) {
            safeElements.push(item);
          }
        }
        runtime.broadcastToRoom(
          roomKey,
          {
            type: 'sketch_ops',
            senderClientId: peer.clientId,
            senderUserId: peer.userId,
            senderUserName: peer.userName,
            delta: {
              elements: safeElements,
              ...(delta.appStateVisual && typeof delta.appStateVisual === 'object'
                ? { appStateVisual: delta.appStateVisual }
                : {}),
              ...(delta.replaceAll === true ? { replaceAll: true } : {}),
            },
            ts: Date.now(),
          },
          peer.clientId
        );
        return { ok: true };
      }

      return { ok: false, reason: 'UNSUPPORTED_MESSAGE' };
    },

    hasOtherPeers(workspaceId, projectId, excludeClientId) {
      const roomKey = runtime.makeRoomKey(workspaceId, projectId);
      const room = rooms.get(roomKey);
      if (!room || room.size === 0) return false;
      if (excludeClientId && room.size === 1 && room.has(excludeClientId)) return false;
      return true;
    },

    recordProjectUpdatedAt(workspaceId, projectId, updatedAt) {
      if (!workspaceId || !projectId || !updatedAt) return;
      const roomKey = runtime.makeRoomKey(workspaceId, projectId);
      recordRoomUpdatedAt(roomKey, updatedAt);
    },

    publishProjectUpdate(opts) {
      const roomKey = runtime.makeRoomKey(opts.workspaceId, opts.projectId);
      if (opts.updatedAt) {
        recordRoomUpdatedAt(roomKey, opts.updatedAt);
      }
      const room = rooms.get(roomKey);
      if (!room || room.size === 0) return 0;
      if (opts.senderClientId && room.size === 1 && room.has(opts.senderClientId)) return 0;
      return runtime.broadcastToRoom(
        roomKey,
        {
          type: 'project_sync',
          projectId: opts.projectId,
          ...(opts.senderClientId ? { senderClientId: opts.senderClientId } : {}),
          ...(opts.senderUserId ? { senderUserId: opts.senderUserId } : {}),
          ...(opts.senderUserName ? { senderUserName: opts.senderUserName } : {}),
          updatedAt: opts.updatedAt || new Date().toISOString(),
          ...(Array.isArray(opts.changedKeys) ? { changedKeys: opts.changedKeys } : {}),
          ...(opts.project ? { project: opts.project } : {}),
          ...(opts.projectPatch ? { projectPatch: opts.projectPatch } : {}),
          ts: Date.now(),
        },
        opts.senderClientId
      );
    },

    publishCommentUpdate(opts) {
      const roomKey = runtime.makeRoomKey(opts.workspaceId, opts.projectId);
      return runtime.broadcastToRoom(
        roomKey,
        {
          type: 'comment_sync',
          projectId: opts.projectId,
          ...(opts.senderClientId ? { senderClientId: opts.senderClientId } : {}),
          ...(opts.senderUserId ? { senderUserId: opts.senderUserId } : {}),
          ...(opts.senderUserName ? { senderUserName: opts.senderUserName } : {}),
          comments: opts.comments || [],
          updatedAt: opts.updatedAt || new Date().toISOString(),
          ts: Date.now(),
        },
        opts.senderClientId
      );
    },

    publishProjectDeleted(opts) {
      const roomKey = runtime.makeRoomKey(opts.workspaceId, opts.projectId);
      latestProjectUpdatedAtByRoom.delete(roomKey);
      const delivered = runtime.broadcastToRoom(roomKey, {
        type: 'project_deleted',
        projectId: opts.projectId,
        ...(opts.senderUserId ? { senderUserId: opts.senderUserId } : {}),
        ts: Date.now(),
      });
      // Immediately evict the deleted project's room so `isPeerJoined` never bypasses 404 checks
      // on subsequent HTTP fallback `/sync` calls and lingering sockets cannot stay registered.
      const room = rooms.get(roomKey);
      if (room) {
        rooms.delete(roomKey);
        for (const peer of Array.from(room.values())) {
          unindexPeer(peer);
          try {
            peer.close?.(4004, 'Project deleted');
          } catch {
            // ignore
          }
        }
      }
      return delivered;
    },

    subscribeUserStream(userId, sendFn, closeFn, workspaceId) {
      const uid = String(userId || '').trim();
      if (!uid) return () => {};
      const wsId = String(workspaceId || '').trim();
      let set = userStreams.get(uid);
      if (!set) {
        set = new Set();
        userStreams.set(uid, set);
      }
      const listener = { send: sendFn, close: closeFn, userId: uid, workspaceId: wsId };
      set.add(listener);
      if (wsId) {
        let wsSet = workspaceStreams.get(wsId);
        if (!wsSet) {
          wsSet = new Set();
          workspaceStreams.set(wsId, wsSet);
        }
        wsSet.add(listener);
      }
      return () => {
        const s = userStreams.get(uid);
        if (s) {
          s.delete(listener);
          if (s.size === 0) userStreams.delete(uid);
        }
        if (wsId) {
          const wsSet = workspaceStreams.get(wsId);
          if (wsSet) {
            wsSet.delete(listener);
            if (wsSet.size === 0) workspaceStreams.delete(wsId);
          }
        }
      };
    },

    publishWorkspaceResourcesUpdated(workspaceId, opts = {}) {
      const wsId = String(workspaceId || '').trim() || 'ws-demo';
      const msg = {
        type: 'workspace_resources_updated',
        workspaceId: wsId,
        ...(opts.action ? { action: String(opts.action) } : {}),
        ...(opts.resourceId ? { resourceId: String(opts.resourceId) } : {}),
        ...(opts.brandKitId ? { brandKitId: String(opts.brandKitId) } : {}),
        ...(opts.senderUserId ? { senderUserId: String(opts.senderUserId) } : {}),
        ts: Date.now(),
      };
      let delivered = 0;

      // 1. Push to workspace-indexed notification SSE streams (e.g. teammates on /resources or /projects)
      const wsSet = workspaceStreams.get(wsId);
      if (wsSet) {
        for (const listener of Array.from(wsSet)) {
          try {
            const ok = listener.send(msg);
            if (ok === false) {
              wsSet.delete(listener);
            } else {
              delivered += 1;
            }
          } catch {
            wsSet.delete(listener);
          }
        }
        if (wsSet.size === 0) workspaceStreams.delete(wsId);
      }

      // 2. Push to all live project rooms in this workspace (WS & SSE) so active canvas drawers & @ menus refresh immediately
      const wsPrefix = `${wsId}::`;
      for (const roomKey of Array.from(rooms.keys())) {
        if (!roomKey.startsWith(wsPrefix)) continue;
        delivered += runtime.broadcastToRoom(roomKey, msg);
      }

      return delivered;
    },

    publishUserNotification(userId, notification, unreadCount) {
      const uid = String(userId || '').trim();
      if (!uid) return 0;
      const msg = {
        type: 'notification',
        notification,
        ...(typeof unreadCount === 'number' ? { unreadCount } : {}),
        ts: Date.now(),
      };
      let delivered = 0;

      // 1. Push to dedicated user notification SSE streams
      const set = userStreams.get(uid);
      if (set) {
        for (const listener of Array.from(set)) {
          try {
            const ok = listener.send(msg);
            if (ok === false) {
              set.delete(listener);
            } else {
              delivered += 1;
            }
          } catch {
            set.delete(listener);
          }
        }
        if (set.size === 0) userStreams.delete(uid);
      }

      // 2. Also push onto any live project WS/SSE connections belonging to this user (O(user tabs))
      const peersForUser = userPeers.get(uid);
      if (peersForUser && peersForUser.size > 0) {
        let jsonStr = null;
        let wsFrameBuf = null;
        let sseChunkBuf = null;
        for (const peer of Array.from(peersForUser)) {
          try {
            let ok;
            if (typeof peer.sendWsFrame === 'function') {
              if (wsFrameBuf === null) {
                if (jsonStr === null) jsonStr = JSON.stringify(msg);
                wsFrameBuf = encodeTextFrame(jsonStr);
              }
              ok = peer.sendWsFrame(wsFrameBuf);
            } else if (typeof peer.sendSseChunk === 'function') {
              if (sseChunkBuf === null) {
                if (jsonStr === null) jsonStr = JSON.stringify(msg);
                sseChunkBuf = Buffer.from(`data: ${jsonStr}\n\n`, 'utf8');
              }
              ok = peer.sendSseChunk(sseChunkBuf);
            } else {
              ok = peer.send(msg);
            }
            if (ok !== false) delivered += 1;
          } catch {
            // ignore
          }
        }
      }
      return delivered;
    },

    publishUserNotificationsSync(userId, opts = {}) {
      const uid = String(userId || '').trim();
      if (!uid) return 0;
      const msg = {
        type: 'notifications_sync',
        ...(typeof opts.unreadCount === 'number' ? { unreadCount: opts.unreadCount } : {}),
        ...(opts.deletedProjectId ? { deletedProjectId: String(opts.deletedProjectId) } : {}),
        ...(opts.deletedCommentId ? { deletedCommentId: String(opts.deletedCommentId) } : {}),
        ...(opts.deletedWorkspaceId ? { deletedWorkspaceId: String(opts.deletedWorkspaceId) } : {}),
        ...(opts.renamedWorkspaceId ? { renamedWorkspaceId: String(opts.renamedWorkspaceId) } : {}),
        ...(typeof opts.workspaceName === 'string' && opts.workspaceName.trim()
          ? { workspaceName: opts.workspaceName.trim() }
          : {}),
        ts: Date.now(),
      };
      let delivered = 0;
      const set = userStreams.get(uid);
      if (set) {
        for (const listener of Array.from(set)) {
          try {
            const ok = listener.send(msg);
            if (ok === false) {
              set.delete(listener);
            } else {
              delivered += 1;
            }
          } catch {
            set.delete(listener);
          }
        }
        if (set.size === 0) userStreams.delete(uid);
      }
      return delivered;
    },

    /**
     * Immediately propagates a user's updated display name / avatarUrl to every live
     * collaboration room they are currently connected to, and re-broadcasts presence.
     */
    updateUserPresenceProfile(userId, profile = {}) {
      const uid = String(userId || '').trim();
      if (!uid) return 0;
      const peersForUser = userPeers.get(uid);
      if (!peersForUser || peersForUser.size === 0) return 0;
      const touchedRooms = new Set();
      for (const peer of peersForUser) {
        let changed = false;
        if (typeof profile.userName === 'string' && profile.userName.trim()) {
          const nextName = profile.userName.trim().slice(0, 80);
          if (peer.userName !== nextName) {
            peer.userName = nextName;
            changed = true;
          }
        }
        if ('avatarUrl' in profile) {
          const nextAvatar =
            typeof profile.avatarUrl === 'string' && profile.avatarUrl.trim()
              ? profile.avatarUrl.trim()
              : undefined;
          if (peer.avatarUrl !== nextAvatar) {
            peer.avatarUrl = nextAvatar;
            changed = true;
          }
        }
        if (changed && peer.roomKey) {
          touchedRooms.add(peer.roomKey);
        }
      }
      for (const roomKey of touchedRooms) {
        runtime.broadcastPresence(roomKey);
      }
      return touchedRooms.size;
    },

    /**
     * Immediately disconnects or downgrades live WebSocket/SSE connections for a user
     * removed from a workspace or demoted to a read-only viewer role, and invalidates
     * any previously minted WS tickets for that user in the workspace.
     */
    revokeWorkspaceUser(workspaceId, userId, opts = {}) {
      const wsId = String(workspaceId);
      const wsPrefix = `${wsId}::`;
      const uid = String(userId);
      const newRole = opts.newRole;
      const newCanWrite = opts.canWrite;
      const newIsOwner = opts.isWorkspaceOwner;

      // Always invalidate previously issued tickets on kick OR role/permission change
      workspaceUserRevokedSeq.set(`${wsId}::${uid}`, { seq: ++seqClock, at: Date.now() });

      const peersForUser = userPeers.get(uid);
      if (!peersForUser || peersForUser.size === 0) return;

      const touchedRooms = new Set();
      for (const peer of Array.from(peersForUser)) {
        const roomKey = peer.roomKey;
        if (!roomKey || !roomKey.startsWith(wsPrefix)) continue;
        const room = rooms.get(roomKey);
        if (!room || room.get(peer.clientId) !== peer) {
          unindexPeer(peer);
          continue;
        }
        touchedRooms.add(roomKey);
        if (opts.disconnect !== false) {
          room.delete(peer.clientId);
          unindexPeer(peer);
          try {
            peer.send({
              type: 'error',
              code: 'WORKSPACE_ACCESS_REVOKED',
              message: '您在该工作空间的访问权限已变更，实时连接已断开',
            });
            peer.close?.(4003, 'Workspace access revoked');
          } catch {
            // ignore
          }
        } else {
          if (newRole) peer.role = newRole;
          if (typeof newCanWrite === 'boolean') peer.canWrite = newCanWrite;
          if (typeof newIsOwner === 'boolean') peer.isWorkspaceOwner = newIsOwner;
          try {
            peer.send({
              type: 'role_updated',
              workspaceId: wsId,
              role: peer.role,
              canWrite: Boolean(peer.canWrite),
              ...(typeof peer.isWorkspaceOwner === 'boolean'
                ? { isWorkspaceOwner: peer.isWorkspaceOwner }
                : {}),
              ts: Date.now(),
            });
          } catch {
            // ignore
          }
        }
      }

      for (const roomKey of touchedRooms) {
        const room = rooms.get(roomKey);
        if (!room || room.size === 0) {
          rooms.delete(roomKey);
        } else {
          runtime.broadcastPresence(roomKey);
        }
      }
    },

    /**
     * Revokes all previously minted WS tickets for a user across all workspaces, and optionally
     * disconnects all live project rooms and user notification SSE streams (e.g. password reset,
     * account deletion, or full session revocation).
     */
    revokeUser(userId, opts = {}) {
      const uid = String(userId || '').trim();
      if (!uid) return;
      userRevokedSeq.set(uid, { seq: ++seqClock, at: Date.now() });

      const shouldDisconnectRooms = opts.disconnectRooms !== false;
      const shouldCloseNotifications = opts.closeNotifications !== false;
      const closeCode = typeof opts.closeCode === 'number' ? opts.closeCode : 4003;

      if (shouldDisconnectRooms) {
        const peersForUser = userPeers.get(uid);
        if (peersForUser && peersForUser.size > 0) {
          const touchedRooms = new Set();
          for (const peer of Array.from(peersForUser)) {
            const roomKey = peer.roomKey;
            const room = roomKey ? rooms.get(roomKey) : null;
            if (room && room.get(peer.clientId) === peer) {
              room.delete(peer.clientId);
              touchedRooms.add(roomKey);
            }
            unindexPeer(peer);
            try {
              if (closeCode === 4003) {
                peer.send({
                  type: 'error',
                  code: 'WORKSPACE_ACCESS_REVOKED',
                  message: '登录会话已失效，请重新登录',
                });
              }
              peer.close?.(closeCode, closeCode === 4003 ? 'Session revoked' : 'Session refresh');
            } catch {
              // ignore
            }
          }
          for (const roomKey of touchedRooms) {
            const room = rooms.get(roomKey);
            if (!room || room.size === 0) {
              rooms.delete(roomKey);
            } else {
              runtime.broadcastPresence(roomKey);
            }
          }
        }
      }

      if (shouldCloseNotifications) {
        const streams = userStreams.get(uid);
        if (streams) {
          userStreams.delete(uid);
          for (const listener of Array.from(streams)) {
            if (listener.workspaceId) {
              const wsSet = workspaceStreams.get(listener.workspaceId);
              if (wsSet) {
                wsSet.delete(listener);
                if (wsSet.size === 0) workspaceStreams.delete(listener.workspaceId);
              }
            }
            try {
              listener.close?.();
            } catch {
              // ignore
            }
          }
        }
      }
    },

    /**
     * Immediately terminates all live rooms and invalidates tickets for a deleted workspace.
     */
    revokeWorkspace(workspaceId) {
      const wsId = String(workspaceId || '').trim();
      if (!wsId) return;
      workspaceRevokedSeq.set(wsId, { seq: ++seqClock, at: Date.now() });
      workspaceStreams.delete(wsId);
      const wsPrefix = `${wsId}::`;
      for (const [roomKey, room] of Array.from(rooms.entries())) {
        if (!roomKey.startsWith(wsPrefix)) continue;
        rooms.delete(roomKey);
        for (const peer of Array.from(room.values())) {
          unindexPeer(peer);
          try {
            peer.send({
              type: 'error',
              code: 'WORKSPACE_ACCESS_REVOKED',
              message: '该工作空间已被删除，实时连接已断开',
            });
            peer.close?.(4003, 'Workspace deleted');
          } catch {
            // ignore
          }
        }
      }
    },

    reapStalePeers(nowMs = Date.now()) {
      for (const [roomKey, room] of rooms.entries()) {
        let removedAny = false;
        for (const [cid, peer] of Array.from(room.entries())) {
          if (nowMs - (peer.updatedAt || 0) > PEER_STALE_MS) {
            room.delete(cid);
            unindexPeer(peer);
            removedAny = true;
            try {
              peer.close?.(4001, 'Idle timeout');
            } catch {
              // ignore
            }
          }
        }
        if (room.size === 0) {
          rooms.delete(roomKey);
        } else if (removedAny) {
          runtime.broadcastPresence(roomKey);
        }
      }
      // Prune expired ticket revocation entries older than TICKET_TTL_MS + grace window
      const cutoff = nowMs - (TICKET_TTL_MS + 60_000);
      for (const map of [userRevokedSeq, workspaceUserRevokedSeq, workspaceRevokedSeq]) {
        for (const [k, rec] of map.entries()) {
          if (rec.at < cutoff) map.delete(k);
        }
      }
    },

    /**
     * Gracefully closes all live collab room peers and notification streams during server shutdown.
     */
    shutdown() {
      for (const [, room] of Array.from(rooms.entries())) {
        for (const peer of Array.from(room.values())) {
          try {
            peer.close?.(1001, 'Server shutting down');
          } catch {
            // ignore
          }
        }
      }
      rooms.clear();
      userPeers.clear();
      latestProjectUpdatedAtByRoom.clear();
      for (const [, streams] of Array.from(userStreams.entries())) {
        for (const listener of Array.from(streams)) {
          try {
            listener.close?.();
          } catch {
            // ignore
          }
        }
      }
      userStreams.clear();
      workspaceStreams.clear();
    },
  };

  // Periodic stale peer reaper (unref so Node tests/processes exit cleanly without hanging)
  const reaper = setInterval(() => {
    runtime.reapStalePeers();
  }, 20_000);
  if (typeof reaper.unref === 'function') {
    reaper.unref();
  }

  return runtime;
}

export function getCollabRuntime() {
  const g = globalThis;
  if (!g[GLOBAL_HUB_KEY]) {
    g[GLOBAL_HUB_KEY] = createRuntime();
  }
  return g[GLOBAL_HUB_KEY];
}
