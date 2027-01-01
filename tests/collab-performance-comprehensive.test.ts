import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  applyProjectPatch,
  computeCollaboratorColor,
  formatCommentElementLabel,
  mergeSketchSceneJsonCrdtWithMeta,
  pickWinningSketchElement,
  stripHistoricalVersionContent,
  translateUiText,
  type ApplyProjectPatchMergeSummary,
  type CollabPresencePeer,
  type ProjectRecord,
  type SketchCrdtElement,
} from '@hidesign/shared';
import {
  createNewProject,
  createNotifications,
  deleteCommentNotifications,
  deleteProject,
  flushPendingProjectStoreWrites,
  getProjectById,
  getSessionUserByToken,
  getUserUnreadNotificationCount,
  listProjects,
  listUserNotifications,
  markNotificationRead,
  projectExistsInWorkspace,
  registerUser,
  saveProject,
  updateProjectAtomic,
} from '@hidesign/db';
import { readLocalAuthStore, readLocalAuthStoreReadOnly } from '../packages/db/src/authStore';
import {
  encodeTextFrame,
  encodeWebSocketFrame,
  upgradeHttpToWebSocket,
  WebSocketFrameDecoder,
  WS_DROPPABLE_BACKPRESSURE_BYTES,
  WS_MAX_BACKPRESSURE_BYTES,
} from '../apps/web/src/lib/wsCodec.mjs';
import { getCollabRuntime } from '../apps/web/src/lib/collabRuntime.mjs';
import { createCollabCursorStore } from '../apps/web/src/lib/collabCursorStore';
import {
  buildCompactProjectSyncPatch,
  publishCollabProjectDeleted,
  publishCollabProjectUpdate,
} from '../apps/web/src/lib/collabHub';
import {
  subscribeSharedNotificationStream,
  type NotificationEventSourceLike,
  type NotificationStreamChannelLike,
} from '../apps/web/src/lib/notificationStreamCoordinator';
import { computeReconnectDelayWithJitter } from '../apps/web/src/lib/useProjectCollaboration';
import { ProjectRightWorkspace } from '../apps/web/src/components/od/ProjectRightWorkspace';
import { injectHiDesignPreviewBridges } from '../packages/open-design-kit/src/edit-mode/inject';

function buildClientMaskedFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const maskKey = crypto.randomBytes(4);
  const len = payload.length;
  const headerLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  maskKey.copy(frame, headerLen);
  for (let i = 0; i < len; i += 1) {
    frame[headerLen + 4 + i] = payload[i] ^ maskKey[i & 3];
  }
  return frame;
}

function makeSampleProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  const now = new Date().toISOString();
  const baseHtml = '<!doctype html><html><body><h1>Home</h1></body></html>';
  return {
    id: `proj-${crypto.randomBytes(4).toString('hex')}`,
    workspaceId: 'ws-perf-test',
    name: 'Perf Collab Test',
    slug: 'perf-collab-test',
    shareSlug: crypto.randomBytes(8).toString('base64url'),
    shareEnabled: true,
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    productGraph: {
      brief: 'Multi-user performance test brief',
      activeTensionId: 't-1',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-greybox',
      prototypeTemplateSlug: 'prototype-default',
      tweaks: {
        accentColor: '#1d4ed8',
        surfaceTone: 'warm',
        density: 'comfortable',
        radius: 'md',
        fontScale: 'md',
        themePolarity: 'auto',
      },
      screens: [
        {
          id: 'scr-1',
          code: '01',
          title: '首页',
          route: '/',
          filePath: 'index.html',
          purpose: '主界面',
        },
      ],
    },
    sketchSceneJson: JSON.stringify({
      type: 'excalidraw',
      version: 2,
      source: 'hidesign',
      elements: [{ id: 'el-1', type: 'rectangle', x: 10, y: 20, version: 1, versionNonce: 100 }],
      appState: { viewBackgroundColor: '#ffffff' },
    }),
    files: {
      'index.html': baseHtml.repeat(80),
      'settings.html': baseHtml.repeat(80),
    },
    messages: [{ id: 'm-1', role: 'user', content: 'hello', createdAt: now }],
    comments: [],
    versions: [
      {
        id: 'v-1',
        projectId: 'p-1',
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: 'v1',
        content: baseHtml.repeat(100),
        createdAt: now,
      },
      {
        id: 'v-2',
        projectId: 'p-1',
        parentVersionId: 'v-1',
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: 'v2',
        content: baseHtml.repeat(100),
        createdAt: now,
      },
    ],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. WebSocket Codec: single-alloc framing, chunk-queue decoder & backpressure
// ---------------------------------------------------------------------------
test('wsCodec: single-allocation encoding, chunked/fragmented masked decoding, and per-socket backpressure guards', () => {
  // Verify exact RFC 6455 framing across all 3 payload length classes (0, <126, 126..65535, >=65536)
  const samples = [
    '',
    'hello 世界 🚀',
    'A'.repeat(200),
    '中'.repeat(25_000), // 75,000 UTF-8 bytes -> 64-bit extended length header (10 bytes)
  ];

  for (const text of samples) {
    const encoded = encodeTextFrame(text);
    const dec = new WebSocketFrameDecoder();
    const parsed = dec.push(encoded);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].opcode, 0x1);
    assert.equal(parsed[0].payload.toString('utf8'), text);
  }

  // Chunked masked decoding: 1-byte chunks, odd 7-byte chunks, 16KB chunks, and coalesced multi-frames
  const bigUtf8 = Buffer.from(JSON.stringify({ type: 'sketch_ops', data: '你好世界'.repeat(18_000) }), 'utf8');
  assert.ok(bigUtf8.length > 65536);
  const maskedBig = buildClientMaskedFrame(0x1, bigUtf8);

  const dec16k = new WebSocketFrameDecoder();
  const out16k: Array<{ opcode: number; payload: Buffer }> = [];
  for (let off = 0; off < maskedBig.length; off += 16_384) {
    out16k.push(...dec16k.push(maskedBig.subarray(off, off + 16_384)));
  }
  assert.equal(out16k.length, 1);
  assert.equal(Buffer.compare(out16k[0].payload, bigUtf8), 0);
  assert.equal(dec16k.bufferedBytes, 0);
  assert.equal(dec16k.chunks.length, 0);

  // 1-byte-at-a-time streaming with interleaved ping control frame mid-fragment
  const frag1 = buildClientMaskedFrame(0x1, Buffer.from('Hello ', 'utf8'), false);
  const pingFrame = buildClientMaskedFrame(0x9, Buffer.from('hb', 'utf8'), true);
  const frag2 = buildClientMaskedFrame(0x0, Buffer.from('世界!', 'utf8'), true);
  const combined = Buffer.concat([frag1, pingFrame, frag2]);
  const dec1b = new WebSocketFrameDecoder();
  const out1b: Array<{ opcode: number; payload: Buffer }> = [];
  for (let i = 0; i < combined.length; i += 1) {
    out1b.push(...dec1b.push(combined.subarray(i, i + 1)));
  }
  assert.equal(out1b.length, 2);
  assert.equal(out1b[0].opcode, 0x9);
  assert.equal(out1b[0].payload.toString('utf8'), 'hb');
  assert.equal(out1b[1].opcode, 0x1);
  assert.equal(out1b[1].payload.toString('utf8'), 'Hello 世界!');

  // Protocol error codes remain exact
  const badDec = new WebSocketFrameDecoder({ maxPayloadBytes: 128 });
  const oversized = buildClientMaskedFrame(0x1, Buffer.alloc(200, 0x61));
  assert.throws(
    () => badDec.push(oversized),
    (err: Error & { closeCode?: number }) => err.closeCode === 1009
  );
  const rsvBad = Buffer.from([0xc1, 0x00]); // RSV1 set
  assert.throws(
    () => new WebSocketFrameDecoder().push(rsvBad),
    (err: Error & { closeCode?: number }) => err.closeCode === 1002
  );

  // Per-socket backpressure via upgradeHttpToWebSocket with a mock TCP socket
  class MockSocket extends EventEmitter {
    destroyed = false;
    writable = true;
    writableLength = 0;
    writes: Array<Buffer | string> = [];
    setNoDelay() {}
    write(chunk: Buffer | string) {
      this.writes.push(chunk);
      return true;
    }
    end() {
      this.writable = false;
    }
    destroy() {
      this.destroyed = true;
      this.writable = false;
    }
  }
  const sock = new MockSocket();
  let closedCalled = 0;
  const ws = upgradeHttpToWebSocket(
    { headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', upgrade: 'websocket' } },
    sock,
    Buffer.alloc(0)
  );
  assert.ok(ws);
  ws.onClose(() => {
    closedCalled += 1;
  });
  sock.writes.length = 0; // discard 101 handshake

  const sampleFrame = encodeWebSocketFrame(0x1, '{"type":"cursor"}');

  // Normal queue: writes succeed
  sock.writableLength = 0;
  assert.equal(ws.sendRawFrame(sampleFrame, { droppable: true }), true);
  assert.equal(sock.writes.length, 1);

  // Moderate backpressure (>64KB): droppable frames are shed cleanly without disconnecting; reliable frames still send
  sock.writableLength = WS_DROPPABLE_BACKPRESSURE_BYTES + 1024;
  assert.equal(ws.sendRawFrame(sampleFrame, { droppable: true }), true);
  assert.equal(sock.writes.length, 1, 'droppable cursor frame must be shed under >64KB backpressure');
  assert.equal(ws.sendRawFrame(sampleFrame, { droppable: false }), true);
  assert.equal(sock.writes.length, 2, 'reliable frame must still write under moderate backpressure');
  assert.equal(ws.isOpen, true);

  // Severe zombie backpressure (>8MB): socket destroyed and connection closed
  sock.writableLength = WS_MAX_BACKPRESSURE_BYTES + 1024;
  assert.equal(ws.sendRawFrame(sampleFrame, { droppable: false }), false);
  assert.equal(sock.destroyed, true);
  assert.equal(closedCalled, 1);
  assert.equal(ws.isOpen, false);
});

