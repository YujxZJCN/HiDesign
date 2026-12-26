import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  applyProjectPatch,
  computeCollaboratorColor,
  computeProjectPatch,
  diffSketchElementsForBroadcast,
  extractMentionTokens,
  mergeProductGraphThreeWay,
  mergeSketchElementsCrdt,
  mergeSketchSceneJsonCrdt,
  parseCommentTextSegments,
  pickWinningSketchElement,
  resolveMentionedMembers,
  threeWayMergeText,
  type ApplyProjectPatchMergeSummary,
  type AuthCapabilities,
  type AuthUser,
  type CollabPresencePeer,
  type NotificationRecord,
  type ProjectRecord,
  type SketchCrdtElement,
  type WorkspaceMemberInfo,
} from '../packages/shared/src/index.ts';
import {
  clearRevokedSessionsForTests,
  SESSION_COOKIE_NAME,
} from '../packages/db/src/auth.ts';
import {
  getMailerCapabilities,
  readLocalMailOutbox,
  sendMail,
  sendPasswordResetEmail,
} from '../packages/db/src/mailer.ts';
import { resetRateLimitStoreForTests } from '../packages/agent-core/src/index.ts';
import {
  computeWebSocketAcceptKey,
  encodeCloseFrame,
  encodePingFrame,
  encodeTextFrame,
  upgradeHttpToWebSocket,
  WebSocketFrameDecoder,
} from '../apps/web/src/lib/wsCodec.mjs';
import { getCollabRuntime } from '../apps/web/src/lib/collabRuntime.mjs';
import { sanitizePublicProject } from '../apps/web/src/lib/publicShare.ts';
import { POST as authRegisterPost } from '../apps/web/app/api/auth/register/route.ts';
import { POST as authLoginPost } from '../apps/web/app/api/auth/login/route.ts';
import { GET as authMeGet } from '../apps/web/app/api/auth/me/route.ts';
import { POST as forgotPasswordPost } from '../apps/web/app/api/auth/forgot-password/route.ts';
import {
  GET as resetPasswordGet,
  POST as resetPasswordPost,
} from '../apps/web/app/api/auth/reset-password/route.ts';
import { DELETE as deleteAccountRoute } from '../apps/web/app/api/auth/account/route.ts';
import { POST as workspacesPost } from '../apps/web/app/api/workspaces/route.ts';
import { DELETE as workspaceDeleteRoute } from '../apps/web/app/api/workspaces/[id]/route.ts';
import { POST as workspaceSwitchPost } from '../apps/web/app/api/workspaces/[id]/switch/route.ts';
import { POST as membersPost } from '../apps/web/app/api/workspaces/[id]/members/route.ts';
import {
  DELETE as memberDeleteRoute,
  PATCH as memberRolePatch,
} from '../apps/web/app/api/workspaces/[id]/members/[userId]/route.ts';
import {
  GET as projectsGet,
  POST as projectsPost,
} from '../apps/web/app/api/projects/route.ts';
import {
  POST as projectActionPost,
  PUT as projectPut,
} from '../apps/web/app/api/projects/[id]/route.ts';
import { POST as commentsPost } from '../apps/web/app/api/projects/[id]/comments/route.ts';
import { POST as shareCommentPost } from '../apps/web/app/api/share/[slug]/route.ts';
import {
  DELETE as notificationsDelete,
  GET as notificationsGet,
  PATCH as notificationsPatch,
} from '../apps/web/app/api/notifications/route.ts';
import { POST as collabTicketPost } from '../apps/web/app/api/collab/ticket/route.ts';
import { POST as collabSyncPost } from '../apps/web/app/api/collab/projects/[id]/sync/route.ts';
import { AuthModal } from '../apps/web/src/components/StudioModals.tsx';
import { WorkspaceChrome } from '../apps/web/src/components/od/WorkspaceChrome.tsx';
import { NotificationBell } from '../apps/web/src/components/od/NotificationBell.tsx';
import {
  CommentBodyWithMentions,
  MentionTextarea,
} from '../apps/web/src/components/od/MentionTextarea.tsx';
import { ProjectRightWorkspace } from '../apps/web/src/components/od/ProjectRightWorkspace.tsx';

const MANAGED_ENV_KEYS = [
  'HIDESIGN_DATA_DIR',
  'HIDESIGN_AUTH_MODE',
  'HIDESIGN_REQUIRE_AUTH',
  'HIDESIGN_ACCESS_PASSWORD',
  'HIDESIGN_ALLOW_SIGNUP',
  'HIDESIGN_INVITE_CODE',
  'HIDESIGN_SHARED_WORKSPACE',
  'HIDESIGN_APP_URL',
  'HIDESIGN_EMAIL_FROM',
  'HIDESIGN_EMAIL_NOTIFICATIONS',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'RESEND_API_KEY',
  'HIDESIGN_AUTH_RATE_LIMIT_PER_MIN',
  'HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN',
  'DATABASE_URL',
  'NODE_ENV',
] as const;

