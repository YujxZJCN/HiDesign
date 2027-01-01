import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  closePgDb,
  createNewProject,
  createPersonalAccessToken,
  createWorkspaceResource,
  deleteWorkspaceResource,
  deleteWorkspaceResourceFeed,
  getCasBlobBuffer,
  listWorkspaceBrandKits,
  listWorkspaceResourceSubscriptions,
  listWorkspaceResources,
  putCasBlob,
  registerUser,
  releaseCasBlobs,
  ResourceActionError,
  saveProject,
  sweepZeroRefCasBlobs,
  updateWorkspaceResource,
  upsertWorkspaceBrandKit,
  upsertWorkspaceResourceFeed,
} from '../packages/db/src/index.ts';
import {
  createCustomDesignSystem,
  findHeadlessBrowserBinary,
  subscribeAndSyncBrandKitFeed,
} from '../packages/agent-core/src/index.ts';
import {
  type CollabServerMessage,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import { I18nProvider } from '../apps/web/src/lib/i18n.tsx';
import {
  joinCollabRoom,
  publishWorkspaceResourcesUpdated,
  subscribeUserNotificationStream,
} from '../apps/web/src/lib/collabHub.ts';
import { ShareHandoffModal } from '../apps/web/src/components/StudioModals.tsx';
import { ResourceLibraryView } from '../apps/web/src/components/od/ResourceLibraryView.tsx';
import { GET as getFeedRoute } from '../apps/web/app/api/resources/feeds/[slug]/route.ts';
import { POST as postMcpRoute } from '../apps/web/app/api/mcp/route.ts';

function buildMinimalSfntTtf(familyName: string, weight = 400): Buffer {
  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt16BE(1000, 18);

  const os2 = Buffer.alloc(78);
  os2.writeUInt16BE(weight, 4);

  const segCount = 2;
  const cmapFmt4 = Buffer.alloc(16 + segCount * 8);
  cmapFmt4.writeUInt16BE(4, 0);
  cmapFmt4.writeUInt16BE(cmapFmt4.length, 2);
  cmapFmt4.writeUInt16BE(segCount * 2, 6);
  cmapFmt4.writeUInt16BE(0x4e05, 14);
  cmapFmt4.writeUInt16BE(0xffff, 16);
  cmapFmt4.writeUInt16BE(0x4e00, 20);
  cmapFmt4.writeUInt16BE(0xffff, 22);
  const cmap = Buffer.alloc(12 + cmapFmt4.length);
  cmap.writeUInt16BE(0, 0);
  cmap.writeUInt16BE(1, 2);
  cmap.writeUInt16BE(3, 4);
  cmap.writeUInt16BE(1, 6);
  cmap.writeUInt32BE(12, 8);
  cmapFmt4.copy(cmap, 12);

  const utf16 = Buffer.alloc(familyName.length * 2);
  for (let i = 0; i < familyName.length; i += 1) {
    utf16.writeUInt16BE(familyName.charCodeAt(i), i * 2);
  }
  const nameHeader = Buffer.alloc(18);
  nameHeader.writeUInt16BE(0, 0);
  nameHeader.writeUInt16BE(1, 2);
  nameHeader.writeUInt16BE(18, 4);
  nameHeader.writeUInt16BE(3, 6);
  nameHeader.writeUInt16BE(1, 8);
  nameHeader.writeUInt16BE(0x0409, 10);
  nameHeader.writeUInt16BE(1, 12);
  nameHeader.writeUInt16BE(utf16.length, 14);
  nameHeader.writeUInt16BE(0, 16);
  const nameTbl = Buffer.concat([nameHeader, utf16]);

  const tables = [
    { tag: 'OS/2', data: os2 },
    { tag: 'cmap', data: cmap },
    { tag: 'head', data: head },
    { tag: 'name', data: nameTbl },
  ];
  const dirSize = 12 + tables.length * 16;
  const dir = Buffer.alloc(dirSize);
  dir.writeUInt32BE(0x00010000, 0);
  dir.writeUInt16BE(tables.length, 4);

  let offset = dirSize;
  const chunks: Buffer[] = [dir];
  tables.forEach((t, idx) => {
    const rec = 12 + idx * 16;
    dir.write(t.tag, rec, 4, 'ascii');
    dir.writeUInt32BE(0, rec + 4);
    dir.writeUInt32BE(offset, rec + 8);
    dir.writeUInt32BE(t.data.length, rec + 12);
    const pad = (4 - (t.data.length % 4)) % 4;
    const chunk = pad > 0 ? Buffer.concat([t.data, Buffer.alloc(pad)]) : t.data;
    chunks.push(chunk);
    offset += chunk.length;
  });
  return Buffer.concat(chunks);
}

async function countFilesRecursive(dir: string): Promise<number> {
  if (!fs.existsSync(dir)) return 0;
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  let count = 0;
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) count += await countFilesRecursive(full);
    else if (e.isFile()) count += 1;
  }
  return count;
}

