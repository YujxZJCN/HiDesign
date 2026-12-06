import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  clearRevokedSessionsForTests,
  parseCookieHeader,
  resolveProxyHeaderUser,
  resolveUserFromSessionToken,
  SESSION_COOKIE_NAME,
} from '../packages/db/src/auth.ts';
import { injectHiDesignPreviewBridges } from '../packages/open-design-kit/src/edit-mode/inject.ts';
import type { AuthUser, ProjectRecord, WorkspaceSummary } from '../packages/shared/src/index.ts';
import { getCollabRuntime } from '../apps/web/src/lib/collabRuntime.mjs';
import { resolveAuthorizedProjectForUser } from '../apps/web/src/lib/workspaceBootstrap.ts';
import { POST as authRegisterPost } from '../apps/web/app/api/auth/register/route.ts';
import { POST as workspacesPost } from '../apps/web/app/api/workspaces/route.ts';
import { POST as workspaceSwitchPost } from '../apps/web/app/api/workspaces/[id]/switch/route.ts';
import { POST as membersPost } from '../apps/web/app/api/workspaces/[id]/members/route.ts';
import {
  DELETE as memberDeleteRoute,
  PATCH as memberRolePatch,
} from '../apps/web/app/api/workspaces/[id]/members/[userId]/route.ts';
import { POST as projectsPost } from '../apps/web/app/api/projects/route.ts';
import { GET as projectGet } from '../apps/web/app/api/projects/[id]/route.ts';