// ---------------------------------------------------------------------------
// 2. collabRuntime: single-encode fanout, cursor selection delta, stage/screen routing & userPeers index
// ---------------------------------------------------------------------------
test('collabRuntime: pre-encoded single WS frame fanout, stage/screen cursor routing, selection delta suppression & O(1) userPeers index', () => {
  const rt = getCollabRuntime();
  const wsId = `ws-rt-perf-${Date.now()}`;
  const projId = 'proj-rt-perf';

  const sketchWsFrames: Array<{ buf: Buffer; droppable?: boolean }> = [];
  const sketchWsFrames2: Array<{ buf: Buffer; droppable?: boolean }> = [];
  const sketchMsgs: Array<Record<string, unknown>> = [];
  const ideaMsgs: Array<Record<string, unknown>> = [];
  const protoIdxMsgs: Array<Record<string, unknown>> = [];
  const protoSetMsgs: Array<Record<string, unknown>> = [];
  const notifMsgs: Array<Record<string, unknown>> = [];

  const leaveSender = rt.joinRoom({
    clientId: 'cli-sender',
    workspaceId: wsId,
    projectId: projId,
    userId: 'u-sender',
    userName: 'Sender',
    role: 'owner',
    canWrite: true,
    stage: 'sketch',
    color: computeCollaboratorColor('u-sender'),
    send: () => true,
  });
  const leaveSketch1 = rt.joinRoom({
    clientId: 'cli-sketch-1',
    workspaceId: wsId,
    projectId: projId,
    userId: 'u-sketch-1',
    userName: 'Sketch1',
    role: 'editor',
    canWrite: true,
    stage: 'sketch',
    color: computeCollaboratorColor('u-sketch-1'),
    send: (m: Record<string, unknown>) => {
      sketchMsgs.push(m);
      return true;
    },
    sendWsFrame: (buf: Buffer, opts?: { droppable?: boolean }) => {
      sketchWsFrames.push({ buf, droppable: opts?.droppable });
      return true;
    },
  });
  const leaveSketch2 = rt.joinRoom({
    clientId: 'cli-sketch-2',
    workspaceId: wsId,
    projectId: projId,
    userId: 'u-sketch-2',
    userName: 'Sketch2',
    role: 'editor',
    canWrite: true,
    stage: 'sketch',
    color: computeCollaboratorColor('u-sketch-2'),
    send: () => true,
    sendWsFrame: (buf: Buffer, opts?: { droppable?: boolean }) => {
      sketchWsFrames2.push({ buf, droppable: opts?.droppable });
      return true;
    },
  });
  const leaveIdea = rt.joinRoom({
    clientId: 'cli-idea',
    workspaceId: wsId,
    projectId: projId,
    userId: 'u-idea',
    userName: 'IdeaPeer',
    role: 'editor',
    canWrite: true,
    stage: 'idea',
    color: computeCollaboratorColor('u-idea'),
    send: (m: Record<string, unknown>) => {
      ideaMsgs.push(m);
      return true;
    },
  });
  const leaveProtoIdx = rt.joinRoom({
    clientId: 'cli-proto-idx',
    workspaceId: wsId,
    projectId: projId,
    userId: 'u-proto-1',
    userName: 'ProtoIdx',
    role: 'editor',
    canWrite: true,
    stage: 'prototype',
    screenFilePath: 'index.html',
    color: computeCollaboratorColor('u-proto-1'),
    send: (m: Record<string, unknown>) => {
      protoIdxMsgs.push(m);
      return true;
    },
  });
  const leaveProtoSet = rt.joinRoom({
    clientId: 'cli-proto-set',
    workspaceId: wsId,
    projectId: projId,
    userId: 'u-proto-2',
    userName: 'ProtoSet',
    role: 'editor',
    canWrite: true,
    stage: 'prototype',
    screenFilePath: 'settings.html',
    color: computeCollaboratorColor('u-proto-2'),
    send: (m: Record<string, unknown>) => {
      protoSetMsgs.push(m);
      return true;
    },
  });

  try {
    // 1. isPeerJoined O(1) check
    assert.equal(rt.isPeerJoined(wsId, projId, 'cli-sender', 'u-sender'), true);
    assert.equal(rt.isPeerJoined(wsId, projId, 'cli-sender', 'u-wrong'), false);
    assert.equal(rt.isPeerJoined(wsId, projId, 'cli-missing', 'u-sender'), false);

    // Clear initial hello/presence traffic
    sketchMsgs.length = 0;
    ideaMsgs.length = 0;
    protoIdxMsgs.length = 0;
    protoSetMsgs.length = 0;

    // 2. Selection update with 600 keys -> capped at 500, sent ONLY to sketch peers, NOT droppable, SAME Buffer shared across WS peers
    const hugeSel: Record<string, true> = {};
    for (let i = 0; i < 600; i += 1) hugeSel[`el-${i}`] = true;
    rt.handleClientMessage(wsId, projId, 'cli-sender', {
      type: 'cursor',
      cursor: { kind: 'sketch', x: 50, y: 60, tool: 'pointer', button: 'up' },
      selectedElementIds: hugeSel,
    });
    assert.equal(sketchWsFrames.length, 1);
    assert.equal(sketchWsFrames2.length, 1);
    assert.equal(
      sketchWsFrames[0].buf,
      sketchWsFrames2[0].buf,
      'WS peers in the same room must share ONE pre-encoded frame Buffer'
    );
    assert.equal(sketchWsFrames[0].droppable, undefined, 'selection delta must NOT be marked droppable');
    assert.equal(ideaMsgs.length, 0, 'idea peers must receive 0 sketch cursors');
    assert.equal(protoIdxMsgs.length, 0, 'prototype peers must receive 0 sketch cursors');
    assert.equal(protoSetMsgs.length, 0, 'prototype peers must receive 0 sketch cursors');

    const firstPayload = JSON.parse(
      new WebSocketFrameDecoder().push(sketchWsFrames[0].buf)[0].payload.toString('utf8')
    ) as { selectedElementIds?: Record<string, true> };
    assert.equal(Object.keys(firstPayload.selectedElementIds || {}).length, 500, 'selectedElementIds capped at 500');

    // 3. Subsequent pointer move WITHOUT selectedElementIds -> broadcast omits selectedElementIds AND is droppable!
    rt.handleClientMessage(wsId, projId, 'cli-sender', {
      type: 'cursor',
      cursor: { kind: 'sketch', x: 120, y: 180, tool: 'pointer', button: 'up' },
    });
    assert.equal(sketchWsFrames.length, 2);
    assert.equal(sketchWsFrames[1].droppable, true, 'normal cursor move must be droppable under backpressure');
    const secondPayload = JSON.parse(
      new WebSocketFrameDecoder().push(sketchWsFrames[1].buf)[0].payload.toString('utf8')
    ) as { selectedElementIds?: Record<string, true> };
    assert.equal(
      secondPayload.selectedElementIds,
      undefined,
      'cursor move without selection delta must NOT re-broadcast 500 cached selectedElementIds'
    );

    // Yet newly joining sketch peer still receives server-cached selection in getPublicPeers!
    const publicPeers = rt.getPublicPeers(rt.makeRoomKey(wsId, projId), 'cli-sketch-1') as Array<{
      clientId: string;
      selectedElementIds?: Record<string, true>;
    }>;
    const senderPub = publicPeers.find((p) => p.clientId === 'cli-sender');
    assert.equal(Object.keys(senderPub?.selectedElementIds || {}).length, 500);

    // 4. Clearing selection ({}) broadcasts empty {} reliably and clears server cache
    rt.handleClientMessage(wsId, projId, 'cli-sender', {
      type: 'cursor',
      cursor: { kind: 'sketch', x: 125, y: 185, tool: 'pointer', button: 'up' },
      selectedElementIds: {},
    });
    const thirdPayload = JSON.parse(
      new WebSocketFrameDecoder().push(sketchWsFrames[2].buf)[0].payload.toString('utf8')
    ) as { selectedElementIds?: Record<string, true> };
    assert.deepEqual(thirdPayload.selectedElementIds, {});
    assert.equal(sketchWsFrames[2].droppable, undefined);

    // 5. Prototype cursor routing: index.html cursor goes ONLY to index.html peer, NOT settings.html / sketch / idea
    const prevSketchFrames = sketchWsFrames.length;
    rt.handleClientMessage(wsId, projId, 'cli-sender', {
      type: 'presence',
      stage: 'prototype',
      screenFilePath: 'index.html',
    });
    protoIdxMsgs.length = 0;
    protoSetMsgs.length = 0;
    ideaMsgs.length = 0;
    rt.handleClientMessage(wsId, projId, 'cli-sender', {
      type: 'cursor',
      cursor: { kind: 'prototype', screenFilePath: 'index.html', xPct: 45, yPct: 30 },
    });
    assert.equal(protoIdxMsgs.length, 1);
    assert.equal(protoIdxMsgs[0].type, 'cursor');
    assert.equal(protoSetMsgs.length, 0, 'different screen prototype peer must NOT receive cursor');
    assert.equal(ideaMsgs.length, 0, 'idea peer must NOT receive prototype cursor');
    assert.equal(sketchWsFrames.length, prevSketchFrames, 'sketch peers must NOT receive prototype cursor');

    // 6. O(1) userPeers index powers profile update & user notifications accurately
    const updatedRooms = rt.updateUserPresenceProfile('u-sender', { userName: 'SenderRenamed' });
    assert.equal(updatedRooms, 1);
    const notifDelivered = rt.publishUserNotification(
      'u-idea',
      {
        id: 'ntf-test',
        userId: 'u-idea',
        workspaceId: wsId,
        type: 'comment_mention',
        title: 'Mention',
        body: 'hi',
        actorName: 'Sender',
        readAt: null,
        createdAt: new Date().toISOString(),
      },
      1
    );
    assert.equal(notifDelivered, 1);
    assert.ok(ideaMsgs.some((m) => m.type === 'notification'));
    assert.equal(notifMsgs.length, 0);
  } finally {
    leaveProtoSet();
    leaveProtoIdx();
    leaveIdea();
    leaveSketch2();
    leaveSketch1();
    leaveSender();
  }
});