async function withIsolatedEnv<T>(
  overrides: Partial<Record<(typeof MANAGED_ENV_KEYS)[number], string | undefined>>,
  fn: (tmpDir: string) => Promise<T>
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of MANAGED_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-collab-test-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  clearRevokedSessionsForTests();
  resetRateLimitStoreForTests();
  try {
    return await fn(tmpDir);
  } finally {
    for (const key of MANAGED_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    clearRevokedSessionsForTests();
    resetRateLimitStoreForTests();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function makeReq(
  url: string,
  opts?: { method?: string; cookie?: string; body?: unknown; headers?: Record<string, string> }
): Request {
  const headers: Record<string, string> = { ...(opts?.headers || {}) };
  if (opts?.cookie) headers.cookie = opts.cookie;
  if (opts?.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(url, {
    method: opts?.method || (opts?.body !== undefined ? 'POST' : 'GET'),
    headers,
    ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  const m = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  assert.ok(m, `Expected ${SESSION_COOKIE_NAME} cookie in Set-Cookie header: ${setCookie}`);
  return `${SESSION_COOKIE_NAME}=${m[1]}`;
}

function makeBaseProject(overrides?: Partial<ProjectRecord>): ProjectRecord {
  const now = new Date().toISOString();
  return {
    id: 'proj-collab-1',
    workspaceId: 'ws-1',
    name: 'Realtime Test Project',
    slug: 'realtime-test',
    activeStage: 'prototype',
    productGraph: {
      brief: 'Initial brief',
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-greybox',
      tensionCards: [
        { id: 't-1', title: 'Direction A', subtitle: 'Sub A', description: 'Desc A', accent: '#111' },
      ],
      activeTensionId: 't-1',
      genuiSurfaces: [
        {
          id: 'surf-scope',
          title: '首版范围',
          kind: 'scope_checklist',
          options: [
            { id: 'opt-1', label: '登录注册', description: '账号登录', tag: '核心' },
            { id: 'opt-2', label: '报表看板', description: '数据统计', tag: '核心' },
          ],
          resolvedValue: ['opt-1'],
        },
      ],
      screens: [
        {
          id: 'scr-1',
          code: '01',
          title: '首页',
          route: '/',
          filePath: 'index.html',
          purpose: '主页面',
        },
      ],
      tweaks: {
        accentColor: '#d97757',
        radiusPx: 10,
        densityScale: 1,
        fontMood: 'sans',
        darkMode: false,
      },
    },
    sketchSceneJson: JSON.stringify({
      type: 'excalidraw',
      version: 2,
      source: 'hidesign',
      elements: [],
      appState: { viewBackgroundColor: '#ffffff' },
    }),
    activeScreenFilePath: 'index.html',
    files: {
      'index.html': [
        '<!doctype html>',
        '<html>',
        '<head><title>首页</title></head>',
        '<body>',
        '  <header>原始顶部标题</header>',
        '  <main>',
        '    <section id="hero">核心介绍区域</section>',
        '    <section id="metrics">数据指标模块</section>',
        '  </main>',
        '  <footer>原始页脚版权</footer>',
        '</body>',
        '</html>',
      ].join('\n'),
    },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    shareSlug: 'share-test-slug',
    shareEnabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeMaskedClientFrame(opcode: number, payload: Buffer | string, fin = true): Buffer {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 1) {
    masked[i] = data[i] ^ mask[i % 4];
  }
  let header: Buffer;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (data.length < 126) {
    header = Buffer.from([b0, 0x80 | data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = b0;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = b0;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, mask, masked]);
}

// ---------------------------------------------------------------------------
// 1. Sketch CRDT Join-Semilattice & Excalidraw Parity
// ---------------------------------------------------------------------------
test('Sketch CRDT merge satisfies semilattice laws, Excalidraw versionNonce tie-break, tombstones, and applyProjectPatch modes', () => {
  const mkEl = (
    id: string,
    version: number,
    versionNonce: number,
    extra: Partial<SketchCrdtElement> = {}
  ): SketchCrdtElement => ({
    id,
    type: 'rectangle',
    x: 10,
    y: 20,
    width: 100,
    height: 60,
    version,
    versionNonce,
    updated: 1000,
    isDeleted: false,
    ...extra,
  });

  // Higher version wins; equal version -> LOWER versionNonce wins (exact Excalidraw reconcileElements rule)
  const v1 = mkEl('box-1', 1, 500, { x: 10 });
  const v2 = mkEl('box-1', 2, 999, { x: 80 });
  assert.equal(pickWinningSketchElement(v1, v2).x, 80);
  assert.equal(pickWinningSketchElement(v2, v1).x, 80);

  const tieLowNonce = mkEl('box-1', 3, 100, { x: 120 });
  const tieHighNonce = mkEl('box-1', 3, 900, { x: 300 });
  assert.equal(pickWinningSketchElement(tieLowNonce, tieHighNonce).x, 120);
  assert.equal(pickWinningSketchElement(tieHighNonce, tieLowNonce).x, 120);

  // Commutativity, associativity, and idempotence on concurrent drags + additions + deletions
  const userA = [
    mkEl('shared-1', 2, 200, { x: 150 }), // dragged by A
    mkEl('only-a', 1, 111, { x: 20 }),
    mkEl('deleted-by-b', 1, 50, { isDeleted: false }),
  ];
  const userB = [
    mkEl('shared-1', 2, 400, { x: 260 }), // dragged concurrently by B (higher nonce -> A wins deterministically)
    mkEl('only-b', 1, 222, { x: 400 }),
    mkEl('deleted-by-b', 2, 75, { isDeleted: true }), // deleted by B with higher version
  ];
  const userC = [
    mkEl('only-c', 1, 333, { x: 600 }),
    mkEl('deleted-by-b', 3, 88, { isDeleted: false }), // undone by C with even higher version
  ];

  const ab = mergeSketchElementsCrdt(userA, userB);
  const ba = mergeSketchElementsCrdt(userB, userA);
  const byId = (arr: SketchCrdtElement[]) => Object.fromEntries(arr.map((e) => [e.id, e]));
  assert.deepEqual(byId(ab), byId(ba), 'CRDT merge must be commutative');

  const abMap = byId(ab);
  assert.equal(abMap['shared-1'].x, 150, 'Lower versionNonce wins tie');
  assert.ok(abMap['only-a'] && abMap['only-b'], 'Disjoint additions both survive');
  assert.equal(abMap['deleted-by-b'].isDeleted, true, 'Higher-version tombstone beats stale live element');

  // Idempotence
  assert.deepEqual(byId(mergeSketchElementsCrdt(ab, ab)), byId(ab), 'CRDT merge must be idempotent');

  // Associativity
  const ab_c = mergeSketchElementsCrdt(ab, userC);
  const a_bc = mergeSketchElementsCrdt(userA, mergeSketchElementsCrdt(userB, userC));
  assert.deepEqual(byId(ab_c), byId(a_bc), 'CRDT merge must be associative');
  assert.equal(byId(ab_c)['deleted-by-b'].isDeleted, false, 'Version 3 undo revives version 2 tombstone');

  // Diff for broadcast only sends changed elements
  const diff = diffSketchElementsForBroadcast(
    [mkEl('only-a', 1, 111)],
    [mkEl('only-a', 1, 111), mkEl('only-b', 1, 222)]
  );
  assert.equal(diff.length, 1);
  assert.equal(diff[0].id, 'only-b');

  // applyProjectPatch: CRDT merges concurrent sketch saves by default, replaces cleanly on replaceSketchScene=true
  const serverProj = makeBaseProject({
    sketchSceneJson: JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [mkEl('peer-rect', 1, 10, { x: 50 })],
      appState: { viewBackgroundColor: '#ffffff' },
    }),
  });
  let summary: ApplyProjectPatchMergeSummary | null = null;
  const mergedProj = applyProjectPatch(
    serverProj,
    {
      sketchSceneJson: JSON.stringify({
        type: 'excalidraw',
        version: 2,
        elements: [mkEl('my-rect', 1, 20, { x: 250 })],
        appState: { viewBackgroundColor: '#ffffff' },
      }),
    },
    {
      onMergeSummary: (s) => {
        summary = s;
      },
    }
  );
  const mergedEls = JSON.parse(mergedProj.sketchSceneJson).elements as SketchCrdtElement[];
  assert.equal(mergedEls.length, 2, 'Concurrent sketch saves must merge via CRDT without overwriting');
  assert.equal(summary?.sketchCrdtMerged, true);

  const clearedProj = applyProjectPatch(serverProj, {
    sketchSceneJson: JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [],
      appState: { viewBackgroundColor: '#ffffff' },
    }),
    replaceSketchScene: true,
  });
  const clearedEls = JSON.parse(clearedProj.sketchSceneJson).elements as SketchCrdtElement[];
  assert.equal(clearedEls.length, 0, 'Explicit replaceSketchScene=true clears canvas cleanly');

  // Deterministic collaborator color palette
  assert.deepEqual(computeCollaboratorColor('user-alice'), computeCollaboratorColor('user-alice'));
});

// ---------------------------------------------------------------------------
// 2. Three-Way HTML & ProductGraph Concurrent Merge
// ---------------------------------------------------------------------------
test('Three-way HTML merge preserves disjoint edits, protects overlapping conflicts with auto-backup, and merges Stage 1 ProductGraph', () => {
  const base = makeBaseProject();
  const baseHtml = base.files['index.html'];

  // User A edits header, User B edits footer concurrently from the same base
  const htmlA = baseHtml.replace('原始顶部标题', '用户A更新的导航栏');
  const htmlB = baseHtml.replace('原始页脚版权', '用户B更新的版权声明');

  const pureMerge = threeWayMergeText(baseHtml, htmlA, htmlB);
  assert.equal(pureMerge.hasConflict, false);
  assert.equal(pureMerge.combinedBothSides, true);
  assert.ok(pureMerge.merged.includes('用户A更新的导航栏'));
  assert.ok(pureMerge.merged.includes('用户B更新的版权声明'));

  // Apply via computeProjectPatch + applyProjectPatch (as real client PUT does)
  const serverAfterA = applyProjectPatch(
    base,
    computeProjectPatch(base, {
      ...base,
      files: { 'index.html': htmlA },
    })
  );
  const clientBNext: ProjectRecord = {
    ...base,
    files: { 'index.html': htmlB },
    versions: [
      {
        id: 'ver-b-1',
        projectId: base.id,
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: '用户B保存页脚',
        content: htmlB,
        createdAt: new Date().toISOString(),
      },
    ],
  };
  let summaryDisjoint: ApplyProjectPatchMergeSummary | null = null;
  const savedBoth = applyProjectPatch(
    serverAfterA,
    computeProjectPatch(base, clientBNext),
    {
      onMergeSummary: (s) => {
        summaryDisjoint = s;
      },
    }
  );
  assert.deepEqual(summaryDisjoint?.mergedFiles, ['index.html']);
  assert.deepEqual(summaryDisjoint?.conflictFiles, []);
  assert.ok(savedBoth.files['index.html'].includes('用户A更新的导航栏'));
  assert.ok(savedBoth.files['index.html'].includes('用户B更新的版权声明'));
  // Newly created snapshot version is also synced to the 3-way merged HTML!
  const verB = savedBoth.versions.find((v) => v.id === 'ver-b-1');
  assert.ok(verB?.content.includes('用户A更新的导航栏') && verB?.content.includes('用户B更新的版权声明'));

  // Overlapping conflict on exact same line: no broken conflict markers in HTML + auto-backup version created
  const conflictHtmlA = baseHtml.replace('核心介绍区域', '用户A的核心介绍');
  const conflictHtmlB = baseHtml.replace('核心介绍区域', '用户B的核心介绍');
  const serverConflictA = applyProjectPatch(
    base,
    computeProjectPatch(base, { ...base, files: { 'index.html': conflictHtmlA } })
  );
  let summaryConflict: ApplyProjectPatchMergeSummary | null = null;
  const savedConflict = applyProjectPatch(
    serverConflictA,
    computeProjectPatch(base, { ...base, files: { 'index.html': conflictHtmlB } }),
    {
      onMergeSummary: (s) => {
        summaryConflict = s;
      },
    }
  );
  assert.deepEqual(summaryConflict?.conflictFiles, ['index.html']);
  assert.ok(!savedConflict.files['index.html'].includes('<<<<<<<'), 'HTML must never contain raw git conflict markers');
  assert.ok(savedConflict.files['index.html'].includes('用户B的核心介绍'));
  const backupVer = savedConflict.versions.find(
    (v) => v.label.includes('并发编辑自动备份') && v.content.includes('用户A的核心介绍')
  );
  assert.ok(backupVer, 'Superseded server HTML must be archived into Version History on overlapping conflict');

  // Stage 1 ProductGraph 3-way merge: User A changes brief + tweaks.accentColor; User B changes designSystemSlug + scope checklist
  const serverGraphA = applyProjectPatch(
    base,
    computeProjectPatch(base, {
      ...base,
      productGraph: {
        ...base.productGraph,
        brief: '用户A修订的简报',
        tweaks: { ...base.productGraph.tweaks, accentColor: '#2563eb' },
      },
    })
  );
  const clientGraphBNext: ProjectRecord = {
    ...base,
    productGraph: {
      ...base.productGraph,
      designSystemSlug: 'linear',
      genuiSurfaces: [
        {
          ...base.productGraph.genuiSurfaces[0],
          resolvedValue: ['opt-1', 'opt-2'],
        },
      ],
    },
  };
  const savedGraphBoth = applyProjectPatch(
    serverGraphA,
    computeProjectPatch(base, clientGraphBNext)
  );
  assert.equal(savedGraphBoth.productGraph.brief, '用户A修订的简报');
  assert.equal(savedGraphBoth.productGraph.tweaks.accentColor, '#2563eb');
  assert.equal(savedGraphBoth.productGraph.designSystemSlug, 'linear');
  assert.deepEqual(savedGraphBoth.productGraph.genuiSurfaces[0].resolvedValue, ['opt-1', 'opt-2']);

  // Direct mergeProductGraphThreeWay helper check
  const directMerged = mergeProductGraphThreeWay(
    base.productGraph,
    serverGraphA.productGraph,
    clientGraphBNext.productGraph
  );
  assert.equal(directMerged.brief, '用户A修订的简报');
  assert.equal(directMerged.designSystemSlug, 'linear');
});

// ---------------------------------------------------------------------------
// 3. RFC 6455 WebSocket Codec & Real-Time CollabRuntime (Loopback TCP + RBAC)
// ---------------------------------------------------------------------------
test('RFC 6455 WebSocket codec and CollabRuntime support real-time presence, cursors, CRDT sketch sync, viewer RBAC block, and revocation', async () => {
  // RFC 6455 official test vector
  assert.equal(
    computeWebSocketAcceptKey('dGhlIHNhbXBsZSBub25jZQ=='),
    's3pPLMBiTxaQ9kYGzzhZRbK+xOo='
  );

  // Streaming decoder: fragmented masked text + interleaved ping + extended 16-bit payload + oversized reject
  const decoder = new WebSocketFrameDecoder({ maxPayloadBytes: 4096 });
  const frag1 = makeMaskedClientFrame(0x1, 'hello ', false);
  const ping = makeMaskedClientFrame(0x9, 'hb', true);
  const frag2 = makeMaskedClientFrame(0x0, 'world!', true);
  const combined = Buffer.concat([frag1, ping, frag2]);
  const parsed: Array<{ opcode: number; payload: Buffer }> = [];
  // Feed byte-by-byte to stress streaming boundary reassembly
  for (let i = 0; i < combined.length; i += 1) {
    parsed.push(...decoder.push(combined.subarray(i, i + 1)));
  }
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].opcode, 0x9);
  assert.equal(parsed[0].payload.toString('utf8'), 'hb');
  assert.equal(parsed[1].opcode, 0x1);
  assert.equal(parsed[1].payload.toString('utf8'), 'hello world!');

  // Extended 16-bit payload (300 bytes)
  const bigStr = 'x'.repeat(300);
  const bigRes = decoder.push(makeMaskedClientFrame(0x1, bigStr, true));
  assert.equal(bigRes.length, 1);
  assert.equal(bigRes[0].payload.toString('utf8'), bigStr);

  // Oversized payload throws closeCode=1009
  const smallCapDecoder = new WebSocketFrameDecoder({ maxPayloadBytes: 16 });
  assert.throws(
    () => smallCapDecoder.push(makeMaskedClientFrame(0x1, 'a'.repeat(32), true)),
    (err: unknown) => (err as { closeCode?: number })?.closeCode === 1009
  );

  // Real loopback TCP WebSocket upgrade test with CollabRuntime
  const rt = getCollabRuntime();
  const wsId = `ws-rt-${Date.now()}`;
  const projectId = 'proj-rt-1';

  // Signed ticket verification + tamper rejection
  const ownerTicket = rt.signTicket({
    userId: 'u-owner',
    userName: 'Owner',
    workspaceId: wsId,
    projectId,
    role: 'owner',
    canWrite: true,
    exp: Date.now() + 60_000,
  });
  const editorTicket = rt.signTicket({
    userId: 'u-editor',
    userName: 'Editor',
    workspaceId: wsId,
    projectId,
    role: 'editor',
    canWrite: true,
    exp: Date.now() + 60_000,
  });
  const viewerTicket = rt.signTicket({
    userId: 'u-viewer',
    userName: 'Viewer',
    workspaceId: wsId,
    projectId,
    role: 'viewer',
    canWrite: false,
    exp: Date.now() + 60_000,
  });
  assert.ok(rt.verifyTicket(ownerTicket));
  assert.equal(rt.verifyTicket(ownerTicket + 'tamper'), null, 'Tampered ticket must be rejected');
  const expiredTicket = rt.signTicket({
    userId: 'u-exp',
    workspaceId: wsId,
    projectId,
    exp: Date.now() - 1000,
  });
  assert.equal(rt.verifyTicket(expiredTicket), null, 'Expired ticket must be rejected');

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const token = url.searchParams.get('ticket') || '';
    const clientId = url.searchParams.get('clientId') || 'cli';
    const claims = rt.verifyTicket(token);
    if (!claims) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const ws = upgradeHttpToWebSocket(req, socket, head);
    if (!ws) return;
    const leave = rt.joinRoom({
      workspaceId: String(claims.workspaceId),
      projectId: String(claims.projectId),
      clientId,
      userId: String(claims.userId),
      userName: String(claims.userName),
      role: String(claims.role),
      canWrite: Boolean(claims.canWrite),
      stage: 'sketch',
      send: (msg: unknown) => ws.sendJson(msg),
      close: (code?: number, reason?: string) => ws.close(code, reason),
    });
    ws.onMessage((raw: string) => {
      try {
        rt.handleClientMessage(
          String(claims.workspaceId),
          String(claims.projectId),
          clientId,
          JSON.parse(raw)
        );
      } catch {
        // ignore
      }
    });
    ws.onClose(() => leave());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;

  // Use native Node 25 WebSocket client to connect 3 real sockets!
  const openedSockets: WebSocket[] = [];
  const connectWs = (ticket: string, clientId: string) =>
    new Promise<{ ws: WebSocket; msgs: Record<string, unknown>[]; closed: Promise<CloseEvent> }>(
      (resolve, reject) => {
        const msgs: Record<string, unknown>[] = [];
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/api/collab/ws?ticket=${encodeURIComponent(ticket)}&clientId=${encodeURIComponent(clientId)}`
        );
        openedSockets.push(ws);
        let resolveClose!: (ev: CloseEvent) => void;
        const closed = new Promise<CloseEvent>((r) => {
          resolveClose = r;
        });
        ws.addEventListener('message', (ev) => {
          msgs.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
        });
        ws.addEventListener('close', (ev) => resolveClose(ev));
        ws.addEventListener('open', () => resolve({ ws, msgs, closed }), { once: true });
        ws.addEventListener('error', (err) => reject(err), { once: true });
      }
    );

  const waitForMsg = async (
    msgs: Record<string, unknown>[],
    pred: (m: Record<string, unknown>) => boolean,
    timeoutMs = 3000
  ): Promise<Record<string, unknown>> => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = msgs.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for WS message. Received: ${JSON.stringify(msgs)}`);
  };

  try {
    const cOwner = await connectWs(ownerTicket, 'cli-owner');
    const cEditor = await connectWs(editorTicket, 'cli-editor');
    const cViewer = await connectWs(viewerTicket, 'cli-viewer');

    // Both receive hello + presence_state with peers
    await waitForMsg(cOwner.msgs, (m) => m.type === 'hello');
    const ownerPresence = await waitForMsg(
      cOwner.msgs,
      (m) => m.type === 'presence_state' && Array.isArray(m.peers) && (m.peers as unknown[]).length === 2
    );
    assert.equal((ownerPresence.peers as unknown[]).length, 2);

    // Editor sends cursor -> Owner receives it, Editor does NOT get self-echo
    cEditor.ws.send(
      JSON.stringify({
        type: 'cursor',
        cursor: { stage: 'sketch', x: 120, y: 240, button: 'down' },
      })
    );
    const cursorMsg = await waitForMsg(
      cOwner.msgs,
      (m) => m.type === 'cursor' && m.clientId === 'cli-editor'
    );
    assert.equal((cursorMsg.cursor as { x: number }).x, 120);
    assert.ok(!cEditor.msgs.some((m) => m.type === 'cursor' && m.clientId === 'cli-editor'));

    // Editor sends sketch_ops -> Owner & Viewer receive it live
    cEditor.ws.send(
      JSON.stringify({
        type: 'sketch_ops',
        delta: {
          elements: [{ id: 'drag-1', type: 'rectangle', x: 320, y: 140, version: 4, versionNonce: 12 }],
        },
      })
    );
    const opsMsg = await waitForMsg(
      cOwner.msgs,
      (m) => m.type === 'sketch_ops' && m.senderClientId === 'cli-editor'
    );
    assert.equal(((opsMsg.delta as { elements: Array<{ id: string }> }).elements)[0].id, 'drag-1');

    // RBAC: Viewer attempts to send sketch_ops -> BLOCKED with FORBIDDEN, never reaches Owner!
    cViewer.ws.send(
      JSON.stringify({
        type: 'sketch_ops',
        delta: { elements: [{ id: 'evil-viewer-el', type: 'rectangle', version: 99 }] },
      })
    );
    const viewerErr = await waitForMsg(
      cViewer.msgs,
      (m) => m.type === 'error' && m.code === 'FORBIDDEN'
    );
    assert.equal(viewerErr.code, 'FORBIDDEN');
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(
      !cOwner.msgs.some((m) => m.type === 'sketch_ops' && m.senderClientId === 'cli-viewer'),
      'Viewer sketch_ops must NEVER be broadcast to room peers'
    );

    // Mid-session role downgrade: Editor demoted to Viewer -> live socket loses write ability!
    rt.revokeWorkspaceUser(wsId, 'u-editor', {
      disconnect: false,
      newRole: 'viewer',
      canWrite: false,
    });
    cEditor.ws.send(
      JSON.stringify({
        type: 'sketch_ops',
        delta: { elements: [{ id: 'after-demote', type: 'rectangle', version: 5 }] },
      })
    );
    await waitForMsg(cEditor.msgs, (m) => m.type === 'error' && m.code === 'FORBIDDEN');
    assert.ok(
      !cOwner.msgs.some(
        (m) =>
          m.type === 'sketch_ops' &&
          ((m.delta as { elements?: Array<{ id: string }> })?.elements || []).some(
            (e) => e.id === 'after-demote'
          )
      )
    );

    // Mid-session removal: Editor kicked from workspace -> receives WORKSPACE_ACCESS_REVOKED and disconnects!
    rt.revokeWorkspaceUser(wsId, 'u-editor', { disconnect: true });
    await waitForMsg(
      cEditor.msgs,
      (m) => m.type === 'error' && m.code === 'WORKSPACE_ACCESS_REVOKED'
    );
    const closeEv = await cEditor.closed;
    assert.equal(closeEv.code, 4003);

    cOwner.ws.close();
    cViewer.ws.close();
    await Promise.all([cOwner.closed, cViewer.closed]);
  } finally {
    for (const sock of openedSockets) {
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    server.closeAllConnections?.();
    server.close();
  }
});

// ---------------------------------------------------------------------------
// 4. Email Delivery System (Real Mock SMTP Server + Resend HTTP + Local Outbox)
// ---------------------------------------------------------------------------
test('Mailer delivers over real RFC 5321 SMTP (AUTH PLAIN + UTF-8 MIME), Resend API, and zero-config local outbox', async () => {
  await withIsolatedEnv({}, async () => {
    // 4a. Zero-config local-outbox fallback
    assert.equal(getMailerCapabilities().mode, 'local-outbox');
    const localRes = await sendMail({
      to: 'alice@test.local',
      subject: 'HiDesign 本地测试邮件',
      text: 'Reset link: http://localhost:3000/reset-password?token=abc',
      html: '<p>Reset link</p>',
      kind: 'password_reset',
    });
    assert.equal(localRes.ok, true);
    assert.equal(localRes.transport, 'local-outbox');
    const outbox = await readLocalMailOutbox();
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].to, 'alice@test.local');
    assert.equal(outbox[0].subject, 'HiDesign 本地测试邮件');

    // 4b. Real local mock SMTP server (verifies EHLO, AUTH PLAIN, MAIL FROM, RCPT TO, DATA, UTF-8 Subject, QUIT)
    const receivedCommands: string[] = [];
    let receivedData = '';
    const smtpServer = net.createServer((socket) => {
      let inData = false;
      let buf = '';
      socket.write('220 mock.smtp.local ESMTP Ready\r\n');
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (inData) {
          const endIdx = buf.indexOf('\r\n.\r\n');
          if (endIdx !== -1) {
            receivedData = buf.slice(0, endIdx);
            buf = buf.slice(endIdx + 5);
            inData = false;
            socket.write('250 2.0.0 OK queued\r\n');
          }
          return;
        }
        let nlIdx: number;
        while ((nlIdx = buf.indexOf('\r\n')) !== -1) {
          const line = buf.slice(0, nlIdx);
          buf = buf.slice(nlIdx + 2);
          receivedCommands.push(line);
          const upper = line.toUpperCase();
          if (upper.startsWith('EHLO')) {
            socket.write('250-mock.smtp.local\r\n250 AUTH PLAIN LOGIN\r\n');
          } else if (upper.startsWith('AUTH PLAIN')) {
            socket.write('235 2.7.0 Authentication successful\r\n');
          } else if (upper.startsWith('MAIL FROM:')) {
            socket.write('250 2.1.0 OK\r\n');
          } else if (upper.startsWith('RCPT TO:')) {
            socket.write('250 2.1.5 OK\r\n');
          } else if (upper === 'DATA') {
            inData = true;
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
            break;
          } else if (upper === 'QUIT') {
            socket.write('221 Bye\r\n');
            socket.end();
          } else {
            socket.write('250 OK\r\n');
          }
        }
      });
    });
    await new Promise<void>((resolve) => smtpServer.listen(0, '127.0.0.1', () => resolve()));
    const smtpPort = (smtpServer.address() as net.AddressInfo).port;

    try {
      process.env.SMTP_HOST = '127.0.0.1';
      process.env.SMTP_PORT = String(smtpPort);
      process.env.SMTP_SECURE = 'false';
      process.env.SMTP_USER = 'mailer@test.local';
      process.env.SMTP_PASS = 'secret-pass';
      process.env.SMTP_FROM = 'HiDesign <noreply@test.local>';

      assert.equal(getMailerCapabilities().mode, 'smtp');
      const smtpRes = await sendMail({
        to: 'bob@test.local',
        subject: '重置密码 — HiDesign',
        text: '请点击链接重置密码',
        html: '<p>请点击链接重置密码</p>',
        kind: 'password_reset',
      });
      assert.equal(smtpRes.ok, true);
      assert.equal(smtpRes.transport, 'smtp');
      assert.ok(receivedCommands.some((c) => c.startsWith('EHLO ')));
      assert.ok(receivedCommands.some((c) => c.startsWith('AUTH PLAIN ')));
      assert.ok(receivedCommands.includes('MAIL FROM:<noreply@test.local>'));
      assert.ok(receivedCommands.includes('RCPT TO:<bob@test.local>'));
      assert.ok(receivedCommands.includes('QUIT'));
      assert.ok(receivedData.includes('Subject: =?UTF-8?B?'), 'UTF-8 subject must be RFC 2047 encoded');
      assert.ok(receivedData.includes('multipart/alternative'));
    } finally {
      smtpServer.close();
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_SECURE;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASS;
      delete process.env.SMTP_FROM;
    }

    // 4c. Resend HTTP API mode (mock fetch)
    const origFetch = globalThis.fetch;
    let resendPayload: Record<string, unknown> | null = null;
    try {
      process.env.RESEND_API_KEY = 're_test_12345';
      assert.equal(getMailerCapabilities().mode, 'resend');
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        resendPayload = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ id: 'resend-msg-999' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;
      const resendRes = await sendMail({
        to: 'carol@test.local',
        subject: 'Mention Notice',
        text: 'Hello Carol',
        kind: 'comment_mention',
      });
      assert.equal(resendRes.ok, true);
      assert.equal(resendRes.transport, 'resend');
      assert.ok(resendRes.id.length > 0);
      assert.deepEqual(resendPayload?.to, ['carol@test.local']);
    } finally {
      globalThis.fetch = origFetch;
      delete process.env.RESEND_API_KEY;
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Forgot Password & Reset Password End-to-End API Flow
// ---------------------------------------------------------------------------
test('Forgot/Reset Password enforces mode guard, anti-enumeration, token invalidation, single-use, session revocation, and password update', async () => {
  // 5a. Non-accounts mode rejects with 403
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const res = await forgotPasswordPost(
      makeReq('http://localhost:3000/api/auth/forgot-password', {
        body: { email: 'anyone@test.local' },
      })
    );
    assert.equal(res.status, 403);
  });

  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_APP_URL: 'http://localhost:3000',
    },
    async () => {
      // Register Alice
      const regRes = await authRegisterPost(
        makeReq('http://localhost:3000/api/auth/register', {
          body: { email: 'alice@test.local', password: 'oldpassword123', name: 'Alice' },
        })
      );
      assert.equal(regRes.status, 201);
      const oldSessionCookie = extractSessionCookie(regRes);

      // Verify /api/auth/me exposes emailDeliveryMode capability
      const meRes = await authMeGet(
        makeReq('http://localhost:3000/api/auth/me', { cookie: oldSessionCookie })
      );
      const meJson = (await meRes.json()) as { authCapabilities?: AuthCapabilities };
      assert.equal(meJson.authCapabilities?.emailDeliveryMode, 'local-outbox');

      // Anti-enumeration: unknown email returns 200 without emitting any outbox email
      const unknownRes = await forgotPasswordPost(
        makeReq('http://localhost:3000/api/auth/forgot-password', {
          body: { email: 'nobody@test.local' },
        })
      );
      assert.equal(unknownRes.status, 200);
      assert.equal((await readLocalMailOutbox()).length, 0);

      // Request reset #1 for Alice
      const req1 = await forgotPasswordPost(
        makeReq('http://localhost:3000/api/auth/forgot-password', {
          body: { email: 'alice@test.local' },
        })
      );
      assert.equal(req1.status, 200);
      const outbox1 = await readLocalMailOutbox();
      assert.equal(outbox1.length, 1);
      const token1 = outbox1[0].meta?.resetUrl?.match(/token=([^&]+)/)?.[1] || '';
      assert.ok(token1.length >= 32, 'Reset link must contain strong random token');

      // Request reset #2 invalidates token #1
      const req2 = await forgotPasswordPost(
        makeReq('http://localhost:3000/api/auth/forgot-password', {
          body: { email: 'alice@test.local' },
        })
      );
      assert.equal(req2.status, 200);
      const outbox2 = await readLocalMailOutbox();
      assert.equal(outbox2.length, 2);
      const token2 = outbox2[0].meta?.resetUrl?.match(/token=([^&]+)/)?.[1] || '';
      assert.notEqual(token2, token1);

      // Verify token1 is now invalid, token2 is valid with masked emailHint
      const v1 = await resetPasswordGet(
        makeReq(`http://localhost:3000/api/auth/reset-password?token=${encodeURIComponent(token1)}`)
      );
      assert.equal(((await v1.json()) as { valid: boolean }).valid, false);

      const v2 = await resetPasswordGet(
        makeReq(`http://localhost:3000/api/auth/reset-password?token=${encodeURIComponent(token2)}`)
      );
      const v2Json = (await v2.json()) as { valid: boolean; emailHint?: string };
      assert.equal(v2Json.valid, true);
      assert.ok(v2Json.emailHint?.includes('@test.local') && v2Json.emailHint?.includes('*'));

      // Short password rejected
      const shortRes = await resetPasswordPost(
        makeReq('http://localhost:3000/api/auth/reset-password', {
          body: { token: token2, newPassword: '123' },
        })
      );
      assert.equal(shortRes.status, 400);

      // Complete password reset with token2
      const resetOk = await resetPasswordPost(
        makeReq('http://localhost:3000/api/auth/reset-password', {
          body: { token: token2, newPassword: 'newpassword456' },
        })
      );
      assert.equal(resetOk.status, 200);

      // Token2 cannot be replayed (single-use)
      const replayRes = await resetPasswordPost(
        makeReq('http://localhost:3000/api/auth/reset-password', {
          body: { token: token2, newPassword: 'anotherpassword789' },
        })
      );
      assert.equal(replayRes.status, 400);

      // All prior sessions are revoked immediately
      const staleProjectsRes = await projectsGet(
        makeReq('http://localhost:3000/api/projects', { cookie: oldSessionCookie })
      );
      assert.equal(staleProjectsRes.status, 401, 'Old session must be revoked after password reset');

      // Old password fails login; new password succeeds
      const oldLoginRes = await authLoginPost(
        makeReq('http://localhost:3000/api/auth/login', {
          body: { email: 'alice@test.local', password: 'oldpassword123' },
        })
      );
      assert.equal(oldLoginRes.status, 401);

      const newLoginRes = await authLoginPost(
        makeReq('http://localhost:3000/api/auth/login', {
          body: { email: 'alice@test.local', password: 'newpassword456' },
        })
      );
      assert.equal(newLoginRes.status, 200);

      // Password-changed security confirmation email was delivered too
      const finalOutbox = await readLocalMailOutbox();
      assert.ok(finalOutbox.some((m) => m.kind === 'password_changed' && m.to === 'alice@test.local'));
    }
  );
});

