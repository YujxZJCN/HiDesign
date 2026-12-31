import { cookies, headers } from 'next/headers';
import {
  isVisionCapableModel,
  listWorkspaceSubscriptions,
  loadAssetCatalog,
  loadDesignSystemBundle,
} from '@hidesign/agent-core';
import {
  countTrashedProjects,
  getAuthCapabilities,
  getPersistentWorkspaceUsage,
  getProjectById,
  getWorkspaceByokStatus,
  listProjectsForCards,
  listProjectSummariesPage,
  listUserWorkspaces,
  listWorkspaceBrandKits,
  listWorkspaceResources,
  resolveUserFromHeadersAndToken,
  SESSION_COOKIE_NAME,
  switchUserWorkspace,
} from '@hidesign/db';
import {
  normalizeProjectScreens,
  normalizeProjectWireframeCompat,
  stripHistoricalVersionContent,
  stripProjectForListSummary,
  type AuthMode,
  type AuthUser,
  type ByokVaultStatus,
  type ProjectRecord,
  type WorkspaceSummary,
} from '@hidesign/shared';
import type { ProjectWorkspaceBootstrap } from './workspaceBootstrapTypes';

export function enrichVaultStatus(rawVault: ByokVaultStatus): ByokVaultStatus {
  if (!rawVault.configured || !rawVault.provider || !rawVault.model) {
    return rawVault;
  }
  return {
    ...rawVault,
    visionSupported: isVisionCapableModel(
      rawVault.provider,
      rawVault.model,
      rawVault.visionOverride
    ),
    savedModels: (rawVault.savedModels || []).map((m) => ({
      ...m,
      visionSupported: isVisionCapableModel(m.provider, m.model, m.visionOverride),
    })),
  };
}

/**
 * Resolves a project deep link (`/p/[id]`) across the user's strictly authorized workspaces.
 * NEVER searches unauthorized workspaces; only switches the active DB session workspace when
 * `authMode === 'accounts'`, `user.authSource === 'session'`, a valid `sessionToken` is present,
 * and `projectId` exists inside a workspace returned by `listUserWorkspaces(user)`.
 */