// ---------------------------------------------------------------------------
// 3. Nav-only PUT zero-broadcast & compact delta project_sync
// ---------------------------------------------------------------------------
test('collabHub: personal navigation PUT broadcasts 0 frames and narrow mutations broadcast compact projectPatch', () => {
  const rt = getCollabRuntime();
  const proj = makeSampleProject();
  const wsId = proj.workspaceId;
  const received: Array<Record<string, unknown>> = [];

  const leaveSender = rt.joinRoom({
    clientId: 'cli-a',
    workspaceId: wsId,
    projectId: proj.id,
    userId: 'u-a',
    userName: 'Alice',
    role: 'owner',
    canWrite: true,
    stage: 'prototype',
    color: computeCollaboratorColor('u-a'),
    send: () => true,
  });
  const leavePeer = rt.joinRoom({
    clientId: 'cli-b',
    workspaceId: wsId,
    projectId: proj.id,
    userId: 'u-b',
    userName: 'Bob',
    role: 'editor',
    canWrite: true,
    stage: 'prototype',
    color: computeCollaboratorColor('u-b'),
    send: (m: Record<string, unknown>) => {
      received.push(m);
      return true;
    },
  });

  try {
    received.length = 0;

    // 1. Personal nav-only PUT -> 0 broadcasts
    assert.equal(
      publishCollabProjectUpdate({
        workspaceId: wsId,
        projectId: proj.id,
        senderClientId: 'cli-a',
        changedKeys: ['activeScreenFilePath'],
        project: proj,
      }),
      0
    );
    assert.equal(
      publishCollabProjectUpdate({
        workspaceId: wsId,
        projectId: proj.id,
        senderClientId: 'cli-a',
        changedKeys: ['activeStage', 'activeScreenFilePath'],
        project: proj,
      }),
      0
    );
    assert.equal(received.length, 0);

    // 2. Sketch auto-save -> compact projectPatch WITHOUT bulky HTML files/versions/messages!
    assert.equal(
      publishCollabProjectUpdate({
        workspaceId: wsId,
        projectId: proj.id,
        senderClientId: 'cli-a',
        changedKeys: ['sketchSceneJson', 'stageSync'],
        project: proj,
      }),
      1
    );
    assert.equal(received.length, 1);
    const sketchSync = received[0];
    assert.equal(sketchSync.type, 'project_sync');
    assert.equal(sketchSync.project, undefined, 'narrow sketch save must NOT broadcast full project');
    const sketchPatch = sketchSync.projectPatch as Partial<ProjectRecord>;
    assert.ok(sketchPatch && typeof sketchPatch.sketchSceneJson === 'string');
    assert.equal(sketchPatch.files, undefined);
    assert.equal(sketchPatch.versions, undefined);
    assert.equal(sketchPatch.messages, undefined);

    // 3. Name rename -> tiny ~120B patch
    received.length = 0;
    const renamePatch = buildCompactProjectSyncPatch(proj, ['name']);
    assert.deepEqual(Object.keys(renamePatch || {}).sort(), ['id', 'name', 'updatedAt']);

    // 4. Broad/version/file mutation -> falls back cleanly to lite full project
    assert.equal(buildCompactProjectSyncPatch(proj, ['files', 'versions']), null);
    assert.equal(buildCompactProjectSyncPatch(proj, ['replaceSketchScene', 'sketchSceneJson']), null);
    publishCollabProjectUpdate({
      workspaceId: wsId,
      projectId: proj.id,
      senderClientId: 'cli-a',
      changedKeys: ['files', 'versions'],
      project: proj,
    });
    assert.equal(received.length, 1);
    const fullSync = received[0];
    assert.ok(fullSync.project && typeof fullSync.project === 'object');
    assert.equal(fullSync.projectPatch, undefined);
  } finally {
    leavePeer();
    leaveSender();
  }
});