// ---------------------------------------------------------------------------
// 6. @Member Mention Parsing & In-App Notification Lifecycle + Cascade Cleanup
// ---------------------------------------------------------------------------
test('Mention parser and in-app notifications cover @comments, public share @mentions, member/role events, CRUD, isolation, and cascade cleanup', async () => {
  // 6a. Pure mention parsing & segment safety
  const members: WorkspaceMemberInfo[] = [
    { userId: 'u-1', email: 'alice@co.io', name: '张设计', role: 'owner', joinedAt: '' },
    { userId: 'u-2', email: 'bob@co.io', name: 'Bob Lee', role: 'editor', joinedAt: '' },
    { userId: 'u-3', email: 'viewer@co.io', name: '王评审', role: 'viewer', joinedAt: '' },
  ];
  assert.deepEqual(extractMentionTokens('请 @张设计 和 @bob@co.io 确认一下，邮箱 test@example.com 不算'), [
    '张设计',
    'bob@co.io',
  ]);
  const resolved = resolveMentionedMembers({
    body: '请 @张设计 和 @Bob 看看 @王评审',
    workspaceMembers: members,
    excludeUserId: 'u-1', // self excluded!
  });
  assert.deepEqual(
    resolved.map((m) => m.userId),
    ['u-2', 'u-3']
  );
  const segs = parseCommentTextSegments('Hi @Bob Lee check <script>alert(1)</script>', [
    { userId: 'u-2', name: 'Bob Lee' },
  ]);
  assert.ok(segs.some((s) => s.kind === 'mention' && s.mentionName === 'Bob Lee' && s.text === '@Bob Lee'));

  // 6b. End-to-end API flow across Owner, Editor, and Public Share Guest
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_EMAIL_NOTIFICATIONS: 'true',
    },
    async () => {
      const regOwner = await authRegisterPost(
        makeReq('http://localhost:3000/api/auth/register', {
          body: { email: 'owner@team.local', password: 'password123', name: '陈总监' },
        })
      );
      const ownerCookie = extractSessionCookie(regOwner);
      const ownerJson = (await regOwner.json()) as { user: AuthUser };

      const regEditor = await authRegisterPost(
        makeReq('http://localhost:3000/api/auth/register', {
          body: { email: 'editor@team.local', password: 'password123', name: '林编辑' },
        })
      );
      const editorCookie = extractSessionCookie(regEditor);
      const editorJson = (await regEditor.json()) as { user: AuthUser };

      // Create a second department workspace so we can test workspace delete cascade too
      const wsRes = await workspacesPost(
        makeReq('http://localhost:3000/api/workspaces', {
          cookie: ownerCookie,
          body: { name: '设计部空间' },
        })
      );
      assert.equal(wsRes.status, 201);
      const wsJson = (await wsRes.json()) as { workspace: { id: string } };
      const deptWsId = wsJson.workspace.id;

      // Switch Owner into deptWsId and add Editor -> triggers `member_added` notification for Editor!
      await workspaceSwitchPost(
        makeReq(`http://localhost:3000/api/workspaces/${deptWsId}/switch`, {
          method: 'POST',
          cookie: ownerCookie,
        }),
        { params: Promise.resolve({ id: deptWsId }) }
      );
      const addMemRes = await membersPost(
        makeReq(`http://localhost:3000/api/workspaces/${deptWsId}/members`, {
          cookie: ownerCookie,
          body: { email: 'editor@team.local', role: 'editor' },
        }),
        { params: Promise.resolve({ id: deptWsId }) }
      );
      assert.equal(addMemRes.status, 201);

      // Change Editor's role -> triggers `role_changed` notification for Editor!
      const patchRoleRes = await memberRolePatch(
        makeReq(`http://localhost:3000/api/workspaces/${deptWsId}/members/${editorJson.user.id}`, {
          method: 'PATCH',
          cookie: ownerCookie,
          body: { role: 'admin' },
        }),
        { params: Promise.resolve({ id: deptWsId, userId: editorJson.user.id }) }
      );
      assert.equal(patchRoleRes.status, 200);

      // Owner creates project & enables public share
      const createProjRes = await projectsPost(
        makeReq('http://localhost:3000/api/projects', {
          cookie: ownerCookie,
          body: { name: '协作评审项目', brief: '测试站内通知' },
        })
      );
      assert.equal(createProjRes.status, 201);
      const createdProj = ((await createProjRes.json()) as { project: ProjectRecord }).project;

      await projectActionPost(
        makeReq(`http://localhost:3000/api/projects/${createdProj.id}`, {
          cookie: ownerCookie,
          body: { action: 'update-share', shareEnabled: true },
        }),
        { params: Promise.resolve({ id: createdProj.id }) }
      );

      // Subscribe Editor to real-time user stream to verify instant push!
      const rt = getCollabRuntime();
      const pushedToEditor: unknown[] = [];
      const unsub = rt.subscribeUserStream(editorJson.user.id, (msg) => {
        pushedToEditor.push(msg);
      });

      // Owner posts comment @mentioning 林编辑 and self (@陈总监) -> Editor notified, self NOT notified
      const cmtRes = await commentsPost(
        makeReq(`http://localhost:3000/api/projects/${createdProj.id}/comments`, {
          cookie: ownerCookie,
          body: {
            filePath: 'index.html',
            elementId: 'hero',
            elementLabel: '主视觉区',
            xPct: 50,
            yPct: 30,
            body: '请 @林编辑 帮忙调整一下这里，@陈总监 稍后复查',
          },
        }),
        { params: Promise.resolve({ id: createdProj.id }) }
      );
      assert.equal(cmtRes.status, 201);
      const cmtProj = ((await cmtRes.json()) as { project: ProjectRecord }).project;
      assert.equal(cmtProj.comments[0].mentions?.length, 1);
      assert.equal(cmtProj.comments[0].mentions?.[0].userId, editorJson.user.id);
      assert.ok(
        pushedToEditor.some((m) => (m as { type?: string }).type === 'notification'),
        'Real-time notification must push over user stream'
      );
      unsub();

      // Verify mention email was queued to local outbox when HIDESIGN_EMAIL_NOTIFICATIONS=true
      const mailOutbox = await readLocalMailOutbox();
      assert.ok(
        mailOutbox.some((m) => m.kind === 'comment_mention' && m.to === 'editor@team.local'),
        'Optional mention email should be delivered'
      );

      // Public share guest posts comment mentioning @陈总监 -> Owner receives notification!
      const shareRes = await shareCommentPost(
        makeReq(`http://localhost:3000/api/share/${createdProj.shareSlug}`, {
          body: {
            author: '外部客户',
            text: '麻烦 @陈总监 看下价格卡片对齐',
            filePath: 'index.html',
          },
        }),
        { params: Promise.resolve({ slug: createdProj.shareSlug }) }
      );
      assert.equal(shareRes.status, 201);

      // Editor lists notifications -> sees comment_mention + role_changed + member_added (3 unread)
      const edNtfRes = await notificationsGet(
        makeReq('http://localhost:3000/api/notifications', { cookie: editorCookie })
      );
      assert.equal(edNtfRes.status, 200);
      const edNtfJson = (await edNtfRes.json()) as {
        notifications: NotificationRecord[];
        unreadCount: number;
      };
      assert.equal(edNtfJson.unreadCount, 3);
      assert.ok(edNtfJson.notifications.some((n) => n.type === 'comment_mention'));
      assert.ok(edNtfJson.notifications.some((n) => n.type === 'role_changed'));
      assert.ok(edNtfJson.notifications.some((n) => n.type === 'member_added'));

      // Owner lists notifications -> sees ONLY the public share guest @mention (never self-mention)
      const ownNtfRes = await notificationsGet(
        makeReq('http://localhost:3000/api/notifications', { cookie: ownerCookie })
      );
      const ownNtfJson = (await ownNtfRes.json()) as {
        notifications: NotificationRecord[];
        unreadCount: number;
      };
      assert.equal(ownNtfJson.unreadCount, 1);
      assert.equal(ownNtfJson.notifications[0].actorName, '外部客户');

      // Cross-user isolation: Owner cannot mark/delete Editor's notification
      const targetEdNtfId = edNtfJson.notifications[0].id;
      const crossDelRes = await notificationsDelete(
        makeReq(
          `http://localhost:3000/api/notifications?notificationId=${encodeURIComponent(targetEdNtfId)}`,
          {
            method: 'DELETE',
            cookie: ownerCookie,
          }
        )
      );
      assert.equal(crossDelRes.status, 404, 'Cross-user delete must return 404');
      const edStillThere = (await (
        await notificationsGet(
          makeReq('http://localhost:3000/api/notifications', { cookie: editorCookie })
        )
      ).json()) as { notifications: NotificationRecord[] };
      assert.equal(edStillThere.notifications.length, 3, 'Owner must not delete Editor notifications');

      // Editor marks 1 read, clears read, then marks all read
      const markOneRes = await notificationsPatch(
        makeReq('http://localhost:3000/api/notifications', {
          method: 'PATCH',
          cookie: editorCookie,
          body: { notificationId: targetEdNtfId },
        })
      );
      assert.equal(markOneRes.status, 200);
      assert.equal(((await markOneRes.json()) as { unreadCount: number }).unreadCount, 2);

      const clearReadRes = await notificationsDelete(
        makeReq('http://localhost:3000/api/notifications?scope=read', {
          method: 'DELETE',
          cookie: editorCookie,
        })
      );
      assert.equal(clearReadRes.status, 200);
      assert.equal(((await clearReadRes.json()) as { notifications: NotificationRecord[] }).notifications.length, 2);

      const markAllRes = await notificationsPatch(
        makeReq('http://localhost:3000/api/notifications', {
          method: 'PATCH',
          cookie: editorCookie,
          body: { markAllRead: true },
        })
      );
      assert.equal(((await markAllRes.json()) as { unreadCount: number }).unreadCount, 0);

      // Collab ticket & HTTP sync fallback route RBAC test
      await workspaceSwitchPost(
        makeReq(`http://localhost:3000/api/workspaces/${deptWsId}/switch`, {
          method: 'POST',
          cookie: editorCookie,
        }),
        { params: Promise.resolve({ id: deptWsId }) }
      );
      // Demote Editor to Viewer -> ticket has canWrite=false and /sync blocks sketch_ops with 403!
      await memberRolePatch(
        makeReq(`http://localhost:3000/api/workspaces/${deptWsId}/members/${editorJson.user.id}`, {
          method: 'PATCH',
          cookie: ownerCookie,
          body: { role: 'viewer' },
        }),
        { params: Promise.resolve({ id: deptWsId, userId: editorJson.user.id }) }
      );
      const ticketRes = await collabTicketPost(
        makeReq('http://localhost:3000/api/collab/ticket', {
          cookie: editorCookie,
          body: { projectId: createdProj.id },
        })
      );
      assert.equal(ticketRes.status, 200);
      const ticketJson = (await ticketRes.json()) as { ticket: string; canWrite: boolean };
      assert.equal(ticketJson.canWrite, false);

      const viewerSyncRes = await collabSyncPost(
        makeReq(`http://localhost:3000/api/collab/projects/${createdProj.id}/sync`, {
          cookie: editorCookie,
          body: {
            clientId: 'cli-viewer-http',
            message: { type: 'sketch_ops', delta: { elements: [{ id: 'blocked' }] } },
          },
        }),
        { params: Promise.resolve({ id: createdProj.id }) }
      );
      assert.equal(viewerSyncRes.status, 403, 'Viewer must be blocked from HTTP collab sketch_ops too');

      // Cascade cleanup: deleting deptWsId deletes notifications scoped to deptWsId
      const delWsRes = await workspaceDeleteRoute(
        makeReq(`http://localhost:3000/api/workspaces/${deptWsId}`, {
          method: 'DELETE',
          cookie: ownerCookie,
          body: { confirmName: '设计部空间' },
        }),
        { params: Promise.resolve({ id: deptWsId }) }
      );
      assert.equal(delWsRes.status, 200);
      const ownAfterWsDel = (await (
        await notificationsGet(
          makeReq('http://localhost:3000/api/notifications', { cookie: ownerCookie })
        )
      ).json()) as { notifications: NotificationRecord[] };
      assert.equal(
        ownAfterWsDel.notifications.filter((n) => n.workspaceId === deptWsId).length,
        0,
        'Deleting workspace must cascade-delete its notifications'
      );

      // Account deletion cleans up remaining notifications
      const delAccRes = await deleteAccountRoute(
        makeReq('http://localhost:3000/api/auth/account', {
          method: 'DELETE',
          cookie: editorCookie,
          body: { password: 'password123', confirmText: 'editor@team.local' },
        })
      );
      assert.equal(delAccRes.status, 200);
      assert.ok(ownerJson.user.id);
    }
  );
});