test('Team Governance: Official Lock RBAC, Live RefCount Soft Deprecation Guard, Commercial License Guard UI & Workspace Realtime Broadcast', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-stage-d-gov-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;

  try {
    const wsId = 'ws-gov-alpha';

    // 1. Editor cannot create/modify/delete officialLocked resources; Admin can
    await assert.rejects(
      () =>
        createWorkspaceResource({
          workspaceId: wsId,
          kind: 'vector',
          name: 'Unauthorized Lock Attempt',
          textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>',
          officialLocked: true,
          actor: { userId: 'u-ed', userName: 'Editor', role: 'editor' },
        }),
      (err: unknown) => err instanceof ResourceActionError && err.status === 403
    );

    const officialLogo = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'vector',
      name: 'HQ Master Logo',
      slugHint: 'hq-master-logo',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 24"><rect width="80" height="24" rx="4" fill="#181715"/></svg>',
      officialLocked: true,
      licenseType: 'enterprise-licensed',
      actor: { userId: 'u-admin', userName: 'Admin', role: 'admin' },
    });

    await assert.rejects(
      () =>
        updateWorkspaceResource({
          id: officialLogo.id,
          workspaceId: wsId,
          name: 'Tampered Logo',
          actor: { userId: 'u-ed', userName: 'Editor', role: 'editor' },
        }),
      (err: unknown) => err instanceof ResourceActionError && err.status === 403
    );

    const demoFont = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'font',
      name: 'Demo Trial Sans',
      slugHint: 'demo-trial-sans',
      buffer: buildMinimalSfntTtf('DemoTrialSans', 400),
      mimeTypeHint: 'font/ttf',
      licenseType: 'internal-demo',
      licenseNote: 'Extracted trial font — replace before commercial release',
    });

    // 2. Reference tracking & Soft Deprecation guard when project consumes the resource
    const proj = await createNewProject(
      'Consumer Portal',
      'Portal referencing official logo and demo font',
      {
        workspaceId: wsId,
        designSystemSlug: 'claude',
      }
    );
    const fullProj: ProjectRecord = {
      ...proj,
      shareEnabled: true,
      files: {
        'index.html': `<!doctype html><html><head><style>body{font-family:"DemoTrialSans",sans-serif}</style></head><body><img src="${officialLogo.uri}" alt="HQ"></body></html>`,
      },
    };
    await saveProject(fullProj);

    const withCounts = await listWorkspaceResources({
      workspaceId: wsId,
      includeRefCounts: true,
    });
    const logoCounted = withCounts.find((r) => r.id === officialLogo.id)!;
    assert.equal(logoCounted.projectRefCount, 1);
    assert.equal(logoCounted.publicShareRefCount, 1);

    // Hard delete MUST be blocked while projectRefCount > 0
    await assert.rejects(
      () =>
        deleteWorkspaceResource(officialLogo.id, wsId, {
          actor: { userId: 'u-admin', userName: 'Admin', role: 'admin' },
        }),
      (err: unknown) => err instanceof ResourceActionError && err.status === 409
    );

    // Soft deprecation succeeds, hiding it from new pickers while keeping old project/share intact
    const softDeprecated = await updateWorkspaceResource({
      id: officialLogo.id,
      workspaceId: wsId,
      deprecated: true,
      actor: { userId: 'u-admin', userName: 'Admin', role: 'admin' },
    });
    assert.equal(softDeprecated.deprecated, true);
    const activePickerList = await listWorkspaceResources({
      workspaceId: wsId,
      excludeDeprecated: true,
    });
    assert.equal(activePickerList.some((r) => r.id === officialLogo.id), false);

    // 3. Commercial License Guard UI in ShareHandoffModal & BrandKitFeedsAndSubscriptionsModal SSR (ZH & EN zero-CJK)
    for (const loc of ['zh', 'en'] as const) {
      const shareHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: loc },
          React.createElement(ShareHandoffModal, {
            open: true,
            project: fullProj,
            designMd: '# Spec',
            tokensCss: ':root { --bg: #ffffff; --fg: #181715; }',
            workspaceResources: [officialLogo, demoFont],
            brandKits: [],
            onOpenResourceLibrary: () => {},
            onClose: () => {},
            onDigestComments: () => {},
          })
        )
      );
      assert.match(shareHtml, /data-hidesign-license-guard="true"/);
      assert.match(shareHtml, /Demo Trial Sans/);
      if (loc === 'en') {
        assert.equal(
          /[\u4e00-\u9fff]/.test(shareHtml),
          false,
          'ShareHandoffModal EN SSR with License Guard must contain zero CJK characters'
        );
      }

      const libHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: loc },
          React.createElement(ResourceLibraryView, {
            resources: [demoFont],
            brandKits: [],
            feeds: [],
            subscriptions: [],
            designSystems: [],
            tokensBySlug: {},
            onCreateResource: async () => demoFont,
            onUpdateResource: async () => demoFont,
            onDeleteResource: async () => {},
            onUpsertBrandKit: async () => ({
              id: 'k1',
              workspaceId: wsId,
              name: 'Kit',
              slug: 'kit',
              description: '',
              resourceUris: [],
              isDefault: false,
              officialLocked: false,
              deprecated: false,
              createdAt: '',
              updatedAt: '',
            }),
            onDeleteBrandKit: async () => {},
          })
        )
      );
      assert.match(libHtml, /data-hidesign-open-brand-kit-feeds="true"/);
      if (loc === 'en') {
        assert.equal(/[\u4e00-\u9fff]/.test(libHtml), false);
      }
    }

    // 4. Workspace-Level Realtime Broadcast (workspaceStreams + active project room, zero cross-tenant leak)
    const wsStreamEvents: CollabServerMessage[] = [];
    const roomEvents: CollabServerMessage[] = [];
    const otherTenantEvents: CollabServerMessage[] = [];

    const unsubWsStream = subscribeUserNotificationStream(
      'user-alpha-1',
      (msg) => {
        wsStreamEvents.push(msg);
      },
      undefined,
      wsId
    );
    const leaveRoom = joinCollabRoom({
      clientId: 'cli-alpha-room-1',
      workspaceId: wsId,
      projectId: fullProj.id,
      userId: 'user-alpha-2',
      userName: 'Designer B',
      role: 'editor',
      canWrite: true,
      color: { background: '#e0f2fe', stroke: '#0284c7' },
      send: (msg) => {
        roomEvents.push(msg);
      },
    });
    const unsubOtherWs = subscribeUserNotificationStream(
      'user-other-1',
      (msg) => {
        otherTenantEvents.push(msg);
      },
      undefined,
      'ws-isolated-other'
    );

    try {
      const delivered = publishWorkspaceResourcesUpdated(wsId, {
        action: 'resource_created',
        resourceId: demoFont.id,
        senderUserId: 'user-alpha-1',
      });
      assert.equal(delivered, 2);
      assert.equal(wsStreamEvents.length, 1);
      assert.equal(wsStreamEvents[0]?.type, 'workspace_resources_updated');
      assert.equal(
        roomEvents.some((e) => e.type === 'workspace_resources_updated'),
        true
      );
      assert.equal(otherTenantEvents.length, 0, 'must never leak resource broadcasts across workspaces');
    } finally {
      unsubWsStream();
      leaveRoom();
      unsubOtherWs();
    }
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Dual-Channel Cross-Workspace Brand Kit Feeds (hidesign://feed/ Zero-Copy CAS + https:// Incremental SHA-256 Sync) & /api/mcp Two-Way IDE Handoff', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-stage-d-feeds-mcp-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_AUTH_MODE = 'none';

  try {
    const hqWs = 'ws-hq-brand';
    const childZeroCopyWs = 'ws-sub-zerocopy';
    const childRemoteWs = 'ws-sub-remote';

    const hqFont = await createWorkspaceResource({
      workspaceId: hqWs,
      kind: 'font',
      name: 'HQ Sans Variable',
      slugHint: 'hq-sans',
      buffer: buildMinimalSfntTtf('HQBrandSans', 500),
      mimeTypeHint: 'font/ttf',
      licenseType: 'enterprise-licensed',
    });
    const hqLogo = await createWorkspaceResource({
      workspaceId: hqWs,
      kind: 'vector',
      name: 'HQ Dual Logo',
      slugHint: 'hq-logo',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 28"><path d="M4 4h20v20H4z" fill="#181715"/></svg>',
      darkVariantBuffer: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 28"><path d="M4 4h20v20H4z" fill="#F8F7F3"/></svg>',
        'utf8'
      ),
      licenseType: 'enterprise-licensed',
    });
    const hqIcons = await createWorkspaceResource({
      workspaceId: hqWs,
      kind: 'icon-pack',
      name: 'HQ Nav Icons',
      slugHint: 'hq-nav',
      textContent: `<svg xmlns="http://www.w3.org/2000/svg">
        <symbol id="home" viewBox="0 0 24 24"><path d="M4 11l8-7 8 7v9H4z" stroke="currentColor" fill="none"/></symbol>
        <symbol id="bell" viewBox="0 0 24 24"><circle cx="12" cy="12" r="7" stroke="currentColor" fill="none"/></symbol>
      </svg>`,
      licenseType: 'open-commercial',
    });
    const hqUnrelatedPrivateFont = await createWorkspaceResource({
      workspaceId: hqWs,
      kind: 'font',
      name: 'Private Unshared Font',
      slugHint: 'private-secret-font',
      buffer: buildMinimalSfntTtf('PrivateSecretFont', 700),
      mimeTypeHint: 'font/ttf',
    });

    const hqDs = await createCustomDesignSystem(
      {
        name: 'HQ Enterprise Warm',
        bgColor: '#F7F6F2',
        surfaceColor: '#FFFFFF',
        inkColor: '#181715',
        accentColor: '#315B47',
        radiusPx: 8,
        linkedResources: {
          fontDisplayUri: hqFont.uri,
          logoUri: hqLogo.uri,
          iconPackUris: [hqIcons.uri],
        },
        skipLlmEnrichment: true,
      },
      hqWs
    );

    const hqKit = await upsertWorkspaceBrandKit({
      workspaceId: hqWs,
      name: '集团总部核心品牌套装',
      slugHint: 'hq-enterprise-kit',
      description: '集团统一视觉规范、双版标志与标准字体',
      designSystemSlug: hqDs.slug,
      resourceUris: [hqFont.uri, hqLogo.uri, hqIcons.uri],
      isDefault: true,
      officialLocked: true,
    });

    const hqFeed = await upsertWorkspaceResourceFeed({
      workspaceId: hqWs,
      slug: 'hq-brand',
      name: 'HQ Enterprise Feed',
      brandKitId: hqKit.id,
      visibility: 'public',
      actor: { userId: 'u-hq-owner', role: 'owner', isWorkspaceOwner: true },
    });

    // Editor role MUST be blocked (403 OFFICIAL_LOCKED) from deleting a published corporate Brand Kit feed!
    await assert.rejects(
      () =>
        deleteWorkspaceResourceFeed(hqFeed.id, hqWs, {
          userId: 'u-hq-editor',
          role: 'editor',
          isWorkspaceOwner: false,
        }),
      (err: unknown) =>
        err instanceof ResourceActionError &&
        err.status === 403 &&
        err.code === 'OFFICIAL_LOCKED'
    );

    const blobsDir = path.join(tmpDir, 'blobs');
    const physicalFilesBeforeSub = await countFilesRecursive(blobsDir);
    assert.equal(physicalFilesBeforeSub, 5, '4 resources + 1 dark variant = 5 physical CAS blobs');

    // Channel 1: Same-instance `hidesign://feed/hq-brand` Zero-Copy subscription
    const zeroCopySync = await subscribeAndSyncBrandKitFeed({
      workspaceId: childZeroCopyWs,
      url: 'hidesign://feed/hq-brand',
      actor: { userId: 'u-sub-1', role: 'admin', isAuthenticated: true },
    });
    assert.equal(zeroCopySync.channel, 'internal-zero-copy');
    assert.equal(zeroCopySync.createdCount, 3);
    assert.equal(zeroCopySync.bytesDownloaded, 0);
    const physicalFilesAfterZeroCopy = await countFilesRecursive(blobsDir);
    assert.equal(
      physicalFilesAfterZeroCopy,
      physicalFilesBeforeSub,
      'hidesign://feed/ MUST share CAS blobs via refCount with 0 duplicate bytes written to disk!'
    );

    // Update HQ Logo to v2 and verify incremental zero-copy re-sync updates ONLY the logo while skipping unchanged font & icons
    await updateWorkspaceResource({
      id: hqLogo.id,
      workspaceId: hqWs,
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 28"><path d="M2 2h24v24H2z" fill="#315B47"/></svg>',
    });
    const zeroCopyResync = await subscribeAndSyncBrandKitFeed({
      workspaceId: childZeroCopyWs,
      subscriptionId: zeroCopySync.subscription.id,
      actor: { userId: 'u-sub-1', role: 'admin', isAuthenticated: true },
    });
    assert.equal(zeroCopyResync.updatedCount, 1);
    assert.equal(zeroCopyResync.skippedCount, 2);

    // Channel 2: Cross-instance `https://...` subscription backed by real `GET /api/resources/feeds/[slug]` route handler
    let blobFetchCalls = 0;
    const mockExternalFeedFetch: typeof globalThis.fetch = async (urlInput) => {
      const u = new URL(String(urlInput));
      if (u.searchParams.get('blob')) blobFetchCalls += 1;
      return getFeedRoute(
        new Request(u.toString().replace('https://brand.hq.example', 'http://localhost:3999')),
        { params: Promise.resolve({ slug: 'hq-brand' }) }
      );
    };

    // Verify feed blob isolation: attempting to fetch hqUnrelatedPrivateFont's sha256 via feed endpoint MUST 404
    const leakAttempt = await getFeedRoute(
      new Request(`http://localhost:3999/api/resources/feeds/hq-brand?blob=${hqUnrelatedPrivateFont.sha256}`),
      { params: Promise.resolve({ slug: 'hq-brand' }) }
    );
    assert.equal(leakAttempt.status, 404, 'Feed endpoint must NEVER serve workspace blobs outside the published Brand Kit');

    const remoteFirstSync = await subscribeAndSyncBrandKitFeed({
      workspaceId: childRemoteWs,
      url: 'https://brand.hq.example/api/resources/feeds/hq-brand',
      guard: {
        baseFetch: mockExternalFeedFetch,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      },
    });
    assert.equal(remoteFirstSync.channel, 'external-https');
    assert.equal(remoteFirstSync.createdCount, 3);
    assert.equal(blobFetchCalls, 4, 'first HTTPS sync downloads 3 primary blobs + 1 dark logo variant');
    assert.ok(remoteFirstSync.bytesDownloaded > 0);

    // Re-syncing unchanged HTTPS feed MUST perform 0 blob downloads!
    blobFetchCalls = 0;
    const remoteSecondSync = await subscribeAndSyncBrandKitFeed({
      workspaceId: childRemoteWs,
      subscriptionId: remoteFirstSync.subscription.id,
      guard: {
        baseFetch: mockExternalFeedFetch,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      },
    });
    assert.equal(remoteSecondSync.skippedCount, 3);
    assert.equal(remoteSecondSync.bytesDownloaded, 0);
    assert.equal(blobFetchCalls, 0, 'SHA-256 incremental sync must download 0 blobs when unchanged');

    // /api/mcp Two-Way Engineering IDE Tools (list_project_resources, pull_resource_asset, push_workspace_component)
    const mcpProj = await createNewProject(
      'HQ Checkout App',
      'Checkout flow using HQ font, dual logo, and home icon',
      {
        workspaceId: hqWs,
        designSystemSlug: hqDs.slug,
      }
    );
    const fullMcpProj: ProjectRecord = {
      ...mcpProj,
      files: {
        'index.html': `<!doctype html><html><body><header><img src="${hqLogo.uri}" alt="HQ"><img src="res://icon/hq-nav/home" alt="Home"></header></body></html>`,
      },
    };
    await saveProject(fullMcpProj);

    const readPat = await createPersonalAccessToken({
      userId: 'local-owner',
      workspaceId: hqWs,
      name: 'Cursor Read-Only',
      scopes: ['read'],
    });
    const writePat = await createPersonalAccessToken({
      userId: 'local-owner',
      workspaceId: hqWs,
      name: 'Cursor Read-Write',
      scopes: ['read', 'write'],
    });

    const callMcp = async (token: string, name: string, args: Record<string, unknown>) => {
      const req = new Request('http://localhost:3999/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      const resp = await postMcpRoute(req);
      assert.equal(resp.status, 200);
      return (await resp.json()) as { result?: any; error?: any };
    };

    // 1. list_project_resources returns Minimal Reference Closure (includes hqFont via DS linkedResources, hqLogo, hqIcons; EXCLUDES hqUnrelatedPrivateFont!)
    const bomRpc = await callMcp(readPat.token, 'list_project_resources', {
      projectId: fullMcpProj.id,
    });
    const bomData = JSON.parse(bomRpc.result.content[0].text);
    const bomUris = bomData.resources.map((r: { uri: string }) => r.uri);
    assert.ok(bomUris.includes(hqLogo.uri));
    assert.ok(bomUris.includes(hqIcons.uri));
    assert.ok(bomUris.includes(hqFont.uri));
    assert.equal(
      bomUris.includes(hqUnrelatedPrivateFont.uri),
      false,
      'list_project_resources MUST strictly enforce Minimal Reference Closure'
    );

    // 2. pull_resource_asset pulls dark logo SVG, single icon SVG, and binary font Base64
    const darkLogoRpc = await callMcp(readPat.token, 'pull_resource_asset', {
      uri: hqLogo.uri,
      variant: 'dark',
    });
    const darkLogoData = JSON.parse(darkLogoRpc.result.content[0].text);
    assert.equal(darkLogoData.variant, 'dark');
    assert.match(darkLogoData.textContent, /#F8F7F3/i);

    const singleIconRpc = await callMcp(readPat.token, 'pull_resource_asset', {
      uri: 'res://icon/hq-nav/home',
    });
    const singleIconData = JSON.parse(singleIconRpc.result.content[0].text);
    assert.equal(singleIconData.recommendedRepoPath, 'public/assets/icons/hq-nav/home.svg');
    assert.match(singleIconData.textContent, /<svg\b/i);

    const fontPullRpc = await callMcp(readPat.token, 'pull_resource_asset', {
      uri: hqFont.uri,
    });
    const fontPullData = JSON.parse(fontPullRpc.result.content[0].text);
    assert.equal(fontPullData.encoding, 'base64');
    assert.ok(Buffer.from(fontPullData.base64, 'base64').byteLength > 64);

    // 3. push_workspace_component: read-only PAT fails (-32003); write PAT auto-tokenizes colors & updates version on second push
    const deniedPush = await callMcp(readPat.token, 'push_workspace_component', {
      name: 'Denied Header',
      content: '<div>Header</div>',
    });
    assert.equal(deniedPush.error?.code, -32003);

    const createdCompRpc = await callMcp(writePat.token, 'push_workspace_component', {
      name: 'Production Checkout Bar',
      slugHint: 'prod-checkout-bar',
      designSystemSlug: hqDs.slug,
      content: `<div class="checkout-bar" style="background:#FFFFFF;color:#181715"><span data-slot="price">¥128.00</span><button style="background:#315B47">立即支付</button></div>`,
    });
    const createdCompData = JSON.parse(createdCompRpc.result.content[0].text);
    assert.equal(createdCompData.ok, true);
    assert.equal(createdCompData.action, 'created');
    assert.equal(createdCompData.resource.uri, 'res://component/prod-checkout-bar');
    assert.ok(createdCompData.autoTokenizedCssVars.includes('--accent'));

    const updatedCompRpc = await callMcp(writePat.token, 'push_workspace_component', {
      name: 'Production Checkout Bar',
      slugHint: 'prod-checkout-bar',
      designSystemSlug: hqDs.slug,
      content: `<div class="checkout-bar" style="background:#FFFFFF;color:#181715"><span data-slot="price">¥168.00</span><button style="background:#315B47">确认结算</button></div>`,
    });
    const updatedCompData = JSON.parse(updatedCompRpc.result.content[0].text);
    assert.equal(updatedCompData.action, 'updated');
    assert.equal(updatedCompData.resource.version, 2);
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('PostgreSQL 16 Parity: hidesign://feed/ Zero-Copy CAS Sharing, Brand Kit Subscriptions & Official Lock RBAC', async (t) => {
  let psqlPath = '';
  for (const cand of ['/opt/homebrew/bin/psql', '/usr/local/bin/psql', '/usr/bin/psql']) {
    if (fs.existsSync(cand)) {
      psqlPath = cand;
      break;
    }
  }
  if (!psqlPath) {
    t.skip('Local PostgreSQL psql binary not installed');
    return;
  }
  try {
    execFileSync(psqlPath, ['-h', '127.0.0.1', '-d', 'postgres', '-c', 'SELECT 1;'], {
      stdio: 'ignore',
    });
  } catch {
    t.skip('Local PostgreSQL server not reachable on 127.0.0.1:5432');
    return;
  }

  const dbName = `hd_res_stage_d_${Date.now().toString(36)}`;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const prevAllowSignup = process.env.HIDESIGN_ALLOW_SIGNUP;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-pg-stage-d-'));

  execFileSync(psqlPath, ['-h', '127.0.0.1', '-d', 'postgres', '-c', `CREATE DATABASE "${dbName}";`], {
    stdio: 'ignore',
  });

  try {
    await closePgDb();
    process.env.HIDESIGN_DATA_DIR = tmpDir;
    process.env.DATABASE_URL = `postgres://127.0.0.1:5432/${dbName}`;
    process.env.HIDESIGN_AUTH_MODE = 'accounts';
    process.env.HIDESIGN_ALLOW_SIGNUP = 'true';

    execFileSync(process.execPath, ['scripts/db-migrate.mjs'], {
      cwd: process.cwd(),
      env: { ...process.env },
      stdio: 'ignore',
    });

    const { user: ownerUser } = await registerUser({
      email: 'hq@hidesign.test',
      name: 'HQ Owner',
      password: 'Password123!',
    });
    const { user: subUser } = await registerUser({
      email: 'sub@hidesign.test',
      name: 'Sub Owner',
      password: 'Password123!',
    });

    const pgLogo = await createWorkspaceResource({
      workspaceId: ownerUser.workspaceId,
      kind: 'vector',
      name: 'PG Master Logo',
      slugHint: 'pg-master-logo',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 24"><rect width="64" height="24" fill="#181715"/></svg>',
      officialLocked: true,
      actor: { userId: ownerUser.id, role: 'owner', isWorkspaceOwner: true },
    });
    const pgKit = await upsertWorkspaceBrandKit({
      workspaceId: ownerUser.workspaceId,
      name: 'PG HQ Kit',
      slugHint: 'pg-hq-kit',
      designSystemSlug: 'claude',
      resourceUris: [pgLogo.uri],
      officialLocked: true,
      actor: { userId: ownerUser.id, role: 'owner', isWorkspaceOwner: true },
    });
    await upsertWorkspaceResourceFeed({
      workspaceId: ownerUser.workspaceId,
      slug: 'pg-hq-feed',
      name: 'PG HQ Feed',
      brandKitId: pgKit.id,
      visibility: 'authenticated',
      actor: { userId: ownerUser.id, role: 'owner', isWorkspaceOwner: true },
    });

    const syncRes = await subscribeAndSyncBrandKitFeed({
      workspaceId: subUser.workspaceId,
      url: 'hidesign://feed/pg-hq-feed',
      actor: { userId: subUser.id, role: 'owner', isWorkspaceOwner: true, isAuthenticated: true },
    });
    assert.equal(syncRes.channel, 'internal-zero-copy');
    assert.equal(syncRes.createdCount, 1);

    const subKits = await listWorkspaceBrandKits(subUser.workspaceId);
    const subResources = await listWorkspaceResources({ workspaceId: subUser.workspaceId });
    assert.equal(subKits.length, 1);
    assert.equal(subResources.length, 1);
    assert.equal(subResources[0]?.sha256, pgLogo.sha256);

    // Verify PostgreSQL 16 atomic conditional DELETE in sweepZeroRefCasBlobs never unlinks a concurrently re-uploaded CAS blob
    const pgRaceBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M4 4h24v24H4z"/></svg>');
    const pgCas = await putCasBlob(pgRaceBuf, 'image/svg+xml');
    await releaseCasBlobs([pgCas.sha256]);
    await Promise.all([
      sweepZeroRefCasBlobs(0, Date.now() + 10_000),
      putCasBlob(pgRaceBuf, 'image/svg+xml'),
    ]);
    const pgRecovered = await getCasBlobBuffer(pgCas.sha256);
    assert.ok(pgRecovered, 'PostgreSQL 16 CAS sweep racing putCasBlob must preserve live blob');
    assert.equal(pgRecovered.buffer.toString('utf8'), pgRaceBuf.toString('utf8'));
  } finally {
    await closePgDb();
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    if (prevAllowSignup === undefined) delete process.env.HIDESIGN_ALLOW_SIGNUP;
    else process.env.HIDESIGN_ALLOW_SIGNUP = prevAllowSignup;
    execFileSync(
      psqlPath,
      ['-h', '127.0.0.1', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`],
      { stdio: 'ignore' }
    );
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Concurrent Brand Kit feed subscriptions serialize per workspace: zero duplicate subscriptions/resources/kits on simultaneous initial sync and monotonic v2->v3 ordering under slow external blob rotation', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-feed-mutex-test-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_AUTH_MODE = 'none';

  try {
    let upstreamVer = 1;
    const htmlForVer = (v: number) =>
      `<section class="rotating-feed-v${v}" style="padding:16px"><h3 data-hd-slot="title">Feed v${v}</h3></section>`;

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://brand.example.com/feed/hq')) {
        const v = upstreamVer;
        const html = htmlForVer(v);
        const buf = Buffer.from(html, 'utf8');
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        await new Promise((r) => setTimeout(r, 40));
        return new Response(
          JSON.stringify({
            protocol: 'hidesign-brand-kit-feed/v1',
            generatedAt: new Date().toISOString(),
            feed: { slug: 'hq', name: 'HQ Rotating Kit', description: '', visibility: 'public' },
            brandKit: {
              name: 'HQ Rotating Kit',
              slug: 'hq-rotating-kit',
              description: `v${v}`,
              resourceUris: ['res://component/ext-banner'],
            },
            resources: [
              {
                kind: 'component',
                name: 'External Banner',
                slug: 'ext-banner',
                uri: 'res://component/ext-banner',
                mimeType: 'text/html',
                byteSize: buf.length,
                sha256: sha,
                metaJson: { kind: 'component', slots: ['title'], consumedTokens: [], hasScript: false },
                licenseType: 'enterprise-licensed',
                blobUrl: `https://brand.example.com/blob/${v}/${sha}`,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const blobMatch = url.match(/\/blob\/(\d+)\/([0-9a-f]{64})$/);
      if (blobMatch) {
        const ver = Number(blobMatch[1]);
        // Out-of-order network latency: v2 blob takes 180ms while v3 blob takes 15ms
        await new Promise((r) => setTimeout(r, ver === 2 ? 180 : 15));
        return new Response(htmlForVer(ver), {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const guard = { allowPrivateNetwork: true, baseFetch: mockFetch };

    // 1. Simultaneous initial subscribe from two admins for the same feed URL
    await Promise.all([
      subscribeAndSyncBrandKitFeed({
        workspaceId: 'ws-mutex-team',
        url: 'https://brand.example.com/feed/hq',
        guard,
      }),
      subscribeAndSyncBrandKitFeed({
        workspaceId: 'ws-mutex-team',
        url: 'https://brand.example.com/feed/hq',
        guard,
      }),
    ]);

    const subsAfterInit = await listWorkspaceResourceSubscriptions('ws-mutex-team');
    const resAfterInit = await listWorkspaceResources({ workspaceId: 'ws-mutex-team' });
    const kitsAfterInit = await listWorkspaceBrandKits('ws-mutex-team');
    assert.equal(subsAfterInit.length, 1, 'Concurrent initial subscribe must create strictly 1 subscription');
    assert.equal(resAfterInit.length, 1, 'Concurrent initial subscribe must not create duplicate ext-banner-2 clones');
    assert.equal(kitsAfterInit.length, 1, 'Concurrent initial subscribe must create strictly 1 Brand Kit');

    // 2. Out-of-order upstream rotation: trigger v2 sync (slow 180ms blob), rotate upstream to v3, trigger v3 sync (fast 15ms blob)
    const subId = subsAfterInit[0]!.id;
    upstreamVer = 2;
    const slowV2Sync = subscribeAndSyncBrandKitFeed({
      workspaceId: 'ws-mutex-team',
      subscriptionId: subId,
      guard,
    });
    await new Promise((r) => setTimeout(r, 60));
    upstreamVer = 3;
    const fastV3Sync = subscribeAndSyncBrandKitFeed({
      workspaceId: 'ws-mutex-team',
      subscriptionId: subId,
      guard,
    });
    await Promise.all([slowV2Sync, fastV3Sync]);

    const resAfterRotation = await listWorkspaceResources({ workspaceId: 'ws-mutex-team' });
    assert.equal(resAfterRotation.length, 1);
    const blobAfterRotation = await getCasBlobBuffer(resAfterRotation[0]!.sha256);
    assert.ok(blobAfterRotation);
    assert.match(
      blobAfterRotation.buffer.toString('utf8'),
      /rotating-feed-v3/,
      'Per-workspace feed sync serialization must finish on v3 instead of rolling back to slow v2'
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test(
  'Real Headless Chrome Full-Stack Production E2E (RUN_CHROME_E2E=1): /resources Light & Warm Obsidian Dark Mode, Specimen Cards, Feeds Modal, ⌘⇧L Drawer, Stage 3 res:// Sandbox Runtime & /share/[slug] HMAC Isolation',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const browser = findHeadlessBrowserBinary();
    assert.ok(browser, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fs.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    const userDataDirPath = path.join(process.cwd(), '.hidesign-data/projects.json');
    const userDataMtimeBefore = fs.existsSync(userDataDirPath)
      ? fs.statSync(userDataDirPath).mtimeMs
      : null;

    const allocFreePort = () =>
      new Promise<number>((resolve, reject) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => {
          const p = (s.address() as net.AddressInfo).port;
          s.close(() => resolve(p));
        });
        s.on('error', reject);
      });

    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-res-chrome-e2e-data-'));
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-res-chrome-e2e-prof-'));
    const nextPort = await allocFreePort();

    const nextProc = spawn(
      process.execPath,
      ['server.mjs', '--prod', '--port', String(nextPort)],
      {
        cwd: path.join(process.cwd(), 'apps/web'),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NODE_OPTIONS: '--no-experimental-webstorage',
          HIDESIGN_DATA_DIR: tmpDataDir,
          HIDESIGN_AUTH_MODE: 'none',
        },
        stdio: 'ignore',
      }
    );

    let chromeProc: ReturnType<typeof spawn> | null = null;
    try {
      let ready = false;
      for (let i = 0; i < 90; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, 'Production server.mjs failed to become ready');

      // Seed resources, Brand Kit, and project via live HTTP APIs
      const postRes = async (body: Record<string, unknown>) => {
        const r = await fetch(`http://127.0.0.1:${nextPort}/api/resources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(r.status, 201);
        const j = (await r.json()) as { resource: { id: string; uri: string; sha256: string } };
        return j.resource;
      };

      const logo = await postRes({
        kind: 'vector',
        name: '茶叙双色标志',
        slugHint: 'tea-e2e-logo',
        textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 30"><rect width="100" height="30" rx="6" fill="#181715"/></svg>',
        darkVariantDataUrl: `data:image/svg+xml;base64,${Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 30"><rect width="100" height="30" rx="6" fill="#F5F4EF"/></svg>'
        ).toString('base64')}`,
        officialLocked: true,
      });
      const unreferencedSecret = await postRes({
        kind: 'vector',
        name: '未公开私有图章',
        slugHint: 'secret-unshared',
        textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>',
      });
      const skus = await postRes({
        kind: 'dataset',
        name: '鲜茶真实SKU',
        slugHint: 'tea-e2e-skus',
        mimeTypeHint: 'application/json',
        textContent: JSON.stringify([
          { id: 'T1', title: '狮峰龙井鲜乳茶', price: 19 },
          { id: 'T2', title: '凤凰单丛冷萃', price: 18 },
        ]),
      });

      const kitResp = await fetch(`http://127.0.0.1:${nextPort}/api/resources/kits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '茶叙官方品牌套装',
          designSystemSlug: 'claude',
          resourceUris: [logo.uri, skus.uri],
          isDefault: true,
          officialLocked: true,
        }),
      });
      assert.equal(kitResp.status, 201);

      const projResp = await fetch(`http://127.0.0.1:${nextPort}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '茶叙点单小程序 E2E',
          brief: 'E2E verification project',
          designSystemSlug: 'claude',
        }),
      });
      assert.equal(projResp.status, 201);
      const createdProj = ((await projResp.json()) as { project: ProjectRecord }).project;

      const patchResp = await fetch(
        `http://127.0.0.1:${nextPort}/api/projects/${createdProj.id}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            activeStage: 'prototype',
            shareEnabled: true,
            files: {
              'index.html': `<!doctype html><html><body style="background:var(--bg);color:var(--fg);padding:24px"><img id="brand-logo" src="${logo.uri}" alt="茶叙" width="100" height="30"><div id="sku-out">loading</div><script>
fetch("${skus.uri}").then(function(r){return r.json();}).then(function(d){
  document.getElementById("sku-out").textContent = d[0].title;
});
window.addEventListener("message", function(ev) {
  if (ev.data && ev.data.type === "HD_E2E_PING") {
    var el = document.getElementById("sku-out");
    var img = document.getElementById("brand-logo");
    window.parent.postMessage({
      type: "HD_E2E_PONG",
      skuText: el ? (el.textContent || "").trim() : "",
      logoSrc: img ? (img.getAttribute("src") || "") : ""
    }, "*");
  }
});
</script></body></html>`,
            },
          }),
        }
      );
      assert.equal(patchResp.status, 200);
      const updatedProj = ((await patchResp.json()) as { project: ProjectRecord }).project;

      // Verify Public Share HMAC Closure Endpoint: unreferenced workspace asset without valid HMAC token MUST return 403
      const unauthShareRes = await fetch(
        `http://127.0.0.1:${nextPort}/api/share/${updatedProj.shareSlug}/res?sha=${unreferencedSecret.sha256}&exp=9999999999999&sig=bad`
      );
      assert.equal(unauthShareRes.status, 403);

      // Launch Headless Chromium via race-free --remote-debugging-port=0
      let chromeStderr = '';
      let resolvedCdpPort = 0;
      chromeProc = spawn(
        browser.executablePath,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--no-proxy-server',
          '--window-size=1440,900',
          ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
          `--user-data-dir=${profileDir}`,
          '--remote-debugging-port=0',
          'about:blank',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      chromeProc.stderr?.on('data', (chunk: Buffer) => {
        chromeStderr += chunk.toString('utf8');
        if (!resolvedCdpPort) {
          const m = chromeStderr.match(/DevTools listening on ws:\/\/[^:/]+:(\d+)\//);
          if (m) resolvedCdpPort = Number(m[1]);
        }
      });

      let pageWsUrl = '';
      for (let i = 0; i < 80; i += 1) {
        if (resolvedCdpPort > 0) {
          try {
            const listRes = await fetch(`http://127.0.0.1:${resolvedCdpPort}/json/list`);
            if (listRes.ok) {
              const targets = (await listRes.json()) as Array<{
                type: string;
                webSocketDebuggerUrl?: string;
              }>;
              const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
              if (page?.webSocketDebuggerUrl) {
                pageWsUrl = page.webSocketDebuggerUrl;
                break;
              }
            }
          } catch {
            // wait
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(pageWsUrl, 'Failed to obtain CDP page WebSocket URL');

      const ws = new WebSocket(pageWsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', (e) => reject(e), { once: true });
      });

      let cdpId = 0;
      const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result);
        }
      });

      const sendCdp = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((resolve, reject) => {
          const id = ++cdpId;
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify({ id, method, params }));
        });

      const evalJs = async <T = any>(expression: string): Promise<T> => {
        const res = await sendCdp('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (res?.exceptionDetails) {
          throw new Error(`Browser JS exception: ${JSON.stringify(res.exceptionDetails)}`);
        }
        return res?.result?.value as T;
      };

      await sendCdp('Page.enable');
      await sendCdp('Runtime.enable');

      // 1. Navigate to /resources and verify Light Mode + Warm Obsidian Dark Mode + Feeds Modal
      await sendCdp('Page.navigate', { url: `http://127.0.0.1:${nextPort}/resources` });
      for (let i = 0; i < 60; i += 1) {
        const found = await evalJs<boolean>(
          `Boolean(document.querySelector('[data-hidesign-resource-library-view="true"]'))`
        );
        if (found) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const resourcesLightCheck = await evalJs<{
        hasView: boolean;
        hasKit: boolean;
        bgRgb: string;
        feedsModalOpened: boolean;
      }>(`(async () => {
        document.documentElement.setAttribute('data-studio-theme', 'light');
        await new Promise((r) => setTimeout(r, 60));
        const view = document.querySelector('[data-hidesign-resource-library-view="true"]');
        const kit = document.querySelector('[data-brand-kit-card]');
        const bgRgb = getComputedStyle(document.body).backgroundColor;
        const feedsBtn = document.querySelector('[data-hidesign-open-brand-kit-feeds="true"]');
        if (feedsBtn) feedsBtn.click();
        await new Promise((r) => setTimeout(r, 80));
        const feedsModalOpened = Boolean(document.querySelector('[data-brand-kit-feeds-modal="true"]'));
        return { hasView: Boolean(view), hasKit: Boolean(kit), bgRgb, feedsModalOpened };
      })()`);
      assert.equal(resourcesLightCheck.hasView, true);
      assert.equal(resourcesLightCheck.hasKit, true);
      assert.equal(resourcesLightCheck.feedsModalOpened, true);

      const resourcesDarkCheck = await evalJs<{
        isDarkTheme: boolean;
        darkModalBg: string;
        darkBodyBg: string;
      }>(`(async () => {
        document.documentElement.setAttribute('data-studio-theme', 'dark');
        await new Promise((r) => setTimeout(r, 80));
        const modal = document.querySelector('[data-brand-kit-feeds-modal="true"]');
        return {
          isDarkTheme: document.documentElement.getAttribute('data-studio-theme') === 'dark',
          darkModalBg: modal ? getComputedStyle(modal).backgroundColor : '',
          darkBodyBg: getComputedStyle(document.body).backgroundColor,
        };
      })()`);
      assert.equal(resourcesDarkCheck.isDarkTheme, true);
      assert.notEqual(
        resourcesDarkCheck.darkModalBg,
        'rgb(255, 255, 255)',
        'Warm Obsidian Dark Mode must theme modal surfaces away from pure #ffffff'
      );
      assert.notEqual(
        resourcesDarkCheck.darkBodyBg,
        resourcesLightCheck.bgRgb,
        'Warm Obsidian Dark Mode must shift body background from Light Mode'
      );

      const probeOpaqueSandbox = () =>
        evalJs<{ skuText: string; logoSrc: string }>(`new Promise((resolve) => {
          let settled = false;
          const onMsg = (ev) => {
            if (ev.data && ev.data.type === 'HD_E2E_PONG' && !settled) {
              settled = true;
              window.removeEventListener('message', onMsg);
              resolve({ skuText: ev.data.skuText || '', logoSrc: ev.data.logoSrc || '' });
            }
          };
          window.addEventListener('message', onMsg);
          const frames = Array.from(document.querySelectorAll('iframe'));
          for (const ifr of frames) {
            try { ifr.contentWindow && ifr.contentWindow.postMessage({ type: 'HD_E2E_PING' }, '*'); } catch (_) {}
          }
          setTimeout(() => {
            if (!settled) {
              settled = true;
              window.removeEventListener('message', onMsg);
              resolve({ skuText: '', logoSrc: '' });
            }
          }, 160);
        })`);

      // 2. Navigate to /p/[id] and verify ⌘⇧L Resource Drawer + Stage 3 res:// Sandbox fetch('res://dataset/...') & <img src="res://vector/..."> resolution
      await sendCdp('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/${createdProj.id}`,
      });
      let stage3Probe = { skuText: '', logoSrc: '' };
      for (let i = 0; i < 65; i += 1) {
        stage3Probe = await probeOpaqueSandbox();
        if (
          stage3Probe.skuText === '狮峰龙井鲜乳茶' &&
          /^(?:blob:|data:image\/svg\+xml)/i.test(stage3Probe.logoSrc)
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(
        stage3Probe.skuText,
        '狮峰龙井鲜乳茶',
        'Stage 3 connect-src none sandbox iframe must resolve fetch("res://dataset/...") live via HiDesignAssets bridge!'
      );
      assert.match(
        stage3Probe.logoSrc,
        /^(?:blob:|data:image\/svg\+xml)/i,
        'Stage 3 sandbox iframe must rewrite <img src="res://vector/..."> to a resolved blob:/data: URL'
      );

      const drawerOpened = await evalJs<boolean>(`(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'L', code: 'KeyL', metaKey: true, shiftKey: true, bubbles: true }));
        await new Promise((r) => setTimeout(r, 100));
        return Boolean(document.querySelector('[data-project-resource-drawer="true"]'));
      })()`);
      assert.equal(drawerOpened, true, '⌘⇧L must toggle open the Project Resource Drawer inside /p/[id]');

      // 3. Navigate to /share/[slug] and verify Public Share resolves referenced dataset & vector logo with zero auth
      await sendCdp('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/share/${updatedProj.shareSlug}`,
      });
      let shareProbe = { skuText: '', logoSrc: '' };
      for (let i = 0; i < 65; i += 1) {
        shareProbe = await probeOpaqueSandbox();
        if (
          shareProbe.skuText === '狮峰龙井鲜乳茶' &&
          /^(?:blob:|data:image\/svg\+xml)/i.test(shareProbe.logoSrc)
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(
        shareProbe.skuText,
        '狮峰龙井鲜乳茶',
        'Public Share /share/[slug] must resolve referenced res:// assets via HMAC minimal-closure endpoint!'
      );
      assert.match(
        shareProbe.logoSrc,
        /^(?:blob:|data:image\/svg\+xml)/i,
        'Public Share /share/[slug] must resolve <img src="res://vector/..."> inside opaque sandbox!'
      );

      ws.close();

      // Guarantee user's real .hidesign-data directory was 100% untouched!
      const userDataMtimeAfter = fs.existsSync(userDataDirPath)
        ? fs.statSync(userDataDirPath).mtimeMs
        : null;
      assert.equal(userDataMtimeAfter, userDataMtimeBefore);
    } finally {
      if (chromeProc) chromeProc.kill('SIGKILL');
      nextProc.kill('SIGTERM');
      await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
);