// ---------------------------------------------------------------------------
// 4. CRDT unchanged-element fast path + stripHistoricalVersionContent WeakMap cache
// ---------------------------------------------------------------------------
test('CRDT fast path preserves exact semilattice convergence and stripHistoricalVersionContent caches cleanly', () => {
  const mkEl = (id: string, ver: number, nonce: number, extra: Record<string, unknown> = {}): SketchCrdtElement => ({
    id,
    type: 'rectangle',
    x: 10,
    y: 20,
    width: 120,
    height: 60,
    version: ver,
    versionNonce: nonce,
    updated: 1700000000000,
    isDeleted: false,
    groupIds: ['g-1'],
    boundElements: [{ id: 'txt-1', type: 'text' }],
    ...extra,
  });

  // Identical payloads (distinct object instances) resolve identically without JSON.stringify
  const a1 = mkEl('el-1', 5, 42);
  const a2 = mkEl('el-1', 5, 42);
  assert.deepEqual(pickWinningSketchElement(a1, a2), pickWinningSketchElement(a2, a1));

  // Equal clock but genuinely different nested value -> deterministic tie-break still commutative
  const b1 = mkEl('el-1', 5, 42, { x: 100 });
  const b2 = mkEl('el-1', 5, 42, { x: 200 });
  assert.deepEqual(pickWinningSketchElement(b1, b2), pickWinningSketchElement(b2, b1));

  // 300-element scene with 1 edited element: mergedFromExisting === false
  const baseEls = Array.from({ length: 300 }, (_, i) => mkEl(`el-${i}`, 1, 100 + i));
  const incEls = baseEls.map((el, i) => (i === 0 ? { ...el, x: 999, version: 2, versionNonce: 50 } : { ...el }));
  const baseJson = JSON.stringify({ type: 'excalidraw', version: 2, elements: baseEls });
  const incJson = JSON.stringify({ type: 'excalidraw', version: 2, elements: incEls });

  const noMerge = mergeSketchSceneJsonCrdtWithMeta(baseJson, incJson);
  assert.equal(noMerge.mergedFromExisting, false);
  assert.equal(noMerge.json, incJson);

  // Concurrent edit on another element in base: mergedFromExisting === true & both edits preserved
  const baseConcurrentEls = baseEls.map((el, i) =>
    i === 1 ? { ...el, y: 777, version: 3, versionNonce: 10 } : el
  );
  const concurrentRes = mergeSketchSceneJsonCrdtWithMeta(
    JSON.stringify({ type: 'excalidraw', version: 2, elements: baseConcurrentEls }),
    incJson
  );
  assert.equal(concurrentRes.mergedFromExisting, true);
  const mergedParsed = JSON.parse(concurrentRes.json) as { elements: Array<{ id: string; x: number; y: number }> };
  assert.equal(mergedParsed.elements.find((e) => e.id === 'el-0')?.x, 999);
  assert.equal(mergedParsed.elements.find((e) => e.id === 'el-1')?.y, 777);

  // stripHistoricalVersionContent WeakMap caching
  const proj = makeSampleProject();
  const stripped1 = stripHistoricalVersionContent(proj);
  const stripped2 = stripHistoricalVersionContent(proj);
  assert.equal(stripped1, stripped2, 'repeated stripHistoricalVersionContent on same ProjectRecord must hit WeakMap cache');
  assert.equal(stripped1.versions[0].contentOmitted, true);
  assert.equal(stripped1.versions[1].contentOmitted, undefined);
});