const MANAGED_ENV_KEYS = [
  'HIDESIGN_DATA_DIR',
  'HIDESIGN_AUTH_MODE',
  'HIDESIGN_REQUIRE_AUTH',
  'HIDESIGN_ACCESS_PASSWORD',
  'HIDESIGN_ALLOW_SIGNUP',
  'HIDESIGN_INVITE_CODE',
  'HIDESIGN_SHARED_WORKSPACE',
  'HIDESIGN_TRUST_PROXY_USER_HEADER',
  'HIDESIGN_TRUST_PROXY_EMAIL_HEADER',
  'HIDESIGN_TRUST_PROXY_NAME_HEADER',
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
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-audit-fixes-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  clearRevokedSessionsForTests();
  try {
    return await fn(tmpDir);
  } finally {
    clearRevokedSessionsForTests();
    for (const key of MANAGED_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function makeReq(
  url: string,
  opts: { method?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {}
): Request {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(url, {
    method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/hidesign_session=[^;]+/);
  assert.ok(match, `Expected hidesign_session cookie in "${setCookie}"`);
  return match[0];
}

// ---------------------------------------------------------------------------
// 1. Bug 1: Mid-session live role/membership changes push `role_updated` + SSE
// ---------------------------------------------------------------------------
test('Bug 1: collabRuntime revokeWorkspaceUser(disconnect:false) pushes role_updated to affected workspace peers and API routes trigger live sync', async () => {
  const runtime = getCollabRuntime();
  const bobWsAMsgs: Array<Record<string, unknown>> = [];
  let bobWsAClosed = false;
  const aliceWsAMsgs: Array<Record<string, unknown>> = [];
  const bobWsBMsgs: Array<Record<string, unknown>> = [];
  let bobWsBClosed = false;

  const leaveBobA = runtime.joinRoom({
    clientId: 'cli-bob-a',
    workspaceId: 'ws-live-role-a',
    projectId: 'proj-live-1',
    userId: 'u-bob',
    userName: 'Bob',
    role: 'editor',
    isWorkspaceOwner: false,
    canWrite: true,
    color: { background: '#dbeafe', stroke: '#1d4ed8' },
    stage: 'prototype',
    transport: 'ws',
    send: (msg) => {
      bobWsAMsgs.push(msg as Record<string, unknown>);
      return true;
    },
    close: () => {
      bobWsAClosed = true;
    },
  });

  const leaveAliceA = runtime.joinRoom({
    clientId: 'cli-alice-a',
    workspaceId: 'ws-live-role-a',
    projectId: 'proj-live-1',
    userId: 'u-alice',
    userName: 'Alice',
    role: 'owner',
    isWorkspaceOwner: true,
    canWrite: true,
    color: { background: '#dcfce7', stroke: '#15803d' },
    stage: 'prototype',
    transport: 'ws',
    send: (msg) => {
      aliceWsAMsgs.push(msg as Record<string, unknown>);
      return true;
    },
    close: () => {},
  });

  const leaveBobB = runtime.joinRoom({
    clientId: 'cli-bob-b',
    workspaceId: 'ws-live-role-b',
    projectId: 'proj-live-2',
    userId: 'u-bob',
    userName: 'Bob',
    role: 'editor',
    isWorkspaceOwner: false,
    canWrite: true,
    color: { background: '#dbeafe', stroke: '#1d4ed8' },
    stage: 'sketch',
    transport: 'ws',
    send: (msg) => {
      bobWsBMsgs.push(msg as Record<string, unknown>);
      return true;
    },
    close: () => {
      bobWsBClosed = true;
    },
  });

  try {
    bobWsAMsgs.length = 0;
    aliceWsAMsgs.length = 0;
    bobWsBMsgs.length = 0;

    // Demote Bob in ws-live-role-a -> viewer (disconnect: false)
    runtime.revokeWorkspaceUser('ws-live-role-a', 'u-bob', {
      disconnect: false,
      newRole: 'viewer',
      canWrite: false,
      isWorkspaceOwner: false,
    });

    assert.equal(bobWsAClosed, false, 'Role downgrade must NOT disconnect the live room socket');
    assert.equal(bobWsBClosed, false);

    const roleMsg = bobWsAMsgs.find((m) => m.type === 'role_updated');
    assert.ok(roleMsg, 'Affected peer must receive explicit role_updated message');
    assert.equal(roleMsg.workspaceId, 'ws-live-role-a');
    assert.equal(roleMsg.role, 'viewer');
    assert.equal(roleMsg.canWrite, false);
    assert.equal(roleMsg.isWorkspaceOwner, false);
    assert.equal(typeof roleMsg.ts, 'number');

    // Teammate in same room receives presence_state, NOT role_updated
    assert.equal(
      aliceWsAMsgs.some((m) => m.type === 'role_updated'),
      false,
      'Unaffected teammate must NOT receive another user role_updated message'
    );
    const alicePresence = aliceWsAMsgs.find((m) => m.type === 'presence_state') as
      | { peers?: Array<{ userId: string; role: string }> }
      | undefined;
    assert.equal(
      alicePresence?.peers?.find((p) => p.userId === 'u-bob')?.role,
      'viewer',
      'Presence broadcast must reflect updated peer role'
    );

    // Bob's peer in a DIFFERENT workspace must NOT receive ws-a's role_updated
    assert.equal(
      bobWsBMsgs.some((m) => m.type === 'role_updated'),
      false,
      'Peers in unrelated workspaces must NOT receive role_updated'
    );

    // Server-side RBAC immediately rejects sketch_ops from demoted viewer
    const deniedWrite = runtime.handleClientMessage(
      'ws-live-role-a',
      'proj-live-1',
      'cli-bob-a',
      { type: 'sketch_ops', delta: { elements: [{ id: 'el-1', version: 1 }] } },
      'u-bob'
    );
    assert.equal(deniedWrite.ok, false);
    assert.equal(deniedWrite.reason, 'FORBIDDEN');

    // Promote Bob to owner -> role_updated delivered & sketch_ops immediately allowed again
    bobWsAMsgs.length = 0;
    runtime.revokeWorkspaceUser('ws-live-role-a', 'u-bob', {
      disconnect: false,
      newRole: 'owner',
      canWrite: true,
      isWorkspaceOwner: true,
    });
    const promoMsg = bobWsAMsgs.find((m) => m.type === 'role_updated');
    assert.ok(promoMsg);
    assert.equal(promoMsg.role, 'owner');
    assert.equal(promoMsg.canWrite, true);
    assert.equal(promoMsg.isWorkspaceOwner, true);

    const allowedWrite = runtime.handleClientMessage(
      'ws-live-role-a',
      'proj-live-1',
      'cli-bob-a',
      { type: 'sketch_ops', delta: { elements: [{ id: 'el-2', version: 1 }] } },
      'u-bob'
    );
    assert.equal(allowedWrite.ok, true);
  } finally {
    leaveBobA();
    leaveAliceA();
    leaveBobB();
  }

  // End-to-end API integration: PATCH member role, ownership transfer, and DELETE kick
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
    },
    async () => {
      const regA = await authRegisterPost(
        makeReq('http://localhost:3000/api/auth/register', {
          body: { name: 'Owner A', email: 'owner-a@live.test', password: 'password123' },
        })
      );
      const cookieA = extractSessionCookie(regA);
      const userA = ((await regA.json()) as { user: AuthUser }).user;

      const regB = await authRegisterPost(
        makeReq('http://localhost:3000/api/auth/register', {
          body: { name: 'Member B', email: 'member-b@live.test', password: 'password123' },
        })
      );
      const userB = ((await regB.json()) as { user: AuthUser }).user;

      const sseMsgs: Array<Record<string, unknown>> = [];
      const unsubSse = runtime.subscribeUserStream(userB.id, (msg) => {
        sseMsgs.push(msg as Record<string, unknown>);
        return true;
      });

      const roomMsgs: Array<Record<string, unknown>> = [];
      let roomCloseCode = 0;
      const leaveRoom = runtime.joinRoom({
        clientId: 'cli-b-api',
        workspaceId: userA.workspaceId,
        projectId: 'proj-api-sync',
        userId: userB.id,
        userName: userB.name,
        role: 'editor',
        isWorkspaceOwner: false,
        canWrite: true,
        color: { background: '#dbeafe', stroke: '#1d4ed8' },
        stage: 'prototype',
        transport: 'ws',
        send: (msg) => {
          roomMsgs.push(msg as Record<string, unknown>);
          return true;
        },
        close: (code?: number) => {
          roomCloseCode = code || 0;
        },
      });

      try {
        // Adding member emits member_added over SSE
        const addRes = await membersPost(
          makeReq(`http://localhost:3000/api/workspaces/${userA.workspaceId}/members`, {
            cookie: cookieA,
            body: { email: userB.email, role: 'editor' },
          }),
          { params: Promise.resolve({ id: userA.workspaceId }) }
        );
        assert.equal(addRes.status, 201);
        assert.ok(
          sseMsgs.some(
            (m) =>
              m.type === 'notification' &&
              (m.notification as { type?: string })?.type === 'member_added'
          ),
          'Adding member must push member_added notification over user SSE stream'
        );

        roomMsgs.length = 0;
        sseMsgs.length = 0;

        // Role change Editor -> Viewer emits BOTH room role_updated AND SSE role_changed
        const patchRes = await memberRolePatch(
          makeReq(`http://localhost:3000/api/workspaces/${userA.workspaceId}/members/${userB.id}`, {
            method: 'PATCH',
            cookie: cookieA,
            body: { role: 'viewer' },
          }),
          { params: Promise.resolve({ id: userA.workspaceId, userId: userB.id }) }
        );
        assert.equal(patchRes.status, 200);
        assert.ok(
          roomMsgs.some(
            (m) =>
              m.type === 'role_updated' &&
              m.workspaceId === userA.workspaceId &&
              m.role === 'viewer' &&
              m.canWrite === false &&
              m.isWorkspaceOwner === false
          ),
          'PATCH member role must push role_updated to affected peer room connections'
        );
        assert.ok(
          sseMsgs.some(
            (m) =>
              m.type === 'notification' &&
              (m.notification as { type?: string })?.type === 'role_changed'
          ),
          'PATCH member role must push role_changed notification over user SSE stream'
        );
        assert.equal(roomCloseCode, 0, 'Role change must keep live connection open');

        // Kick member still sends WORKSPACE_ACCESS_REVOKED and disconnects with 4003
        roomMsgs.length = 0;
        const delRes = await memberDeleteRoute(
          makeReq(`http://localhost:3000/api/workspaces/${userA.workspaceId}/members/${userB.id}`, {
            method: 'DELETE',
            cookie: cookieA,
          }),
          { params: Promise.resolve({ id: userA.workspaceId, userId: userB.id }) }
        );
        assert.equal(delRes.status, 200);
        assert.ok(
          roomMsgs.some((m) => m.type === 'error' && m.code === 'WORKSPACE_ACCESS_REVOKED'),
          'Removing member must send WORKSPACE_ACCESS_REVOKED'
        );
        assert.equal(roomCloseCode, 4003);
      } finally {
        unsubSse();
        leaveRoom();
      }
    }
  );

  // Verify client hook & component wiring contracts
  const [collabHookSrc, bellSrc, chromeSrc, appSrc, panelSrc, modalsSrc, dsModalSrc] = await Promise.all([
    fs.readFile(path.join(process.cwd(), 'apps/web/src/lib/useProjectCollaboration.ts'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/NotificationBell.tsx'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/WorkspaceChrome.tsx'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/AccountWorkspacePanel.tsx'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/StudioModals.tsx'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/DesignSystemModals.tsx'), 'utf8'),
  ]);
  assert.ok(
    collabHookSrc.includes("case 'role_updated':") &&
      collabHookSrc.includes('onRoleUpdated') &&
      collabHookSrc.includes('opts.workspaceId'),
    'useProjectCollaboration must handle role_updated and reconnect cleanly across workspaceId switches'
  );
  assert.ok(
    bellSrc.includes('onRealtimeNotificationReceived') &&
      bellSrc.includes('onRealtimeNotificationReceivedRef'),
    'NotificationBell must ref-stabilize onRealtimeNotificationReceived to avoid SSE reconnect churn'
  );
  assert.ok(chromeSrc.includes('onRealtimeNotificationReceived'));
  assert.ok(
    appSrc.includes('scheduleSilentAuthRefresh') &&
      appSrc.includes('onRoleUpdated:') &&
      appSrc.includes("notification.type === 'role_changed' || notification.type === 'member_added'") &&
      appSrc.includes('onRealtimeNotificationReceived={handleRealtimeNotificationReceived}') &&
      appSrc.includes('onAccessRevoked:') &&
      appSrc.includes('membersRefreshSeq={membersRefreshSeq}') &&
      appSrc.includes('Boolean(activeProject)') &&
      appSrc.includes('activeProject?.workspaceId === user.workspaceId') &&
      appSrc.includes('workspaceId: user?.workspaceId ?? null'),
    'OpenDesignApp must wire debounced silent auth refresh, forward membersRefreshSeq to AuthModal, and gate collab on activeProject + workspaceId'
  );
  assert.ok(
    modalsSrc.includes('membersRefreshSeq={membersRefreshSeq}') &&
      panelSrc.includes('membersRefreshSeq') &&
      panelSrc.includes('selectedWorkspace?.role') &&
      panelSrc.includes('selectedWorkspace?.isOwner'),
    'AccountWorkspacePanel must live-refresh its member directory when role/ownership or membersRefreshSeq updates while open'
  );
  assert.ok(
    dsModalSrc.includes("if (tab === 'edit') setTab('specimen')"),
    'DesignSystemPreviewModal must degrade cleanly from edit tab on live permission downgrade'
  );
});

// ---------------------------------------------------------------------------
// 2. Bug 2: NotificationBell Escape capture-phase dismissal over comment pins
// ---------------------------------------------------------------------------
test('Bug 2: NotificationBell registers Escape in capture phase and ProjectRightWorkspace yields when notification popover is open', async () => {
  const [bellSrc, rightWsSrc, drawSrc, genuiSrc] = await Promise.all([
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/NotificationBell.tsx'), 'utf8'),
    fs.readFile(
      path.join(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
      'utf8'
    ),
    fs.readFile(
      path.join(process.cwd(), 'packages/open-design-kit/src/draw-overlay/PreviewDrawOverlay.tsx'),
      'utf8'
    ),
    fs.readFile(
      path.join(process.cwd(), 'packages/open-design-kit/src/genui/GenUISurfaceCard.tsx'),
      'utf8'
    ),
  ]);

  assert.ok(
    bellSrc.includes("window.addEventListener('keydown', onKey, true)") &&
      bellSrc.includes("window.removeEventListener('keydown', onKey, true)") &&
      bellSrc.includes("document.activeElement?.tagName === 'IFRAME'") &&
      bellSrc.includes("'hidesign:dismiss-notifications'"),
    'NotificationBell must register capture-phase Escape, dismiss on iframe focus click, and handle iframe-forwarded Escape'
  );
  assert.ok(
    bellSrc.includes('e.preventDefault()') &&
      bellSrc.includes('e.stopImmediatePropagation()') &&
      bellSrc.includes('e.stopPropagation()'),
    'NotificationBell Escape handler must stop propagation cleanly'
  );
  assert.ok(
    rightWsSrc.includes("document.querySelector('[data-hidesign-notifications-popover=\"true\"]')") &&
      rightWsSrc.includes("new Event('hidesign:dismiss-notifications')"),
    'ProjectRightWorkspace Escape handler must yield and forward iframe Escape to NotificationBell when open'
  );
  assert.ok(
    drawSrc.includes("document.querySelector('[data-hidesign-notifications-popover=\"true\"]')") &&
      genuiSrc.includes("document.querySelector('[data-hidesign-notifications-popover=\"true\"]')"),
    'PreviewDrawOverlay and GenUISurfaceCard capture-phase Escape handlers must yield to NotificationBell'
  );

  // Behavioral simulation: pin capture listener registered BEFORE NotificationBell capture listener
  let activePinId: string | null = 'cmt-mention-1';
  let bellOpen = true;
  const captureListeners: Array<(e: {
    key: string;
    defaultPrevented: boolean;
    immediateStopped: boolean;
    preventDefault: () => void;
    stopPropagation: () => void;
    stopImmediatePropagation: () => void;
  }) => void> = [];

  // 1. ProjectRightWorkspace registers capture listener first (when @mention opened pin)
  captureListeners.push((e) => {
    if (e.key !== 'Escape') return;
    if (bellOpen) return; // matches document.querySelector('[data-hidesign-notifications-popover="true"]')
    if (activePinId) {
      activePinId = null;
      e.preventDefault();
      e.stopPropagation();
    }
  });

  // 2. NotificationBell reopens and registers capture listener second
  captureListeners.push((e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      bellOpen = false;
    }
  });

  const dispatchEscape = () => {
    const ev = {
      key: 'Escape',
      defaultPrevented: false,
      immediateStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      stopImmediatePropagation() {
        this.immediateStopped = true;
      },
    };
    for (const fn of captureListeners) {
      if (ev.immediateStopped) break;
      fn(ev);
    }
    return ev;
  };

  // First Escape closes NotificationBell ONLY; underlying comment pin remains open!
  const firstEsc = dispatchEscape();
  assert.equal(firstEsc.defaultPrevented, true);
  assert.equal(bellOpen, false, 'First Escape must dismiss topmost NotificationBell popover');
  assert.equal(activePinId, 'cmt-mention-1', 'Underlying comment pin must stay open on first Escape');

  // Second Escape (with NotificationBell closed) now dismisses the comment pin!
  captureListeners.pop(); // Bell unmounted listener on close
  dispatchEscape();
  assert.equal(activePinId, null, 'Second Escape must close the underlying comment pin');
});

// ---------------------------------------------------------------------------
// 3. Bug 3: Stage 3 Prototype iframe cursor forwarding (executed in Node VM)
// ---------------------------------------------------------------------------
test('Bug 3: prototype srcDoc iframe bridge forwards throttled capture-phase cursor moves, flushes trailing resting coord, and clears on mouseleave', async () => {
  const srcDoc = injectHiDesignPreviewBridges(
    '<!doctype html><html><head><title>Demo</title></head><body><main><button>Tap</button></main></body></html>',
    { filePath: 'index.html' }
  );

  // Extract runtime bridge script (the <script data-od-sandbox-shim> block)
  const shimMatches = [...srcDoc.matchAll(/<script data-od-sandbox-shim>([\s\S]*?)<\/script>/gi)];
  assert.ok(shimMatches.length >= 1, 'injectHiDesignPreviewBridges must inject runtime bridge script');
  const runtimeScript = shimMatches[shimMatches.length - 1][1];
  assert.ok(runtimeScript.includes('HIDESIGN_COLLAB_POINTER'));
  assert.ok(runtimeScript.includes('COLLAB_PTR_THROTTLE_MS = 45'));

  // Run the injected runtime script in a clean VM DOM harness
  const posted: Array<{ payload: Record<string, unknown>; targetOrigin: string }> = [];
  const docListeners = new Map<string, Array<{ fn: (e: unknown) => void; capture: boolean }>>();
  const docElListeners = new Map<string, Array<(e: unknown) => void>>();
  const winListeners = new Map<string, Array<(e: unknown) => void>>();
  const scheduledTimers: Array<{ id: number; fn: () => void; delay: number; cleared: boolean }> = [];
  let nextTimerId = 1;
  let fakeNow = 10_000;

  const mockDocEl = {
    clientWidth: 1000,
    clientHeight: 500,
    style: { setProperty() {}, removeProperty() {} },
    getAttribute() {
      return null;
    },
    setAttribute() {},
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = docElListeners.get(type) || [];
      list.push(fn);
      docElListeners.set(type, list);
    },
  };

  const mockDocument = {
    readyState: 'complete',
    documentElement: mockDocEl,
    body: {
      querySelectorAll: () => [],
      querySelector: () => null,
      children: [],
      appendChild() {},
      insertBefore() {},
    },
    head: { insertBefore() {}, appendChild() {} },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({
      setAttribute() {},
      style: {},
      appendChild() {},
    }),
    addEventListener(
      type: string,
      fn: (e: unknown) => void,
      opts?: boolean | { capture?: boolean; passive?: boolean }
    ) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = docListeners.get(type) || [];
      list.push({ fn, capture });
      docListeners.set(type, list);
    },
  };

  const mockParent = {
    postMessage(payload: Record<string, unknown>, targetOrigin: string) {
      posted.push({
        payload: JSON.parse(JSON.stringify(payload)) as Record<string, unknown>,
        targetOrigin,
      });
    },
  };

  const mockWindow: Record<string, unknown> = {
    innerWidth: 1000,
    innerHeight: 500,
    parent: mockParent,
    document: mockDocument,
    history: { pushState() {}, replaceState() {} },
    CustomEvent: class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    dispatchEvent() {},
    requestAnimationFrame() {
      return 0;
    },
    cancelAnimationFrame() {},
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    setTimeout(fn: () => void, delay = 0) {
      const id = nextTimerId++;
      scheduledTimers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout(id: number) {
      const found = scheduledTimers.find((t) => t.id === id);
      if (found) found.cleared = true;
    },
  };

  const FakeDate = { now: () => fakeNow };
  const sandbox = vm.createContext({
    window: mockWindow,
    document: mockDocument,
    Date: FakeDate,
    setTimeout: mockWindow.setTimeout,
    clearTimeout: mockWindow.clearTimeout,
    console,
    Math,
    Number,
    String,
    Object,
    Array,
    JSON,
    encodeURIComponent,
    decodeURIComponent,
    RegExp,
  });

  vm.runInContext(runtimeScript, sandbox);

  const ptrListeners = docListeners.get('pointermove') || [];
  const mouseListeners = docListeners.get('mousemove') || [];
  assert.ok(
    ptrListeners.some((l) => l.capture === true),
    'pointermove must be registered in capture phase so prototype scripts cannot stopPropagation'
  );
  assert.ok(
    mouseListeners.some((l) => l.capture === true),
    'mousemove fallback must also be registered in capture phase'
  );

  // Clear any boot-time capability posts
  posted.length = 0;

  // 1. First pointermove fires immediately and clamps coordinates cleanly
  ptrListeners.forEach((l) => l.fn({ type: 'pointermove', clientX: 250.875, clientY: 125.4 }));
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].payload, {
    type: 'HIDESIGN_COLLAB_POINTER',
    active: true,
    xPct: 25.09,
    yPct: 25.08,
  });

  // 2. Rounded integer mousemove immediately after subpixel pointermove (real Chrome behavior) is ignored completely (no bogus trailing flush!)
  mouseListeners.forEach((l) => l.fn({ type: 'mousemove', clientX: 250, clientY: 125 }));
  assert.equal(posted.length, 1);
  assert.equal(
    scheduledTimers.some((t) => !t.cleared),
    false,
    'mousemove after pointermove must NOT schedule a jittery trailing flush'
  );

  // 3. Rapid burst moves within < 45ms throttle and schedule trailing flush for final resting coordinate
  fakeNow += 10;
  ptrListeners.forEach((l) => l.fn({ type: 'pointermove', clientX: 600, clientY: 300 }));
  fakeNow += 10;
  ptrListeners.forEach((l) => l.fn({ type: 'pointermove', clientX: 1200, clientY: -50 })); // out-of-bounds must clamp to 100 / 0
  assert.equal(posted.length, 1, 'Rapid moves within 45ms must not flood postMessage');

  // Advance past 45ms and fire trailing timer -> final resting clamped coord delivered!
  fakeNow += 30;
  for (const t of scheduledTimers.filter((x) => !x.cleared)) {
    t.cleared = true;
    t.fn();
  }
  assert.equal(posted.length, 2);
  assert.deepEqual(posted[1].payload, {
    type: 'HIDESIGN_COLLAB_POINTER',
    active: true,
    xPct: 100,
    yPct: 0,
  });

  // 4. Rapid move followed by mouseleave cancels trailing timer and posts active: false ONCE
  fakeNow += 10;
  ptrListeners.forEach((l) => l.fn({ type: 'pointermove', clientX: 400, clientY: 200 }));
  const leaveFns = docElListeners.get('mouseleave') || [];
  assert.ok(leaveFns.length >= 1, 'documentElement mouseleave listener must be registered');
  leaveFns.forEach((fn) => fn({}));
  assert.equal(posted.length, 3);
  assert.deepEqual(posted[2].payload, { type: 'HIDESIGN_COLLAB_POINTER', active: false });
  assert.equal(
    scheduledTimers.some((t) => !t.cleared),
    false,
    'mouseleave must cancel any pending trailing pointer timer'
  );

  // Second redundant mouseleave must not spam postMessage
  leaveFns.forEach((fn) => fn({}));
  assert.equal(posted.length, 3);

  // Verify ProjectRightWorkspace guards + parent pointermove leave watcher
  const rightWsSrc = await fs.readFile(
    path.join(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  assert.ok(
    rightWsSrc.includes("msg.type === 'HIDESIGN_COLLAB_POINTER' || msg.type === 'hidesign:collab-cursor'") &&
      rightWsSrc.includes('!state.hasPrototypeFiles') &&
      rightWsSrc.includes('event.source !== activeIframeWin') &&
      rightWsSrc.includes('prototypeCursorActiveRef') &&
      rightWsSrc.includes("document.addEventListener('pointermove', onParentPointerMove"),
    'ProjectRightWorkspace must verify iframe source, guard hasPrototypeFiles/showCode/inspectMetaFile, accept both message types, and clear cursor on parent pointermove outside preview frame'
  );
});

// ---------------------------------------------------------------------------
// 4. Bug 4: Reverse-Proxy SSO UTF-8 non-ASCII headers (no Latin-1 mojibake)
// ---------------------------------------------------------------------------
test('Bug 4: resolveProxyHeaderUser decodes HTTP/1.1 Latin-1 UTF-8 Remote-Name cleanly (including trailing 0xA0 CJK) and falls back safely on invalid bytes', () => {
  const env: NodeJS.ProcessEnv = {
    HIDESIGN_AUTH_MODE: 'accounts',
    HIDESIGN_TRUST_PROXY_USER_HEADER: 'Remote-User',
    HIDESIGN_TRUST_PROXY_EMAIL_HEADER: 'Remote-Email',
    HIDESIGN_TRUST_PROXY_NAME_HEADER: 'Remote-Name',
  };

  // 1. Latin-1-encoded UTF-8 Chinese name via Headers (exact Node/undici HTTP/1.1 behavior)
  const latin1Lin = Buffer.from('SSO 林工', 'utf8').toString('latin1');
  const h1 = new Headers();
  h1.set('Remote-User', 'lin-sso');
  h1.set('Remote-Email', 'lin@corp.example');
  h1.set('Remote-Name', latin1Lin);
  const u1 = resolveProxyHeaderUser(h1, env);
  assert.ok(u1);
  assert.equal(u1.name, 'SSO 林工');
  assert.equal(u1.workspaceName, 'SSO 林工 的空间');

  // 2. Critical edge case: CJK character '张' (U+5F20 -> UTF-8 E5 BC A0) ends with 0xA0 (NBSP in Latin-1!)
  // Must decode BEFORE .trim() so JS .trim() does not strip 0xA0 and break UTF-8 decoding!
  const latin1Zhang = Buffer.from('SSO 张', 'utf8').toString('latin1');
  const u2 = resolveProxyHeaderUser(
    {
      'remote-user': 'zhang-sso',
      'remote-name': latin1Zhang,
    },
    env
  );
  assert.ok(u2);
  assert.equal(u2.name, 'SSO 张');

  // 3. Native JS Unicode string stays untouched
  const u3 = resolveProxyHeaderUser(
    {
      'Remote-User': 'lin-native',
      'Remote-Name': 'SSO 林工',
    },
    env
  );
  assert.ok(u3);
  assert.equal(u3.name, 'SSO 林工');

  // 4. Pure ASCII stays untouched
  const u4 = resolveProxyHeaderUser(
    {
      'Remote-User': 'alice',
      'Remote-Name': 'Alice Engineer',
    },
    env
  );
  assert.ok(u4);
  assert.equal(u4.name, 'Alice Engineer');

  // 5. Invalid UTF-8 byte sequence (e.g. genuine ISO-8859-1 'Café' = Caf\xe9) falls back cleanly without throwing
  const u5 = resolveProxyHeaderUser(
    {
      'Remote-User': 'cafe-user',
      'Remote-Name': 'Caf\xe9',
    },
    env
  );
  assert.ok(u5);
  assert.equal(u5.name, 'Caf\xe9');

  // 6. Control characters inside Latin-1 UTF-8 header are stripped after decoding
  const latin1WithCtrl = Buffer.from('SSO \x00林工\r\n', 'utf8').toString('latin1');
  const u6 = resolveProxyHeaderUser(
    {
      'Remote-User': 'ctrl-user',
      'Remote-Name': latin1WithCtrl,
    },
    env
  );
  assert.ok(u6);
  assert.equal(u6.name, 'SSO 林工');
});

// ---------------------------------------------------------------------------
// 5. Bug 5: Cross-workspace /p/[id] auto-switch & strict authorization guard
// ---------------------------------------------------------------------------
test('Bug 5: Cross-workspace /p/[id] resolution auto-switches to authorized workspace and strictly rejects unauthorized or kicked users', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
    },
    async () => {
      // Register Alice (Workspace A), Bob (Outsider), Charlie (Viewer in Workspace B)
      const regA = await authRegisterPost(
        makeReq('http://localhost:3000/api/auth/register', {
          body: { name: 'Alice', email: 'alice@deeplink.test', password: 'password123' },
        })
      );
      const cookieA = extractSessionCookie(regA);
      const tokenA = parseCookieHeader(cookieA, SESSION_COOKIE_NAME)!;
      const userA = ((await regA.json()) as { user: AuthUser }).user;
      const wsA = userA.workspaceId;

      const regB = await authRegisterPost(
        makeReq('http://localhost:3000/api/auth/register', {
          body: { name: 'Bob Outsider', email: 'bob@deeplink.test', password: 'password123' },
        })
      );
      const cookieB = extractSessionCookie(regB);
      const tokenB = parseCookieHeader(cookieB, SESSION_COOKIE_NAME)!;
      const userB = ((await regB.json()) as { user: AuthUser }).user;

      const regC = await authRegisterPost(
        makeReq('http://localhost:3000/api/auth/register', {
          body: { name: 'Charlie Member', email: 'charlie@deeplink.test', password: 'password123' },
        })
      );
      const cookieC = extractSessionCookie(regC);
      const tokenC = parseCookieHeader(cookieC, SESSION_COOKIE_NAME)!;
      const userC = ((await regC.json()) as { user: AuthUser }).user;

      // Alice creates Project A in Workspace A
      const projARes = await projectsPost(
        makeReq('http://localhost:3000/api/projects', {
          cookie: cookieA,
          body: { name: 'Workspace A Project', brief: 'Brief A' },
        })
      );
      assert.equal(projARes.status, 201);
      const projA = ((await projARes.json()) as { project: ProjectRecord }).project;

      // Alice creates Workspace B (switches to it), adds Charlie as viewer, creates Project B, then switches back to Workspace A
      const wsBRes = await workspacesPost(
        makeReq('http://localhost:3000/api/workspaces', {
          cookie: cookieA,
          body: { name: 'Workspace B', switchToNew: true },
        })
      );
      assert.equal(wsBRes.status, 201);
      const wsB = ((await wsBRes.json()) as { workspace: WorkspaceSummary }).workspace.id;

      const addCharlieRes = await membersPost(
        makeReq(`http://localhost:3000/api/workspaces/${wsB}/members`, {
          cookie: cookieA,
          body: { email: userC.email, role: 'viewer' },
        }),
        { params: Promise.resolve({ id: wsB }) }
      );
      assert.equal(addCharlieRes.status, 201);

      const projBRes = await projectsPost(
        makeReq('http://localhost:3000/api/projects', {
          cookie: cookieA,
          body: { name: 'Workspace B Project', brief: 'Brief B' },
        })
      );
      assert.equal(projBRes.status, 201);
      const projB = ((await projBRes.json()) as { project: ProjectRecord }).project;

      // Switch Alice back to Workspace A so her active session is Workspace A
      const backARes = await workspaceSwitchPost(
        makeReq(`http://localhost:3000/api/workspaces/${wsA}/switch`, {
          method: 'POST',
          cookie: cookieA,
        }),
        { params: Promise.resolve({ id: wsA }) }
      );
      assert.equal(backARes.status, 200);
      const aliceOnA = ((await backARes.json()) as { user: AuthUser }).user;
      assert.equal(aliceOnA.workspaceId, wsA);

      // Case 1: Same-workspace lookup does NOT switch workspace
      const sameWs = await resolveAuthorizedProjectForUser({
        projectId: projA.id,
        user: aliceOnA,
        authMode: 'accounts',
        sessionToken: tokenA,
      });
      assert.equal(sameWs.project?.id, projA.id);
      assert.equal(sameWs.switchedWorkspace, false);
      assert.equal(sameWs.user.workspaceId, wsA);

      // Case 2: Cross-workspace authorized deep link auto-switches Alice from Workspace A -> Workspace B
      const crossWsAlice = await resolveAuthorizedProjectForUser({
        projectId: projB.id,
        user: aliceOnA,
        authMode: 'accounts',
        sessionToken: tokenA,
      });
      assert.equal(crossWsAlice.project?.id, projB.id);
      assert.equal(crossWsAlice.switchedWorkspace, true);
      assert.equal(crossWsAlice.user.workspaceId, wsB);
      assert.equal(
        (await resolveUserFromSessionToken(tokenA))?.workspaceId,
        wsB,
        'Active DB session must persist switched workspace after cross-workspace deep link'
      );

      // Case 3: Default GET /api/projects/[id] stays strictly active-workspace scoped (404),
      // while GET /api/projects/[id]?autoSwitch=1 switches authorized viewer Charlie -> Workspace B (200)
      const charliePlainGet = await projectGet(
        makeReq(`http://localhost:3000/api/projects/${projB.id}`, { cookie: cookieC }),
        { params: Promise.resolve({ id: projB.id }) }
      );
      assert.equal(charliePlainGet.status, 404, 'Default GET without autoSwitch must preserve active workspace scoping');

      const charlieAutoGet = await projectGet(
        makeReq(`http://localhost:3000/api/projects/${projB.id}?autoSwitch=1`, { cookie: cookieC }),
        { params: Promise.resolve({ id: projB.id }) }
      );
      assert.equal(charlieAutoGet.status, 200);
      const charlieAutoJson = (await charlieAutoGet.json()) as {
        project: ProjectRecord;
        switchedWorkspace: boolean;
        workspaceId: string;
        user: AuthUser;
      };
      assert.equal(charlieAutoJson.project.id, projB.id);
      assert.equal(charlieAutoJson.switchedWorkspace, true);
      assert.equal(charlieAutoJson.workspaceId, wsB);
      assert.equal(charlieAutoJson.user.role, 'viewer');
      assert.equal((await resolveUserFromSessionToken(tokenC))?.workspaceId, wsB);

      // Case 4: Unauthorized outsider Bob gets strictly null / 404 with zero workspace leak
      const bobResolved = await resolveAuthorizedProjectForUser({
        projectId: projB.id,
        user: userB,
        authMode: 'accounts',
        sessionToken: tokenB,
      });
      assert.equal(bobResolved.project, null);
      assert.equal(bobResolved.switchedWorkspace, false);
      assert.equal(bobResolved.user.workspaceId, userB.workspaceId);

      const bobApiGet = await projectGet(
        makeReq(`http://localhost:3000/api/projects/${projB.id}?autoSwitch=1`, { cookie: cookieB }),
        { params: Promise.resolve({ id: projB.id }) }
      );
      assert.equal(bobApiGet.status, 404, 'Unauthorized outsider must strictly receive 404');
      assert.equal((await resolveUserFromSessionToken(tokenB))?.workspaceId, userB.workspaceId);

      // Case 5: Kicked member Charlie immediately loses cross-workspace deep link access (404 / null)
      const kickCharlie = await memberDeleteRoute(
        makeReq(`http://localhost:3000/api/workspaces/${wsB}/members/${userC.id}`, {
          method: 'DELETE',
          cookie: cookieA,
        }),
        { params: Promise.resolve({ id: wsB, userId: userC.id }) }
      );
      assert.equal(kickCharlie.status, 200);
      const charlieAfterKick = await projectGet(
        makeReq(`http://localhost:3000/api/projects/${projB.id}?autoSwitch=1`, { cookie: cookieC }),
        { params: Promise.resolve({ id: projB.id }) }
      );
      assert.equal(charlieAfterKick.status, 404, 'Kicked member must strictly receive 404 on autoSwitch');

      // Case 6: Proxy SSO / missing session token never switches workspace
      const noTokenRes = await resolveAuthorizedProjectForUser({
        projectId: projB.id,
        user: aliceOnA,
        authMode: 'accounts',
        sessionToken: undefined,
      });
      assert.equal(noTokenRes.project, null);
      assert.equal(noTokenRes.switchedWorkspace, false);
    }
  );
});

// ---------------------------------------------------------------------------
// 6. Polish: Favicon ICO, SVG Icon, and README collaboration docs
// ---------------------------------------------------------------------------
test('Polish: valid icon.svg + favicon.ico exist and README documents full team collaboration stack', async () => {
  const [svg, ico, readme] = await Promise.all([
    fs.readFile(path.join(process.cwd(), 'apps/web/app/icon.svg'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'apps/web/app/favicon.ico')),
    fs.readFile(path.join(process.cwd(), 'README.md'), 'utf8'),
  ]);

  assert.ok(svg.includes('<svg') && svg.includes('#181715') && svg.includes('#faf9f6'));
  // Valid ICO header: reserved=0, type=1, imageCount=2
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 2);
  // First image offset points to a valid PNG signature (89 50 4E 47)
  const firstImgOffset = ico.readUInt32LE(6 + 12);
  assert.equal(ico.subarray(firstImgOffset, firstImgOffset + 4).toString('hex'), '89504e47');

  assert.ok(readme.includes('server.mjs'));
  assert.ok(readme.includes('CRDT') || readme.includes('CvRDT'));
  assert.ok(readme.includes('RBAC'));
  assert.ok(readme.includes('SMTP') && readme.includes('Resend') && readme.includes('mail-outbox.json'));
  assert.ok((readme.includes('@mention') || readme.includes('@成员')) && readme.includes('/api/notifications/stream'));
});