export async function resolveAuthorizedProjectForUser(params: {
  projectId: string;
  user: AuthUser;
  authMode: AuthMode;
  sessionToken?: string;
  initialWorkspaces?: WorkspaceSummary[];
  skipCurrentWorkspaceCheck?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  user: AuthUser;
  project: ProjectRecord | null;
  switchedWorkspace: boolean;
  workspaces: WorkspaceSummary[];
}> {
  const {
    projectId,
    user,
    authMode,
    sessionToken,
    initialWorkspaces,
    skipCurrentWorkspaceCheck = false,
    env,
  } = params;
  const workspaces = initialWorkspaces ?? (await listUserWorkspaces(user, env).catch(() => []));

  if (!skipCurrentWorkspaceCheck) {
    const directProject = await getProjectById(projectId, user.workspaceId);
    if (directProject) {
      return {
        user,
        project: directProject,
        switchedWorkspace: false,
        workspaces,
      };
    }
  }

  if (
    authMode !== 'accounts' ||
    user.isGuest ||
    user.authSource !== 'session' ||
    !sessionToken
  ) {
    return {
      user,
      project: null,
      switchedWorkspace: false,
      workspaces,
    };
  }

  for (const ws of workspaces) {
    if (!ws.id || ws.id === user.workspaceId) continue;
    const candidate = await getProjectById(projectId, ws.id);
    if (!candidate) continue;

    try {
      const switchedUser = await switchUserWorkspace(user, ws.id, sessionToken, env);
      const [verifiedProject, refreshedWorkspaces] = await Promise.all([
        getProjectById(projectId, switchedUser.workspaceId),
        listUserWorkspaces(switchedUser, env).catch(() => workspaces),
      ]);
      return {
        user: switchedUser,
        project: verifiedProject,
        switchedWorkspace: true,
        workspaces: refreshedWorkspaces,
      };
    } catch {
      // Membership revoked or session invalid between lookup and switch — never leak project
      return {
        user,
        project: null,
        switchedWorkspace: false,
        workspaces,
      };
    }
  }

  return {
    user,
    project: null,
    switchedWorkspace: false,
    workspaces,
  };
}

export async function loadHomePageBootstrap(opts?: {
  includeTrashedProjects?: boolean;
}): Promise<ProjectWorkspaceBootstrap> {
  const [cookieStore, requestHeaders, authCapabilities] = await Promise.all([
    cookies(),
    headers(),
    getAuthCapabilities(),
  ]);
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const user = await resolveUserFromHeadersAndToken(requestHeaders, token);

  if (!user) {
    return {
      hydrated: true,
      user: null,
      workspaces: [],
      authMode: authCapabilities.mode,
      authRequired: authCapabilities.authRequired,
      authCapabilities,
      vaultStatus: { configured: false },
      usage: null,
      catalog: null,
      initialSubscriptions: null,
      activeProject: null,
      initialProjects: [],
      initialTrashedProjects: [],
      initialTrashedCount: 0,
      designBundle: null,
      projectNotFound: false,
    };
  }

  const includeTrashed = Boolean(opts?.includeTrashedProjects);
  const [
    initialProjects,
    rawVault,
    usage,
    catalog,
    initialSubscriptions,
    workspaces,
    initialResources,
    initialBrandKits,
    trashSnapshot,
  ] = await Promise.all([
    listProjectsForCards(user.workspaceId).catch(() => []),
    getWorkspaceByokStatus(user.workspaceId),
    getPersistentWorkspaceUsage(user.workspaceId),
    loadAssetCatalog(user.workspaceId).catch(() => null),
    listWorkspaceSubscriptions(user.workspaceId).catch(() => null),
    listUserWorkspaces(user).catch(() => []),
    listWorkspaceResources({ workspaceId: user.workspaceId, includeRefCounts: true }).catch(
      () => []
    ),
    listWorkspaceBrandKits(user.workspaceId).catch(() => []),
    includeTrashed
      ? listProjectSummariesPage(user.workspaceId, { trashedOnly: true })
          .then((page) => ({
            projects: page.items.map(stripProjectForListSummary),
            count: page.items.length,
          }))
          .catch(() => ({ projects: [] as ProjectRecord[], count: 0 }))
      : countTrashedProjects(user.workspaceId)
          .then((count) => ({ projects: undefined, count }))
          .catch(() => ({ projects: undefined, count: 0 })),
  ]);

  return {
    hydrated: true,
    user,
    workspaces,
    authMode: authCapabilities.mode,
    authRequired: authCapabilities.authRequired,
    authCapabilities,
    vaultStatus: enrichVaultStatus(rawVault),
    usage,
    catalog,
    initialSubscriptions,
    initialResources,
    initialBrandKits,
    activeProject: null,
    initialProjects,
    ...(trashSnapshot.projects ? { initialTrashedProjects: trashSnapshot.projects } : {}),
    initialTrashedCount: trashSnapshot.count,
    designBundle: null,
    projectNotFound: false,
  };
}

export async function loadProjectPageBootstrap(
  projectId: string
): Promise<ProjectWorkspaceBootstrap> {
  const [cookieStore, requestHeaders, authCapabilities] = await Promise.all([
    cookies(),
    headers(),
    getAuthCapabilities(),
  ]);
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const user = await resolveUserFromHeadersAndToken(requestHeaders, token);

  if (!user) {
    return {
      hydrated: true,
      user: null,
      workspaces: [],
      authMode: authCapabilities.mode,
      authRequired: authCapabilities.authRequired,
      authCapabilities,
      vaultStatus: { configured: false },
      usage: null,
      catalog: null,
      initialSubscriptions: null,
      activeProject: null,
      designBundle: null,
      projectNotFound: false,
    };
  }

  const [
    initialProject,
    initialVault,
    initialUsage,
    initialCatalog,
    initialWorkspaceSubs,
    initialWorkspaces,
  ] = await Promise.all([
    getProjectById(projectId, user.workspaceId),
    getWorkspaceByokStatus(user.workspaceId),
    getPersistentWorkspaceUsage(user.workspaceId),
    loadAssetCatalog(user.workspaceId).catch(() => null),
    listWorkspaceSubscriptions(user.workspaceId).catch(() => null),
    listUserWorkspaces(user).catch(() => []),
  ]);

  let effectiveUser = user;
  let rawProject = initialProject;
  let rawVault = initialVault;
  let usage = initialUsage;
  let catalog = initialCatalog;
  let initialSubscriptions = initialWorkspaceSubs;
  let workspaces = initialWorkspaces;

  if (
    !rawProject &&
    authCapabilities.mode === 'accounts' &&
    !user.isGuest &&
    user.authSource === 'session' &&
    token
  ) {
    const resolved = await resolveAuthorizedProjectForUser({
      projectId,
      user,
      authMode: authCapabilities.mode,
      sessionToken: token,
      initialWorkspaces,
      skipCurrentWorkspaceCheck: true,
    });
    if (resolved.switchedWorkspace && resolved.project) {
      effectiveUser = resolved.user;
      rawProject = resolved.project;
      workspaces = resolved.workspaces;
      const [nextVault, nextUsage, nextCatalog, nextSubscriptions] = await Promise.all([
        getWorkspaceByokStatus(effectiveUser.workspaceId),
        getPersistentWorkspaceUsage(effectiveUser.workspaceId),
        loadAssetCatalog(effectiveUser.workspaceId).catch(() => null),
        listWorkspaceSubscriptions(effectiveUser.workspaceId).catch(() => null),
      ]);
      rawVault = nextVault;
      usage = nextUsage;
      catalog = nextCatalog;
      initialSubscriptions = nextSubscriptions;
    }
  }

  const activeProject = rawProject
    ? stripHistoricalVersionContent(
        normalizeProjectScreens(normalizeProjectWireframeCompat(rawProject))
      )
    : null;
  const designSystemSlug = activeProject?.productGraph.designSystemSlug;
  const rawDesignBundle = designSystemSlug
    ? await loadDesignSystemBundle(designSystemSlug, effectiveUser.workspaceId).catch(() => null)
    : null;
  // Project strictly to `{ designMd, tokensCss }` so 18–57 KB of unused `componentsHtml` & `manifestJson`
  // is never serialized into the `/p/[id]` SSR RSC bootstrap payload.
  const designBundle = rawDesignBundle
    ? { designMd: rawDesignBundle.designMd, tokensCss: rawDesignBundle.tokensCss }
    : null;

  const [initialResources, initialBrandKits] = await Promise.all([
    listWorkspaceResources({
      workspaceId: effectiveUser.workspaceId,
      projectId: activeProject?.id,
    }).catch(() => []),
    listWorkspaceBrandKits(effectiveUser.workspaceId).catch(() => []),
  ]);

  return {
    hydrated: true,
    user: effectiveUser,
    workspaces,
    authMode: authCapabilities.mode,
    authRequired: authCapabilities.authRequired,
    authCapabilities,
    vaultStatus: enrichVaultStatus(rawVault),
    usage,
    catalog,
    initialSubscriptions,
    initialResources,
    initialBrandKits,
    activeProject,
    designBundle,
    projectNotFound: !activeProject,
  };
}