// ---------------------------------------------------------------------------
// 5. DB: zero-clone auth indexes, writev projects store, projectExistsInWorkspace, notifications cache
// ---------------------------------------------------------------------------
test('DB perf paths: readLocalAuthStoreReadOnly O(1) indexes, writev projects store, projectExistsInWorkspace, and notifications cache', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-perf-db-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const prevAllowSignup = process.env.HIDESIGN_ALLOW_SIGNUP;
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_AUTH_MODE = 'accounts';
  process.env.HIDESIGN_ALLOW_SIGNUP = 'true';

  try {
    // 1. Auth store read-only indexed cache + session lookup + external invalidation
    const u1 = await registerUser({
      email: 'perf-owner@test.local',
      password: 'Password123!',
      name: 'Perf Owner',
    });
    const u2 = await registerUser({
      email: 'perf-editor@test.local',
      password: 'Password123!',
      name: 'Perf Editor',
    });

    const ro1 = await readLocalAuthStoreReadOnly();
    const ro2 = await readLocalAuthStoreReadOnly();
    assert.equal(ro1.store, ro2.store, 'readLocalAuthStoreReadOnly must reuse cached snapshot without structuredClone');
    assert.equal(ro1.indexes.usersById.get(u1.user.id)?.email, 'perf-owner@test.local');
    assert.equal(ro1.indexes.usersById.get(u2.user.id)?.email, 'perf-editor@test.local');

    const resolvedSession = await getSessionUserByToken(u1.token);
    assert.equal(resolvedSession?.id, u1.user.id);
    assert.equal(resolvedSession?.workspaceId, u1.user.workspaceId);

    const mutableCopy = await readLocalAuthStore();
    assert.notEqual(mutableCopy, ro1.store, 'readLocalAuthStore must still return an isolated clone for mutators');

    // 2. Repository writev store (including >160 projects to cross WRITEV_BATCH_LIMIT=256 buffers!)
    const firstProj = await createNewProject('First Project', 'brief', {
      workspaceId: u1.user.workspaceId,
    });
    assert.equal(await projectExistsInWorkspace(firstProj.id, u1.user.workspaceId), true);
    assert.equal(await projectExistsInWorkspace(firstProj.id, u2.user.workspaceId), false);
    assert.equal(await projectExistsInWorkspace('nonexistent', u1.user.workspaceId), false);

    // No-op updateProjectAtomic returning existing reference skips disk write & updatedAt bump
    const beforeUpdatedAt = firstProj.updatedAt;
    const noopResult = await updateProjectAtomic(firstProj.id, u1.user.workspaceId, (existing) => existing);
    assert.equal(noopResult?.updatedAt, beforeUpdatedAt);

    // Multi-batch writev test (>150 projects = >300 writev buffers)
    const bulkProjects = [firstProj];
    for (let i = 0; i < 155; i += 1) {
      bulkProjects.push(
        makeSampleProject({
          id: `bulk-proj-${i}`,
          workspaceId: u1.user.workspaceId,
          name: `Bulk ${i}`,
          files: { 'index.html': `<html><body>Page ${i}</body></html>` },
          versions: [],
        })
      );
    }
    await fs.writeFile(
      path.join(tmpDir, 'projects.json'),
      JSON.stringify({ projects: bulkProjects }),
      'utf8'
    );
    // Trigger writeStoreAtomic via saveProject across all 156 projects (>312 writev buffers)
    const reloaded = await getProjectById('bulk-proj-150', u1.user.workspaceId);
    assert.ok(reloaded);
    await saveProject({ ...reloaded, name: 'Bulk 150 Updated' });
    await flushPendingProjectStoreWrites(tmpDir);
    const rawOnDisk = JSON.parse(await fs.readFile(path.join(tmpDir, 'projects.json'), 'utf8')) as {
      projects: ProjectRecord[];
    };
    assert.equal(rawOnDisk.projects.length, 156);
    assert.equal(
      rawOnDisk.projects.find((p) => p.id === 'bulk-proj-150')?.name,
      'Bulk 150 Updated'
    );
    assert.equal(await deleteProject(firstProj.id, u1.user.workspaceId), true);
    assert.equal(await projectExistsInWorkspace(firstProj.id, u1.user.workspaceId), false);

    // 3. Notifications inode cache + O(1) getUserUnreadNotificationCount
    const created = await createNotifications([
      {
        userId: u2.user.id,
        workspaceId: u1.user.workspaceId,
        type: 'comment_mention',
        title: 'Mention 1',
        body: '@Perf Editor check this',
        actorName: 'Perf Owner',
        projectId: 'bulk-proj-1',
        commentId: 'cmt-1',
      },
      {
        userId: u2.user.id,
        workspaceId: u1.user.workspaceId,
        type: 'comment_mention',
        title: 'Mention 2',
        body: '@Perf Editor check again',
        actorName: 'Perf Owner',
        projectId: 'bulk-proj-1',
        commentId: 'cmt-2',
      },
    ]);
    assert.equal(created.length, 2);
    assert.equal(await getUserUnreadNotificationCount(u2.user.id), 2);
    assert.equal(await getUserUnreadNotificationCount(u2.user.id, u1.user.workspaceId), 2);
    assert.equal(await getUserUnreadNotificationCount(u2.user.id, u2.user.workspaceId), 0);

    await markNotificationRead(u2.user.id, created[0].id, true);
    assert.equal(await getUserUnreadNotificationCount(u2.user.id), 1);
    const listed = await listUserNotifications(u2.user.id);
    assert.equal(listed.unreadCount, 1);

    await deleteCommentNotifications('cmt-2', 'bulk-proj-1');
    assert.equal(await getUserUnreadNotificationCount(u2.user.id), 0);
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    if (prevAllowSignup === undefined) delete process.env.HIDESIGN_ALLOW_SIGNUP;
    else process.env.HIDESIGN_ALLOW_SIGNUP = prevAllowSignup;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Multi-tab BroadcastChannel leader election & failover (fixes 6-tab HTTP/1.1 starvation)
// ---------------------------------------------------------------------------
test('notificationStreamCoordinator: 8 tabs share 1 EventSource, relay events to all tabs, failover on leader close, and isolate users', async () => {
  const buses = new Map<string, Set<MockChannel>>();
  class MockChannel implements NotificationStreamChannelLike {
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    closed = false;
    readonly name: string;
    constructor(name: string) {
      this.name = name;
      let set = buses.get(name);
      if (!set) {
        set = new Set();
        buses.set(name, set);
      }
      set.add(this);
    }
    postMessage(data: unknown) {
      if (this.closed) return;
      const peers = buses.get(this.name);
      if (!peers) return;
      const cloned = structuredClone(data);
      for (const peer of Array.from(peers)) {
        if (peer === this || peer.closed) continue;
        queueMicrotask(() => {
          if (!peer.closed) peer.onmessage?.({ data: cloned });
        });
      }
    }
    close() {
      this.closed = true;
      buses.get(this.name)?.delete(this);
    }
  }

  const activeSources = new Set<MockEs>();
  let totalCreatedSources = 0;
  class MockEs implements NotificationEventSourceLike {
    onmessage: ((ev: { data: string }) => void) | null = null;
    closed = false;
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      totalCreatedSources += 1;
      activeSources.add(this);
    }
    emit(raw: string) {
      if (!this.closed) this.onmessage?.({ data: raw });
    }
    close() {
      this.closed = true;
      activeSources.delete(this);
    }
  }

  const receivedByTab: string[][] = Array.from({ length: 8 }, () => []);
  const unsubs: Array<() => void> = [];

  try {
    // Open 8 tabs simultaneously for user-A (with deterministic tabIds so tab-0 wins split-brain cleanly)
    for (let i = 0; i < 8; i += 1) {
      unsubs.push(
        subscribeSharedNotificationStream({
          userId: 'user-A',
          tabId: `tab-${i}`,
          electionWaitMs: 30,
          heartbeatIntervalMs: 120,
          leaderTimeoutMs: 400,
          randomFn: () => i * 0.05,
          createChannel: (name) => new MockChannel(name),
          createEventSource: (url) => new MockEs(url),
          onMessage: (raw) => receivedByTab[i].push(raw),
        })
      );
    }

    // Wait for election & any split-brain resolution to converge
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      activeSources.size,
      1,
      `8 open tabs must share EXACTLY 1 live EventSource (actual: ${activeSources.size})`
    );

    // Emit 1 SSE event on the single leader -> all 8 tabs receive it!
    const leaderEs = Array.from(activeSources)[0];
    leaderEs.emit('{"type":"notification","id":"n-1"}');
    await new Promise((r) => setTimeout(r, 30));
    for (let i = 0; i < 8; i += 1) {
      assert.deepEqual(receivedByTab[i], ['{"type":"notification","id":"n-1"}']);
    }

    // Different user-B elects its own isolated leader
    const userBMsgs: string[] = [];
    const unsubB = subscribeSharedNotificationStream({
      userId: 'user-B',
      tabId: 'tab-b-0',
      electionWaitMs: 25,
      heartbeatIntervalMs: 120,
      leaderTimeoutMs: 400,
      randomFn: () => 0,
      createChannel: (name) => new MockChannel(name),
      createEventSource: (url) => new MockEs(url),
      onMessage: (raw) => userBMsgs.push(raw),
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(activeSources.size, 2, 'distinct userId must have its own isolated leader EventSource');
    assert.equal(userBMsgs.length, 0);
    unsubB();
    assert.equal(activeSources.size, 1);

    // Close tab-0 (the current leader) -> surviving tab automatically fails over and opens 1 new EventSource!
    unsubs[0]();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      activeSources.size,
      1,
      'after leader tab closes, surviving tabs must elect exactly 1 new leader'
    );
    const newLeaderEs = Array.from(activeSources)[0];
    assert.notEqual(newLeaderEs, leaderEs);
    newLeaderEs.emit('{"type":"notifications_sync","unreadCount":0}');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(receivedByTab[0].length, 1, 'closed tab-0 must not receive post-close events');
    for (let i = 1; i < 8; i += 1) {
      assert.equal(receivedByTab[i].length, 2, `surviving tab-${i} must receive relayed post-failover event`);
    }

    // Direct fallback when BroadcastChannel is unavailable
    const fallbackMsgs: string[] = [];
    let fallbackEs: MockEs | null = null;
    const unsubFallback = subscribeSharedNotificationStream({
      userId: 'user-fallback',
      createChannel: () => null,
      createEventSource: (url) => {
        fallbackEs = new MockEs(url);
        return fallbackEs;
      },
      onMessage: (raw) => fallbackMsgs.push(raw),
    });
    assert.ok(fallbackEs);
    (fallbackEs as MockEs).emit('{"type":"ready"}');
    assert.deepEqual(fallbackMsgs, ['{"type":"ready"}']);
    unsubFallback();
    assert.ok(totalCreatedSources >= 3);
  } finally {
    for (const u of unsubs) u();
    assert.equal(activeSources.size, 0, 'all EventSources must close cleanly on unsubscribe');
  }
});

// ---------------------------------------------------------------------------
// 7. Frontend performance contracts: reconnect jitter, off-stage buffering, rAF batching & Stage 3 GPU cursors
// ---------------------------------------------------------------------------
test('Frontend collab perf contracts: reconnect jitter, iframe tracking option, Stage 3 GPU cursor overlay & SSR parity', async () => {
  // 1. Reconnect jitter stays within ±25% of exponential backoff and varies across peers
  const low0 = computeReconnectDelayWithJitter(0, () => 0);
  const high0 = computeReconnectDelayWithJitter(0, () => 1);
  assert.ok(low0 >= 500 && low0 < high0 && high0 <= 900);
  const capHigh = computeReconnectDelayWithJitter(10, () => 1);
  assert.equal(capHigh, 15_000);

  // 2. injectHiDesignPreviewBridges defaults collabPointerTracking to true and supports explicit false
  const defaultHtml = injectHiDesignPreviewBridges('<html><body><p>Hi</p></body></html>');
  assert.ok(defaultHtml.includes('var collabPointerTrackingEnabled = true;'));
  const disabledHtml = injectHiDesignPreviewBridges('<html><body><p>Hi</p></body></html>', {
    collabPointerTracking: false,
  });
  assert.ok(disabledHtml.includes('var collabPointerTrackingEnabled = false;'));

  // 3. Static SSR fallback of PrototypeRemoteCursorsOverlay still renders peer name & attrs cleanly
  const proj = makeSampleProject();
  const peers: CollabPresencePeer[] = [
    {
      clientId: 'cli-proto',
      userId: 'u-proto',
      userName: 'GPU测试员',
      role: 'editor',
      color: computeCollaboratorColor('u-proto'),
      stage: 'prototype',
      screenFilePath: 'index.html',
      cursor: { kind: 'prototype', screenFilePath: 'index.html', xPct: 50, yPct: 40 },
      updatedAt: Date.now(),
    },
  ];
  const ssrHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      project: proj,
      stage: 'prototype',
      chatCollapsed: false,
      catalog: null,
      designMd: '',
      tokensCss: '',
      saving: false,
      agentBusy: false,
      openCritiqueCount: 0,
      onExpandChat: () => {},
      onChangeStage: () => {},
      onSelectTension: () => {},
      onSelectDesignSystem: () => {},
      onPreviewDesignSystem: () => {},
      onOpenCreateDesignSystem: () => {},
      onSelectWireframeTemplate: () => {},
      onSyncSketchFromIdea: async () => {},
      onSyncPrototypeFromIdea: async () => {},
      onSyncPrototypeFromSketch: async () => {},
      onDismissSketchDrift: () => {},
      onDismissPrototypeDrift: () => {},
      onGenerateWireframeSketch: async () => {},
      onSketchSceneChange: () => {},
      onSaveSketch: async () => {},
      onSelectScreenFile: () => {},
      onAddScreenFile: () => {},
      onRenameScreenFile: () => {},
      onDeleteScreenFile: () => {},
      onUpdateTweaks: () => {},
      onCommitManualEdit: () => {},
      onSubmitDrawAnnotation: async () => {},
      onCreateCanvasComment: async () => {},
      onResolveComment: async () => {},
      onDeleteComment: async () => {},
      onQuoteToChat: () => {},
      onDigestAllComments: () => {},
      onToggleCritique: () => {},
      onToggleVersions: () => {},
      onOpenShare: () => {},
      collabPeers: peers,
      collabTransport: 'ws',
    })
  );
  assert.ok(ssrHtml.includes('data-hidesign-prototype-cursors="true"'));
  assert.ok(ssrHtml.includes('GPU测试员'));

  // 4. Source invariants across OpenDesignApp, HiDesignSketchCanvas, ProjectRightWorkspace, NotificationBell
  const root = process.cwd();
  const [appSrc, sketchSrc, wsSrc, bellSrc, hookSrc] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/NotificationBell.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/lib/useProjectCollaboration.ts'), 'utf8'),
  ]);

  assert.match(appSrc, /pendingOffstageSketchOpsRef/);
  assert.match(appSrc, /batchFrame:\s*true/);
  assert.match(appSrc, /projectPatch/);
  assert.match(sketchSrc, /remoteOpsRafRef/);
  assert.match(sketchSrc, /if \(isSynced \|\| hasLaser \|\| hasSelection\)/);
  assert.match(wsSrc, /translate3d\(/);
  assert.match(wsSrc, /hasSamePrototypeScreenPeers/);
  assert.match(bellSrc, /subscribeSharedNotificationStream/);
  assert.match(bellSrc, /React\.memo/);
  assert.match(hookSrc, /sseInFlightPostsRef/);
  assert.match(hookSrc, /computeReconnectDelayWithJitter/);
});