// ---------------------------------------------------------------------------
// 7. PG Schema Parity & SSR UI Contracts
// ---------------------------------------------------------------------------
test('PG schema parity and SSR UI contracts for AuthModal forgot-password, NotificationBell, MentionTextarea, WorkspaceChrome, and live collaboration UI', async () => {
  const schemaSrc = await fs.readFile(
    path.join(process.cwd(), 'packages/db/src/schema.ts'),
    'utf8'
  );
  const sqlSrc = await fs.readFile(
    path.join(process.cwd(), 'packages/db/drizzle/0000_initial.sql'),
    'utf8'
  );
  assert.match(schemaSrc, /passwordResetTokens\s*=\s*pgTable\('password_reset_tokens'/);
  assert.match(schemaSrc, /notifications\s*=\s*pgTable\('notifications'/);
  assert.match(sqlSrc, /CREATE TABLE IF NOT EXISTS password_reset_tokens/);
  assert.match(sqlSrc, /CREATE TABLE IF NOT EXISTS notifications/);

  // AuthModal renders "忘记密码？" ONLY in accounts mode, NEVER in password mode
  const accountsAuthHtml = renderToStaticMarkup(
    React.createElement(AuthModal, {
      open: true,
      user: null,
      authMode: 'accounts',
      authRequired: true,
      authCapabilities: {
        allowSignup: true,
        inviteRequired: false,
        sharedWorkspace: false,
        hasAnyUsers: true,
        emailConfigured: false,
        emailDeliveryMode: 'local-outbox',
      },
      onAuthed: () => {},
      onLogout: () => {},
      onClose: () => {},
    })
  );
  assert.ok(accountsAuthHtml.includes('忘记密码'), 'Accounts login modal must show Forgot Password trigger');

  const passwordAuthHtml = renderToStaticMarkup(
    React.createElement(AuthModal, {
      open: true,
      user: null,
      authMode: 'password',
      authRequired: true,
      onAuthed: () => {},
      onLogout: () => {},
      onClose: () => {},
    })
  );
  assert.ok(!passwordAuthHtml.includes('忘记密码'), 'Password unlock modal must NOT show Forgot Password');

  // WorkspaceChrome renders NotificationBell ONLY in signed-in accounts mode, NEVER in none/password
  const fakeUser: AuthUser = {
    id: 'u-1',
    email: 'owner@test.local',
    name: '陈总监',
    workspaceId: 'ws-1',
    workspaceName: '产品空间',
    role: 'owner',
    isWorkspaceOwner: true,
  };
  const chromeAccountsHtml = renderToStaticMarkup(
    React.createElement(WorkspaceChrome, {
      activeView: 'home',
      activeProjectId: null,
      openProjectIds: [],
      projects: [],
      railOpen: true,
      isLiveModel: false,
      modelLabel: '未配置',
      authMode: 'accounts',
      authRequired: true,
      user: fakeUser,
      onToggleRail: () => {},
      onGoHome: () => {},
      onSelectProjectTab: () => {},
      onCloseProjectTab: () => {},
      onOpenNewProject: () => {},
      onOpenCommandPalette: () => {},
      onOpenModelSettings: () => {},
      onOpenAuth: () => {},
      onNavigateNotification: () => {},
    })
  );
  assert.ok(chromeAccountsHtml.includes('data-hidesign-notifications-trigger="true"'));

  const chromeNoneHtml = renderToStaticMarkup(
    React.createElement(WorkspaceChrome, {
      activeView: 'home',
      activeProjectId: null,
      openProjectIds: [],
      projects: [],
      railOpen: true,
      isLiveModel: false,
      modelLabel: '未配置',
      authMode: 'none',
      authRequired: false,
      user: null,
      onToggleRail: () => {},
      onGoHome: () => {},
      onSelectProjectTab: () => {},
      onCloseProjectTab: () => {},
      onOpenNewProject: () => {},
      onOpenCommandPalette: () => {},
      onOpenModelSettings: () => {},
    })
  );
  assert.ok(!chromeNoneHtml.includes('data-hidesign-notification-bell'));

  // MentionTextarea & CommentBodyWithMentions safe rendering (zero XSS)
  const mentionBoxHtml = renderToStaticMarkup(
    React.createElement(MentionTextarea, {
      value: '请 @林编辑 审核',
      onChange: () => {},
      members: [{ userId: 'u-2', email: 'e@t.io', name: '林编辑', role: 'editor', joinedAt: '' }],
    })
  );
  assert.ok(mentionBoxHtml.includes('输入 @ 可提醒成员'));

  const bodyHtml = renderToStaticMarkup(
    React.createElement(CommentBodyWithMentions, {
      body: '请 @林编辑 检查 <img src=x onerror=alert(1)>',
      mentions: [{ userId: 'u-2', name: '林编辑' }],
    })
  );
  assert.ok(bodyHtml.includes('data-hidesign-mention-pill="true"'));
  assert.ok(!bodyHtml.includes('<img'), 'HTML tags in comment body must be escaped safely');

  // NotificationBell hidden when disabled
  assert.equal(
    renderToStaticMarkup(
      React.createElement(NotificationBell, {
        enabled: false,
        onNavigateNotification: () => {},
      })
    ),
    ''
  );

  // ProjectRightWorkspace renders live presence avatars + remote prototype cursors when peers are online
  const proj = makeBaseProject();
  const peers: CollabPresencePeer[] = [
    {
      clientId: 'cli-peer-1',
      userId: 'u-2',
      userName: '林编辑',
      role: 'editor',
      color: computeCollaboratorColor('u-2'),
      stage: 'prototype',
      screenFilePath: 'index.html',
      cursor: { kind: 'prototype', screenFilePath: 'index.html', xPct: 42, yPct: 35 },
      updatedAt: Date.now(),
    },
  ];
  const rightWsHtml = renderToStaticMarkup(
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
  assert.ok(rightWsHtml.includes('data-hidesign-collab-presence="true"'));
  assert.ok(rightWsHtml.includes('data-collab-transport="ws"'));
  assert.ok(rightWsHtml.includes('data-hidesign-prototype-cursors="true"'));
  assert.ok(rightWsHtml.includes('林编辑'));
});

test('8. E2E-discovered regression guards: dev HMR upgradeHandler, sketch sync CRDT merge, iframe cursor bridge, mention menu, focusCommentId ordering & AccountWorkspacePanel stable callbacks', async () => {
  const readSource = (relPath: string) =>
    fs.readFile(path.join(process.cwd(), relPath), 'utf8');

  // Guard 1: server.mjs uses nextApp.upgradeHandler so /_next/webpack-hmr never stalls in --dev mode
  const serverSrc = await readSource('apps/web/server.mjs');
  assert.ok(
    serverSrc.includes('nextApp.upgradeHandler'),
    'server.mjs must prefer nextApp.upgradeHandler over getUpgradeHandler() for Next 15 dev HMR coexistence'
  );
  assert.ok(
    serverSrc.includes('globalThis.localStorage'),
    'server.mjs must guard against Node 25 stub global localStorage'
  );

  // Guard 2: OpenDesignApp CRDT-merges incoming sketchSceneJson on remote project_sync unless explicit replace
  const appSrc = await readSource('apps/web/src/components/od/OpenDesignApp.tsx');
  assert.ok(
    appSrc.includes('mergeSketchSceneJsonCrdt(p.sketchSceneJson, remoteProj.sketchSceneJson)'),
    'onRemoteProjectSync must CRDT-merge sketchSceneJson to prevent debounced PUT broadcasts from clobbering concurrent local stamps'
  );
  const agentRouteSrc = await readSource('apps/web/app/api/agent/stream/route.ts');
  assert.ok(
    agentRouteSrc.includes("'replaceSketchScene'"),
    'agent/stream/route.ts must tag sketch-stage AI rewrites with replaceSketchScene'
  );

  // Guard 3: Iframe pointer postMessage bridge for Stage 3 live collaborator cursors
  const injectSrc = await readSource('packages/open-design-kit/src/edit-mode/inject.ts');
  assert.ok(
    injectSrc.includes('HIDESIGN_COLLAB_POINTER'),
    'edit-mode/inject.ts must emit HIDESIGN_COLLAB_POINTER messages across sandboxed prototype iframes'
  );

  // Guard 4: AccountWorkspacePanel uses ref-stabilized callbacks so inline parent lambdas do not wipe banners
  const panelSrc = await readSource('apps/web/src/components/od/AccountWorkspacePanel.tsx');
  assert.ok(
    panelSrc.includes('onWorkspaceSyncRef') && panelSrc.includes('onUnauthorizedRef'),
    'AccountWorkspacePanel must stabilize onWorkspaceSync & onUnauthorized in refs'
  );

  // Guard 5: ProjectRightWorkspace keeps prevPinNavRef and runs focusCommentId effect AFTER nav reset effect
  const rightWsSrc = await readSource('apps/web/src/components/od/ProjectRightWorkspace.tsx');
  assert.ok(
    rightWsSrc.includes('HIDESIGN_COLLAB_POINTER'),
    'ProjectRightWorkspace must handle HIDESIGN_COLLAB_POINTER messages from preview iframe'
  );
  const resetIdx = rightWsSrc.indexOf('prevPinNavRef');
  const focusIdx = rightWsSrc.indexOf("if (!focusCommentId || stage !== 'prototype') return;");
  assert.ok(resetIdx > 0 && focusIdx > resetIdx, 'focusCommentId auto-open effect must run after prevPinNavRef nav-reset effect');

  // Guard 6: MentionTextarea uses inline non-clipping autocomplete container with focus-ring-safe padding
  const mentionSrc = await readSource('apps/web/src/components/od/MentionTextarea.tsx');
  assert.ok(
    !mentionSrc.includes('bottom-full'),
    'MentionTextarea menu must stay in normal flow so FloatingStagePopover overflow containers do not clip it'
  );
  assert.ok(
    mentionSrc.includes('onMentionedIdsChangeRef'),
    'MentionTextarea must prune deleted @mentions from selectedIds to avoid phantom notifications'
  );

  // Guard 7: NotificationBell stabilizes onUnauthorized via ref (no SSE churn on parent re-render)
  const bellSrc = await readSource('apps/web/src/components/od/NotificationBell.tsx');
  assert.ok(
    bellSrc.includes('onUnauthorizedRef'),
    'NotificationBell must store onUnauthorized in a ref to avoid SSE reconnect loops'
  );

  // Guard 8: ProjectRightWorkspace performs live 3-way merge on concurrent Code Editor & Brief Editor edits
  assert.ok(
    rightWsSrc.includes('codeSyncRef') && rightWsSrc.includes('briefSyncRef'),
    'ProjectRightWorkspace must track true common ancestors for concurrent Stage 3 Code and Stage 1 Brief edits'
  );
  assert.ok(
    appSrc.includes('explicitBaseFiles') && appSrc.includes('explicitBaseBrief'),
    'OpenDesignApp must pass true common ancestors from active editors into mutateAndPersistProject'
  );

  // Guard 9: HiDesignSketchCanvas preserves pendingRawScene + tombstones during remote CRDT ops
  const sketchCanvasSrc = await readSource('packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx');
  assert.ok(
    sketchCanvasSrc.includes('pendingRawSceneRef.current = {'),
    'applyRemoteSketchOps must keep pendingRawSceneRef aligned with reconciled remote elements'
  );
  assert.ok(
    sketchCanvasSrc.includes('retainLivePlusRecentTombstones(api.getSceneElementsIncludingDeleted())'),
    'insertWireframeStamp must retain recent tombstones so deleted elements cannot resurrect'
  );
});

// ---------------------------------------------------------------------------
// 9. Real TLS STARTTLS SMTP (IP literal + RFC 5321 76-char base64 + UTF-8 From)
// ---------------------------------------------------------------------------
test('9. Real TLS STARTTLS SMTP over IP literal succeeds with RFC 5321 compliant line lengths and UTF-8 headers', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-starttls-'));
  try {
    execSync(
      `openssl req -x509 -newkey rsa:2048 -keyout "${path.join(tmpDir, 'key.pem')}" -out "${path.join(tmpDir, 'cert.pem')}" -days 1 -nodes -subj "/CN=localhost"`,
      { stdio: 'ignore' }
    );
    const key = await fs.readFile(path.join(tmpDir, 'key.pem'));
    const cert = await fs.readFile(path.join(tmpDir, 'cert.pem'));

    let upgradedToTls = false;
    let maxSmtpLineLen = 0;
    let rawMimeBody = '';
    const srv = net.createServer((rawSock) => {
      let stage = 'ehlo1';
      let inData = false;
      let buf = '';
      const attach = (sock: net.Socket | tls.TLSSocket) => {
        sock.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let idx: number;
          while ((idx = buf.indexOf('\r\n')) >= 0) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            if (inData) {
              if (line === '.') {
                inData = false;
                sock.write('250 2.0.0 Queued\r\n');
              } else {
                if (line.length > maxSmtpLineLen) maxSmtpLineLen = line.length;
                rawMimeBody += `${line}\r\n`;
              }
              continue;
            }
            if (line.startsWith('EHLO')) {
              sock.write(
                stage === 'ehlo1'
                  ? '250-localhost\r\n250-STARTTLS\r\n250 AUTH=PLAIN LOGIN\r\n'
                  : '250-localhost\r\n250 AUTH=PLAIN LOGIN\r\n'
              );
            } else if (line === 'STARTTLS') {
              sock.write('220 2.0.0 Ready to start TLS\r\n');
              sock.removeAllListeners('data');
              const tlsSock = new tls.TLSSocket(rawSock, { isServer: true, key, cert });
              stage = 'ehlo2';
              upgradedToTls = true;
              attach(tlsSock);
            } else if (line.startsWith('AUTH PLAIN ')) {
              sock.write('235 2.7.0 Auth OK\r\n');
            } else if (line.startsWith('MAIL FROM:')) {
              sock.write('250 2.1.0 OK\r\n');
            } else if (line.startsWith('RCPT TO:')) {
              sock.write('250 2.1.5 OK\r\n');
            } else if (line === 'DATA') {
              inData = true;
              sock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
            } else if (line === 'QUIT') {
              sock.write('221 2.0.0 Bye\r\n');
              sock.end();
            }
          }
        });
      };
      rawSock.write('220 localhost ESMTP\r\n');
      attach(rawSock);
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    try {
      const res = await sendPasswordResetEmail(
        {
          to: 'alice@example.com',
          userName: '林设计师',
          resetUrl: 'https://design.example.com/reset-password?token=tok_1234567890abcdef1234567890',
          expiresInMinutes: 30,
        },
        {
          SMTP_HOST: '127.0.0.1', // IP literal must NOT throw Node TLS SNI error!
          SMTP_PORT: String(port),
          SMTP_USER: 'mailer',
          SMTP_PASS: 'secret-pass',
          SMTP_FROM: 'HiDesign 团队 <no-reply@example.com>',
          SMTP_TLS_REJECT_UNAUTHORIZED: 'false',
        }
      );
      assert.equal(res.ok, true, `STARTTLS over IP literal must succeed, got: ${res.error}`);
      assert.equal(upgradedToTls, true);
      assert.ok(
        maxSmtpLineLen > 0 && maxSmtpLineLen <= 200,
        `All MIME lines must stay well below RFC 5321 998-byte limit (got ${maxSmtpLineLen})`
      );
      assert.ok(
        rawMimeBody.includes('From: =?UTF-8?B?'),
        'Non-ASCII From display name must be RFC 2047 encoded'
      );
    } finally {
      srv.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// 10. Security, Protocol & Notification Hardening Regression Suite
// ---------------------------------------------------------------------------
test('10. Hardening: WS ticket revocation, cross-user clientId guard, RFC 6455 close/pong/control opcodes, Origin poisoning guard, public share privacy, mentions & kick cleanup', async () => {
  // 10a. RFC 6455 close frame UTF-8 byte truncation (<= 125 payload bytes) + reserved control opcode rejection
  const cjkClose = encodeCloseFrame(
    4003,
    '您在该工作空间的访问权限已变更，实时连接已断开，请刷新页面重新确认空间成员身份与角色权限配置'
  );
  const closeLenByte = cjkClose[1] & 0x7f;
  assert.ok(closeLenByte <= 125, `Close frame payload must be <= 125 bytes (got len byte ${closeLenByte})`);
  const strictDecoder = new WebSocketFrameDecoder();
  assert.throws(
    () => strictDecoder.push(makeMaskedClientFrame(0x0b, 'bad', true)),
    (err: unknown) => (err as { closeCode?: number })?.closeCode === 1002
  );

  // 10b. Ticket revocation on kick / demotion / user revoke / workspace revoke + post-revoke fresh tickets
  const rt = getCollabRuntime();
  const wsId = `ws-sec-${Date.now()}`;
  const tBeforeKick = rt.signTicket({
    userId: 'u-bob',
    userName: 'Bob',
    workspaceId: wsId,
    projectId: 'p-1',
    role: 'editor',
    canWrite: true,
  });
  assert.ok(rt.verifyTicket(tBeforeKick));
  rt.revokeWorkspaceUser(wsId, 'u-bob', { disconnect: true });
  assert.equal(
    rt.verifyTicket(tBeforeKick),
    null,
    'Previously minted ticket MUST be rejected after user is kicked from workspace'
  );
  const tAfterReAdd = rt.signTicket({
    userId: 'u-bob',
    userName: 'Bob',
    workspaceId: wsId,
    projectId: 'p-1',
    role: 'viewer',
    canWrite: false,
  });
  assert.ok(rt.verifyTicket(tAfterReAdd), 'Fresh ticket issued after revocation must remain valid');
  rt.revokeUser('u-bob');
  assert.equal(rt.verifyTicket(tAfterReAdd), null, 'revokeUser must invalidate prior user tickets');
  const tBeforeWsDel = rt.signTicket({
    userId: 'u-alice',
    userName: 'Alice',
    workspaceId: wsId,
    projectId: 'p-1',
    role: 'owner',
    canWrite: true,
  });
  rt.revokeWorkspace(wsId);
  assert.equal(rt.verifyTicket(tBeforeWsDel), null, 'revokeWorkspace must invalidate workspace tickets');

  // 10c. Cross-user clientId disconnect & hijack protection + touchPeer prevents stale reaping
  const wsId2 = `ws-sec2-${Date.now()}`;
  let aliceClosed: number | null = null;
  let attackerClosed: number | null = null;
  const leaveAlice = rt.joinRoom({
    workspaceId: wsId2,
    projectId: 'p-2',
    clientId: 'cli-shared-1',
    userId: 'u-alice',
    userName: 'Alice',
    role: 'owner',
    canWrite: true,
    send: () => true,
    close: (c?: number) => {
      aliceClosed = c ?? 1000;
    },
  });
  const leaveAttacker = rt.joinRoom({
    workspaceId: wsId2,
    projectId: 'p-2',
    clientId: 'cli-shared-1',
    userId: 'u-evil',
    userName: 'EvilViewer',
    role: 'viewer',
    canWrite: false,
    send: () => true,
    close: (c?: number) => {
      attackerClosed = c ?? 1000;
    },
  });
  assert.equal(aliceClosed, null, 'Different user must NEVER disconnect Alice by reusing her clientId');
  assert.equal(attackerClosed, 4008, 'Conflicting cross-user join must close attacker with 4008');
  const spoofMsg = rt.handleClientMessage(
    wsId2,
    'p-2',
    'cli-shared-1',
    { type: 'cursor', cursor: null },
    'u-evil'
  );
  assert.equal(spoofMsg.ok, false);
  assert.equal(spoofMsg.reason, 'FORBIDDEN');

  // touchPeer keeps idle peer alive past stale reaper
  const roomMap = rt.rooms.get(rt.makeRoomKey(wsId2, 'p-2'));
  const alicePeer = roomMap?.get('cli-shared-1');
  assert.ok(alicePeer);
  alicePeer.updatedAt = Date.now() - 120_000;
  rt.touchPeer(wsId2, 'p-2', 'cli-shared-1');
  rt.reapStalePeers(Date.now());
  assert.equal(aliceClosed, null, 'touchPeer (WS Pong / SSE heartbeat) must keep healthy idle peer alive');
  leaveAttacker();
  leaveAlice();

  // 10d. Public share isolates internal team comments by default, and strips internal mentions[].userId when exposeInternalComments is opted in
  const baseProj = makeBaseProject({
    comments: [
      {
        id: 'c-pub-1',
        filePath: 'index.html',
        author: 'Owner',
        authorUserId: 'usr-internal-owner',
        role: 'Owner',
        elementId: 'e1',
        elementLabel: 'Hero',
        body: '@Bob check this',
        mentions: [{ userId: 'usr-internal-bob', name: 'Bob' }],
        status: 'open',
        createdAt: new Date().toISOString(),
      },
    ],
  });
  const sanitizedDefault = sanitizePublicProject(baseProj);
  assert.equal(
    sanitizedDefault.comments.length,
    0,
    'Internal workspace comments must be hidden from public share by default'
  );
  const sanitizedOptIn = sanitizePublicProject({
    ...baseProj,
    shareConfig: { exposeInternalComments: true },
  });
  assert.equal(sanitizedOptIn.comments[0]?.mentions?.[0]?.userId, '');
  assert.equal(sanitizedOptIn.comments[0]?.mentions?.[0]?.name, 'Bob');

  // 10e. Mentions edge cases: trailing period, repeated spaced names, case-insensitive non-splitting highlight
  assert.deepEqual(extractMentionTokens('Please check @Alice.'), ['Alice']);
  const segs = parseCommentTextSegments('@AliceWu and @alice wu: check', [
    { userId: '1', name: 'Alice' },
    { userId: '2', name: 'Alice Wu' },
  ]);
  assert.equal(
    segs.some((s) => s.kind === 'mention' && s.mentionName === 'AliceWu'),
    true,
    '@AliceWu must stay intact and not split into @Alice + Wu'
  );
  assert.equal(
    segs.some((s) => s.kind === 'mention' && s.mentionName?.toLowerCase() === 'alice wu'),
    true,
    'Case-insensitive spaced mention @alice wu must highlight cleanly'
  );
  const resolvedSpaced = resolveMentionedMembers({
    body: 'foo@Alice Wu bar @Alice Wu: please look',
    workspaceMembers: [{ userId: 'u-aw', name: 'Alice Wu', email: 'aw@test.io' }],
  });
  assert.equal(resolvedSpaced.length, 1);
  assert.equal(resolvedSpaced[0].userId, 'u-aw');

  // 10f. End-to-end API hardening: Origin header poisoning blocked on forgot-password + kick prunes notifications + transfer-ownership notifies new owner
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
    },
    async () => {
      const regA = await authRegisterPost(
        makeReq('http://localhost:3000/api/auth/register', {
          body: { name: 'Alice', email: 'alice@sec.test', password: 'password123' },
        })
      );
      const cookieA = extractSessionCookie(regA);
      const userA = ((await regA.json()) as { user: AuthUser }).user;

      const regB = await authRegisterPost(
        makeReq('http://localhost:3000/api/auth/register', {
          body: { name: 'Bob', email: 'bob@sec.test', password: 'password123' },
        })
      );
      const cookieB = extractSessionCookie(regB);
      const userB = ((await regB.json()) as { user: AuthUser }).user;

      // Origin poisoning attempt on forgot-password
      const forgotRes = await forgotPasswordPost(
        makeReq('http://localhost:3000/api/auth/forgot-password', {
          body: { email: 'alice@sec.test' },
          headers: { host: 'localhost:3000', origin: 'https://evil-phishing.test' },
        })
      );
      assert.equal(forgotRes.status, 200);
      const outbox = await readLocalMailOutbox();
      const resetMail = outbox.find((m) => m.kind === 'password_reset' && m.to === 'alice@sec.test');
      assert.ok(resetMail?.meta?.resetUrl?.startsWith('http://localhost:3000/reset-password?token='));
      assert.ok(!resetMail?.meta?.resetUrl?.includes('evil-phishing.test'));

      // Add Bob to Alice's workspace -> Bob gets member_added notification -> kick Bob -> Bob's notifications for that workspace are pruned!
      const addRes = await membersPost(
        makeReq(`http://localhost:3000/api/workspaces/${userA.workspaceId}/members`, {
          cookie: cookieA,
          body: { email: 'bob@sec.test', role: 'editor' },
        }),
        { params: Promise.resolve({ id: userA.workspaceId }) }
      );
      assert.equal(addRes.status, 201);
      const beforeKickNotifs = (await (
        await notificationsGet(makeReq('http://localhost:3000/api/notifications', { cookie: cookieB }))
      ).json()) as { notifications: NotificationRecord[] };
      assert.equal(beforeKickNotifs.notifications.length, 1);

      const kickRes = await memberDeleteRoute(
        makeReq(`http://localhost:3000/api/workspaces/${userA.workspaceId}/members/${userB.id}`, {
          method: 'DELETE',
          cookie: cookieA,
        }),
        { params: Promise.resolve({ id: userA.workspaceId, userId: userB.id }) }
      );
      assert.equal(kickRes.status, 200);
      const afterKickNotifs = (await (
        await notificationsGet(makeReq('http://localhost:3000/api/notifications', { cookie: cookieB }))
      ).json()) as { notifications: NotificationRecord[] };
      assert.equal(
        afterKickNotifs.notifications.filter((n) => n.workspaceId === userA.workspaceId).length,
        0,
        'Kicked member must have workspace-scoped notifications pruned'
      );

      // Re-add Bob & transfer ownership -> Bob receives ownership transfer notification
      await membersPost(
        makeReq(`http://localhost:3000/api/workspaces/${userA.workspaceId}/members`, {
          cookie: cookieA,
          body: { email: 'bob@sec.test', role: 'admin' },
        }),
        { params: Promise.resolve({ id: userA.workspaceId }) }
      );
      const xferRes = await memberRolePatch(
        makeReq(`http://localhost:3000/api/workspaces/${userA.workspaceId}/members/${userB.id}`, {
          method: 'PATCH',
          cookie: cookieA,
          body: { action: 'transfer-ownership' },
        }),
        { params: Promise.resolve({ id: userA.workspaceId, userId: userB.id }) }
      );
      assert.equal(xferRes.status, 200);
      const afterXferNotifs = (await (
        await notificationsGet(makeReq('http://localhost:3000/api/notifications', { cookie: cookieB }))
      ).json()) as { notifications: NotificationRecord[] };
      assert.ok(
        afterXferNotifs.notifications.some((n) => n.type === 'role_changed' && n.title.includes('所有权转让')),
        'Ownership transfer must create a real-time role_changed notification for the new owner'
      );
    }
  );
});