// ---------------------------------------------------------------------------
// 8. Review regressions: ghost selection clearing, Stage 1 3-way compact merge,
//    WeakMap in-place mutation safety, dead-leader failover, deleted room eviction,
//    dead-peer presence pruning, make-before-break WS upgrade & background rAF fallback
// ---------------------------------------------------------------------------
test('Review regressions: ghost selection clear, Stage 1 productGraphMerged, WeakMap invalidation, dead-leader failover, deleted room eviction & source invariants', async () => {
  // 1. Ghost selection clearing after stage-aware cursor routing
  {
    const rt = getCollabRuntime();
    const wsId = `ws-rev-sel-${Date.now()}`;
    const projId = 'proj-rev-sel';
    const storeB = createCollabCursorStore();

    const leaveA = rt.joinRoom({
      clientId: 'cli-a',
      workspaceId: wsId,
      projectId: projId,
      userId: 'u-a',
      userName: 'Alice',
      role: 'owner',
      canWrite: true,
      stage: 'sketch',
      color: computeCollaboratorColor('u-a'),
      send: () => true,
    });
    const leaveB = rt.joinRoom({
      clientId: 'cli-b',
      workspaceId: wsId,
      projectId: projId,
      userId: 'u-b',
      userName: 'Bob',
      role: 'editor',
      canWrite: true,
      stage: 'sketch',
      color: computeCollaboratorColor('u-b'),
      send: (msg: Record<string, unknown>) => {
        if (msg.type === 'hello' || msg.type === 'presence_state') {
          storeB.syncPresencePeers((msg.peers as CollabPresencePeer[]) || []);
        } else if (msg.type === 'cursor') {
          storeB.applyCursorMessage(msg as Parameters<typeof storeB.applyCursorMessage>[0]);
        }
        return true;
      },
    });
    try {
      // Alice selects el-1 while Bob is on Stage 2
      rt.handleClientMessage(wsId, projId, 'cli-a', {
        type: 'cursor',
        cursor: { kind: 'sketch', x: 10, y: 20, tool: 'pointer', button: 'up' },
        selectedElementIds: { 'el-1': true },
      });
      assert.deepEqual(storeB.getSnapshot().get('cli-a')?.selectedElementIds, { 'el-1': true });

      // Bob switches to Stage 1 -> Alice deselects (filtered out for Bob) -> Bob returns to Stage 2
      rt.handleClientMessage(wsId, projId, 'cli-b', { type: 'presence', stage: 'idea' });
      rt.handleClientMessage(wsId, projId, 'cli-a', {
        type: 'cursor',
        cursor: { kind: 'sketch', x: 30, y: 40, tool: 'pointer', button: 'up' },
        selectedElementIds: {},
      });
      rt.handleClientMessage(wsId, projId, 'cli-b', { type: 'presence', stage: 'sketch' });
      assert.equal(
        storeB.getSnapshot().get('cli-a')?.selectedElementIds,
        undefined,
        'returning to Stage 2 must clear stale ghost selection from authoritative presence_state'
      );
    } finally {
      leaveB();
      leaveA();
    }
  }

  // 2. Concurrent Stage 1 productGraph 3-way merge reports productGraphMerged=true (solo save stays false)
  {
    const baseProj = makeSampleProject();
    let soloSummary: ApplyProjectPatchMergeSummary | null = null;
    const afterA = applyProjectPatch(
      baseProj,
      {
        productGraph: { ...baseProj.productGraph, brief: 'Brief updated by A' },
        baseProductGraph: baseProj.productGraph,
      },
      { onMergeSummary: (s) => { soloSummary = s; } }
    );
    assert.equal(Boolean(soloSummary?.productGraphMerged), false, 'solo edit must NOT flag productGraphMerged');

    let concurrentSummary: ApplyProjectPatchMergeSummary | null = null;
    const afterB = applyProjectPatch(
      afterA,
      {
        productGraph: {
          ...baseProj.productGraph,
          tweaks: { ...baseProj.productGraph.tweaks, darkMode: true, themePolarity: 'dark' },
        },
        baseProductGraph: baseProj.productGraph,
      },
      { onMergeSummary: (s) => { concurrentSummary = s; } }
    );
    assert.equal(afterB.productGraph.brief, 'Brief updated by A');
    assert.equal(afterB.productGraph.tweaks.darkMode, true);
    assert.equal(
      concurrentSummary?.productGraphMerged,
      true,
      'concurrent 3-way ProductGraph merge must set productGraphMerged=true so ?compact=1 returns merged project'
    );
  }

  // 3. stripHistoricalVersionContent WeakMap invalidates cleanly on in-place metadata or versions push
  {
    const proj = makeSampleProject({ name: 'Before Mutation' });
    const s1 = stripHistoricalVersionContent(proj);
    const s1Again = stripHistoricalVersionContent(proj);
    assert.equal(s1, s1Again);
    proj.name = 'After In-Place Rename';
    const s2 = stripHistoricalVersionContent(proj);
    assert.equal(s2.name, 'After In-Place Rename');
    assert.notEqual(s2, s1);
    proj.versions.push({
      id: 'v-3',
      projectId: proj.id,
      parentVersionId: 'v-2',
      branchName: 'main',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      label: 'v3',
      content: '<html>v3</html>',
      createdAt: new Date().toISOString(),
    });
    const s3 = stripHistoricalVersionContent(proj);
    assert.equal(s3.versions.length, 3);
    assert.equal(s3.versions[1].contentOmitted, true);
    assert.equal(s3.versions[2].contentOmitted, undefined);
  }

  // 4. Dead leader EventSource (readyState=2 CLOSED on error) resigns & fails over cleanly
  {
    const buses = new Map<string, Set<MockCh>>();
    class MockCh implements NotificationStreamChannelLike {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      closed = false;
      readonly name: string;
      constructor(name: string) {
        this.name = name;
        let set = buses.get(name);
        if (!set) {
          set = new Set();
          buses.set(name, set);
        }
        set.add(this);
      }
      postMessage(data: unknown) {
        if (this.closed) return;
        const cloned = structuredClone(data);
        for (const peer of Array.from(buses.get(this.name) || [])) {
          if (peer !== this && !peer.closed) {
            queueMicrotask(() => {
              if (!peer.closed) peer.onmessage?.({ data: cloned });
            });
          }
        }
      }
      close() {
        this.closed = true;
        buses.get(this.name)?.delete(this);
      }
    }
    const createdEs: MockFailEs[] = [];
    class MockFailEs implements NotificationEventSourceLike {
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      readyState = 1;
      closed = false;
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        createdEs.push(this);
      }
      emit(raw: string) {
        if (!this.closed) this.onmessage?.({ data: raw });
      }
      failClosed() {
        this.readyState = 2;
        this.onerror?.(new Error('HTTP 503'));
      }
      close() {
        this.closed = true;
        this.readyState = 2;
      }
    }
    const got1: string[] = [];
    const got2: string[] = [];
    const u1 = subscribeSharedNotificationStream({
      userId: 'u-dead-leader',
      tabId: 'tab-a',
      electionWaitMs: 25,
      heartbeatIntervalMs: 80,
      leaderTimeoutMs: 300,
      randomFn: () => 0,
      createChannel: (n) => new MockCh(n),
      createEventSource: (u) => new MockFailEs(u),
      onMessage: (raw) => got1.push(raw),
    });
    const u2 = subscribeSharedNotificationStream({
      userId: 'u-dead-leader',
      tabId: 'tab-b',
      electionWaitMs: 25,
      heartbeatIntervalMs: 80,
      leaderTimeoutMs: 300,
      randomFn: () => 0.4,
      createChannel: (n) => new MockCh(n),
      createEventSource: (u) => new MockFailEs(u),
      onMessage: (raw) => got2.push(raw),
    });
    try {
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(createdEs.length, 1);
      // Leader EventSource dies permanently -> must resign immediately & let tab-b take over!
      createdEs[0].failClosed();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(createdEs.length, 2, 'dead leader must resign so surviving tab opens a healthy EventSource');
      createdEs[1].emit('{"type":"notifications_sync","unreadCount":0}');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(got1.length, 1);
      assert.equal(got2.length, 1);
    } finally {
      u1();
      u2();
    }
  }

  // 5. publishProjectDeleted evicts room & closes peers (4004); dead-peer prune triggers broadcastPresence
  {
    const rt = getCollabRuntime();
    const wsId = `ws-rev-del-${Date.now()}`;
    const projId = 'proj-rev-del';
    const closedCodes: number[] = [];
    const aliveMsgs: Array<Record<string, unknown>> = [];
    let failDeadPeer = false;

    const leaveAlive = rt.joinRoom({
      clientId: 'cli-alive',
      workspaceId: wsId,
      projectId: projId,
      userId: 'u-1',
      userName: 'Alive',
      role: 'owner',
      canWrite: true,
      stage: 'sketch',
      color: computeCollaboratorColor('u-1'),
      send: (m: Record<string, unknown>) => {
        aliveMsgs.push(m);
        return true;
      },
      close: (code?: number) => {
        if (typeof code === 'number') closedCodes.push(code);
      },
    });
    const leaveDead = rt.joinRoom({
      clientId: 'cli-dead',
      workspaceId: wsId,
      projectId: projId,
      userId: 'u-2',
      userName: 'Dead',
      role: 'editor',
      canWrite: true,
      stage: 'sketch',
      color: computeCollaboratorColor('u-2'),
      send: () => !failDeadPeer,
    });

    try {
      aliveMsgs.length = 0;
      failDeadPeer = true;
      rt.broadcastToRoom(rt.makeRoomKey(wsId, projId), { type: 'comment_sync', projectId: projId, comments: [], updatedAt: '', ts: Date.now() });
      assert.ok(
        aliveMsgs.some(
          (m) => m.type === 'presence_state' && Array.isArray(m.peers) && m.peers.length === 0
        ),
        'pruning a dead peer in broadcastToRoom must immediately broadcast updated presence_state'
      );

      assert.equal(rt.isPeerJoined(wsId, projId, 'cli-alive', 'u-1'), true);
      publishCollabProjectDeleted({ workspaceId: wsId, projectId: projId, senderUserId: 'u-1' });
      assert.equal(rt.isPeerJoined(wsId, projId, 'cli-alive', 'u-1'), false, 'deleted project room must be evicted immediately');
      assert.deepEqual(closedCodes, [4004]);
    } finally {
      leaveDead();
      leaveAlive();
    }
  }

  // 6. Lock-free listProjects + source invariants for make-before-break WS upgrade, notifications sync & background rAF
  {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-rev-list-'));
    const prevDir = process.env.HIDESIGN_DATA_DIR;
    process.env.HIDESIGN_DATA_DIR = tmpDir;
    try {
      const p0 = await createNewProject('Concurrent List Test', 'brief', { workspaceId: 'ws-rev-list' });
      const listed = await listProjects('ws-rev-list');
      assert.equal(listed.length, 1);
      assert.equal(listed[0].id, p0.id);
    } finally {
      if (prevDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
      else process.env.HIDESIGN_DATA_DIR = prevDir;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    const root = process.cwd();
    const [hookSrc, sketchSrc, bellSrc, notifRouteSrc, coordSrc] = await Promise.all([
      fs.readFile(path.join(root, 'apps/web/src/lib/useProjectCollaboration.ts'), 'utf8'),
      fs.readFile(path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/src/components/od/NotificationBell.tsx'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/app/api/notifications/route.ts'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/src/lib/notificationStreamCoordinator.ts'), 'utf8'),
    ]);
    assert.match(hookSrc, /upgradeFromSse/);
    assert.match(hookSrc, /pendingUpgradeWs/);
    assert.match(hookSrc, /ev\.code === 4004/);
    assert.match(sketchSrc, /visibilityState === 'hidden'/);
    assert.match(sketchSrc, /visibilitychange/);
    assert.match(bellSrc, /openRef\.current \|\| typeof msg\.unreadCount !== 'number'/);
    assert.match(notifRouteSrc, /publishRealtimeUserNotificationsSync/);
    assert.match(coordSrc, /pageshow/);
    assert.doesNotMatch(coordSrc, /addEventListener\('beforeunload'/);
  }
});

test('Workspace-scoped SSE stream re-subscription on workspace switch & English system workspace name localization', async () => {
  const hubs = new Map<string, Set<MockWsChannel>>();
  class MockWsChannel implements NotificationStreamChannelLike {
    readonly name: string;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    closed = false;
    constructor(name: string) {
      this.name = name;
      let set = hubs.get(name);
      if (!set) {
        set = new Set();
        hubs.set(name, set);
      }
      set.add(this);
    }
    postMessage(message: unknown) {
      if (this.closed) return;
      const peers = hubs.get(this.name);
      if (!peers) return;
      for (const p of peers) {
        if (p === this || p.closed) continue;
        queueMicrotask(() => {
          if (!p.closed) p.onmessage?.({ data: message });
        });
      }
    }
    close() {
      this.closed = true;
      hubs.get(this.name)?.delete(this);
    }
  }

  const activeSources = new Set<MockWsEs>();
  class MockWsEs implements NotificationEventSourceLike {
    readonly url: string;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    readyState = 1;
    closed = false;
    constructor(url: string) {
      this.url = url;
      activeSources.add(this);
    }
    emit(rawData: string) {
      if (!this.closed) this.onmessage?.({ data: rawData });
    }
    close() {
      this.closed = true;
      this.readyState = 2;
      activeSources.delete(this);
    }
  }

  const personalEvents: string[] = [];
  const teamEventsTab1: string[] = [];
  const teamEventsTab2: string[] = [];

  // 1. User opens tab in personal workspace -> connects to ?ws=ws-personal
  const unsubPersonal = subscribeSharedNotificationStream({
    userId: 'user-switch',
    workspaceId: 'ws-personal',
    tabId: 'tab-0',
    electionWaitMs: 20,
    heartbeatIntervalMs: 120,
    leaderTimeoutMs: 400,
    randomFn: () => 0,
    createChannel: (name) => new MockWsChannel(name),
    createEventSource: (url) => new MockWsEs(url),
    onMessage: (raw) => personalEvents.push(raw),
  });

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(activeSources.size, 1);
  assert.equal(Array.from(activeSources)[0]!.url, '/api/notifications/stream?ws=ws-personal');

  // 2. Switching workspace tears down ws-personal stream and immediately opens ?ws=ws-team
  unsubPersonal();
  assert.equal(activeSources.size, 0, 'switching workspace must immediately close old workspace SSE stream');

  const unsubTeam1 = subscribeSharedNotificationStream({
    userId: 'user-switch',
    workspaceId: 'ws-team',
    tabId: 'tab-0',
    electionWaitMs: 20,
    heartbeatIntervalMs: 120,
    leaderTimeoutMs: 400,
    randomFn: () => 0,
    createChannel: (name) => new MockWsChannel(name),
    createEventSource: (url) => new MockWsEs(url),
    onMessage: (raw) => teamEventsTab1.push(raw),
  });
  const unsubTeam2 = subscribeSharedNotificationStream({
    userId: 'user-switch',
    workspaceId: 'ws-team',
    tabId: 'tab-1',
    electionWaitMs: 20,
    heartbeatIntervalMs: 120,
    leaderTimeoutMs: 400,
    randomFn: () => 0.1,
    createChannel: (name) => new MockWsChannel(name),
    createEventSource: (url) => new MockWsEs(url),
    onMessage: (raw) => teamEventsTab2.push(raw),
  });

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(activeSources.size, 1, 'two tabs on the same switched workspace must share 1 EventSource');
  const teamLeader = Array.from(activeSources)[0]!;
  assert.equal(teamLeader.url, '/api/notifications/stream?ws=ws-team');

  teamLeader.emit('{"type":"workspace_resources_updated","workspaceId":"ws-team"}');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(teamEventsTab1.length, 1);
  assert.equal(teamEventsTab2.length, 1);

  unsubTeam1();
  unsubTeam2();

  // 3. Verify NotificationBell, stream route, and OpenDesignApp wiring
  const root = process.cwd();
  const [bellSrc, streamRouteSrc, appSrc] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/src/components/od/NotificationBell.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/app/api/notifications/stream/route.ts'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
  ]);
  assert.match(bellSrc, /workspaceId:\s*currentWorkspaceId/);
  assert.match(bellSrc, /\[enabled,\s*userId,\s*currentWorkspaceId,\s*fetchNotifications\]/);
  assert.match(bellSrc, /formatSystemWorkspaceDisplayName\(ntf\.workspaceName,\s*locale\)/);
  assert.match(streamRouteSrc, /listUserWorkspaces\(user\)/);
  assert.match(appSrc, /homeSection === 'resources'[\s\S]{0,120}refreshWorkspaceResources/);

  // 4. Verify English localization of system-generated `<Name> 的空间` across workspace notices
  assert.equal(
    translateUiText('已登录「Alex Tester 的空间」', 'en'),
    'Signed in as "Alex Tester\'s Workspace"'
  );
  assert.equal(
    translateUiText('已切换至空间「Alex Tester 的空间」', 'en'),
    'Switched to workspace "Alex Tester\'s Workspace"'
  );
  assert.equal(
    translateUiText('已加入并切换至空间「Alex Tester 的空间」', 'en'),
    'Joined "Alex Tester\'s Workspace"'
  );
  assert.equal(
    translateUiText('已退出空间「Alex Tester 的空间」', 'en'),
    'Left workspace "Alex Tester\'s Workspace"'
  );
  assert.equal(
    translateUiText('已永久删除空间「Alex Tester 的空间」', 'en'),
    'Deleted workspace "Alex Tester\'s Workspace"'
  );
  assert.equal(
    translateUiText('已切换至空间「砚山设计组」', 'en'),
    'Switched to workspace "砚山设计组"',
    'user-named workspaces must remain verbatim'
  );
});

test('Non-accounts (none & unlocked password) workspace SSE parity, inspect_resource unspecified localization, and canvas comment elementLabel bilingual parity', async () => {
  // 1. Empty inspect_resource target localization in English
  assert.equal(
    translateUiText('查看设计资源详情（未指定）', 'en'),
    'Inspected design resource (unspecified)'
  );
  assert.equal(
    translateUiText('查看设计资源详情（res://icon-pack/shop）', 'en'),
    'Inspected design resource (res://icon-pack/shop)'
  );

  // 2. System comment elementLabel bilingual localization without mangling custom element labels
  assert.equal(formatCommentElementLabel('画布元素', 'en'), 'Element');
  assert.equal(formatCommentElementLabel('整体页面', 'en'), 'Whole Screen');
  assert.equal(formatCommentElementLabel('Element', 'zh'), '画布元素');
  assert.equal(formatCommentElementLabel('Whole Screen', 'zh'), '整体页面');
  assert.equal(formatCommentElementLabel('button.cta-order', 'en'), 'button.cta-order');

  // 3. Verify GET /api/notifications/stream supports `none` mode, blocks locked `password` mode with 401, and POST /api/projects/[id]/comments respects English default elementLabel
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-nonacc-sse-test-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const prevPw = process.env.HIDESIGN_ACCESS_PASSWORD;
  try {
    process.env.HIDESIGN_DATA_DIR = tmpDir;
    process.env.HIDESIGN_AUTH_MODE = 'none';

    const { GET: getStreamRoute } = await import(
      '../apps/web/app/api/notifications/stream/route'
    );
    const { POST: postCommentRoute } = await import(
      '../apps/web/app/api/projects/[id]/comments/route'
    );

    const ac = new AbortController();
    const noneStreamResp = await getStreamRoute(
      new Request('http://127.0.0.1:3000/api/notifications/stream?ws=ws-demo', {
        signal: ac.signal,
      })
    );
    assert.equal(noneStreamResp.status, 200, 'none mode must open SSE stream for live /resources & /api/mcp pushes');
    ac.abort();

    const proj = await createNewProject('EN Pin Check', 'Test', { workspaceId: 'ws-demo' });
    const cmtResp = await postCommentRoute(
      new Request(`http://127.0.0.1:3000/api/projects/${proj.id}/comments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-HiDesign-Locale': 'en',
        },
        body: JSON.stringify({
          filePath: 'index.html',
          body: 'Please tighten card padding here',
        }),
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    assert.equal(cmtResp.status, 201);
    const cmtJson = (await cmtResp.json()) as { project: ProjectRecord };
    assert.equal(cmtJson.project.comments[0]?.elementLabel, 'Element');

    process.env.HIDESIGN_AUTH_MODE = 'password';
    process.env.HIDESIGN_ACCESS_PASSWORD = 'test-secret-password';
    const lockedStreamResp = await getStreamRoute(
      new Request('http://127.0.0.1:3000/api/notifications/stream?ws=ws-demo')
    );
    assert.equal(lockedStreamResp.status, 401, 'locked password mode must reject unauthenticated SSE stream');
  } finally {
    await flushPendingProjectStoreWrites();
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    if (prevPw === undefined) delete process.env.HIDESIGN_ACCESS_PASSWORD;
    else process.env.HIDESIGN_ACCESS_PASSWORD = prevPw;
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
