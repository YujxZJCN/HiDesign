import type { WorkspaceRole } from './index';
import type { UiLocale } from './i18n';

export type WorkspacePermission =
  | 'project:read'
  | 'project:write'
  | 'project:delete'
  | 'project:share'
  | 'comment:create'
  | 'comment:manage'
  | 'design_system:write'
  | 'vault:read'
  | 'vault:manage'
  | 'workspace:update'
  | 'workspace:manage_members'
  | 'workspace:delete'
  | 'workspace:transfer_ownership';

export const WORKSPACE_ROLE_RANK: Record<WorkspaceRole, number> = {
  viewer: 1,
  editor: 2,
  admin: 3,
  owner: 4,
};

export const WORKSPACE_ROLE_LABELS: Record<WorkspaceRole, string> = {
  owner: '所有者',
  admin: '管理员',
  editor: '编辑者',
  viewer: '查看者',
};

export const WORKSPACE_ROLE_DESCRIPTIONS: Record<WorkspaceRole, string> = {
  owner: '完整控制权：项目管理、模型密钥、成员权限、所有权转让与空间删除',
  admin: '空间管理：项目管理、模型密钥、空间重命名、成员与邀请管理',
  editor: '协作设计：创建与编辑项目、运行 AI、管理自定义规范、公开分享与处理批注',
  viewer: '只读评审：浏览与导出项目、发表评审批注及管理本人批注',
};

const VIEWER_PERMISSIONS: readonly WorkspacePermission[] = [
  'project:read',
  'comment:create',
  'vault:read',
];

const EDITOR_PERMISSIONS: readonly WorkspacePermission[] = [
  ...VIEWER_PERMISSIONS,
  'project:write',
  'project:delete',
  'project:share',
  'comment:manage',
  'design_system:write',
];

const ADMIN_PERMISSIONS: readonly WorkspacePermission[] = [
  ...EDITOR_PERMISSIONS,
  'vault:manage',
  'workspace:update',
  'workspace:manage_members',
];

const OWNER_PERMISSIONS: readonly WorkspacePermission[] = [
  ...ADMIN_PERMISSIONS,
  'workspace:delete',
  'workspace:transfer_ownership',
];

export interface WorkspaceRoleContext {
  /** True when the user is the workspace's `ownerUserId` (covers first-user bootstrap `admin`). */
  isWorkspaceOwner?: boolean;
}

export function isEffectiveWorkspaceOwner(
  role: WorkspaceRole | undefined,
  opts?: WorkspaceRoleContext
): boolean {
  if (role === 'owner') return true;
  if (role === 'admin' && opts?.isWorkspaceOwner === true) return true;
  return false;
}

export function getWorkspacePermissions(
  role: WorkspaceRole | undefined,
  opts?: WorkspaceRoleContext
): WorkspacePermission[] {
  if (!role) return [];
  if (isEffectiveWorkspaceOwner(role, opts)) {
    return [...OWNER_PERMISSIONS];
  }
  switch (role) {
    case 'admin':
      return [...ADMIN_PERMISSIONS];
    case 'editor':
      return [...EDITOR_PERMISSIONS];
    case 'viewer':
      return [...VIEWER_PERMISSIONS];
    default:
      return [];
  }
}

export function hasWorkspacePermission(
  role: WorkspaceRole | undefined,
  permission: WorkspacePermission,
  opts?: WorkspaceRoleContext
): boolean {
  if (!role) return false;
  return getWorkspacePermissions(role, opts).includes(permission);
}

/**
 * Checks whether an actor in a workspace is allowed to assign `targetNextRole`
 * to another member or an invite code. Ownership is transferred explicitly, never assigned directly.
 */
export function canAssignWorkspaceRole(
  actorRole: WorkspaceRole | undefined,
  targetNextRole: WorkspaceRole,
  opts?: { actorIsWorkspaceOwner?: boolean }
): boolean {
  if (!actorRole || targetNextRole === 'owner') return false;
  if (isEffectiveWorkspaceOwner(actorRole, { isWorkspaceOwner: opts?.actorIsWorkspaceOwner })) {
    return targetNextRole === 'admin' || targetNextRole === 'editor' || targetNextRole === 'viewer';
  }
  if (actorRole === 'admin') {
    return targetNextRole === 'editor' || targetNextRole === 'viewer';
  }
  return false;
}

/**
 * Checks whether an actor may change the role of or remove a target member.
 * Workspace owners can never be demoted or removed by anyone (must transfer ownership first).
 */
export function canModifyWorkspaceMember(
  actorRole: WorkspaceRole | undefined,
  targetCurrentRole: WorkspaceRole,
  opts?: { actorIsWorkspaceOwner?: boolean; targetIsWorkspaceOwner?: boolean }
): boolean {
  if (!actorRole) return false;
  if (targetCurrentRole === 'owner' || opts?.targetIsWorkspaceOwner) {
    return false;
  }
  if (isEffectiveWorkspaceOwner(actorRole, { isWorkspaceOwner: opts?.actorIsWorkspaceOwner })) {
    return true;
  }
  if (actorRole === 'admin') {
    return targetCurrentRole === 'editor' || targetCurrentRole === 'viewer';
  }
  return false;
}

export function canDeleteProjectComment(
  user: { id: string; role: WorkspaceRole; isWorkspaceOwner?: boolean },
  comment: { authorUserId?: string }
): boolean {
  if (
    hasWorkspacePermission(user.role, 'comment:manage', {
      isWorkspaceOwner: user.isWorkspaceOwner,
    })
  ) {
    return true;
  }
  return Boolean(comment.authorUserId && comment.authorUserId === user.id);
}

export const WORKSPACE_ROLE_LABELS_EN: Record<WorkspaceRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  editor: 'Editor',
  viewer: 'Viewer',
};

export const WORKSPACE_ROLE_DESCRIPTIONS_EN: Record<WorkspaceRole, string> = {
  owner: 'Full control: projects, model keys, member roles, ownership transfer, and workspace deletion',
  admin: 'Workspace admin: projects, model keys, workspace rename, members, and invite codes',
  editor: 'Collaborative editor: create/edit projects, run AI, manage custom systems, share, and resolve comments',
  viewer: 'Read-only reviewer: view/export projects, post review pins, and manage own comments',
};

export function getWorkspaceRoleLabel(
  role: WorkspaceRole | undefined,
  opts?: WorkspaceRoleContext,
  locale: UiLocale = 'zh'
): string {
  const table = locale === 'en' ? WORKSPACE_ROLE_LABELS_EN : WORKSPACE_ROLE_LABELS;
  const fallback = locale === 'en' ? 'Member' : '成员';
  if (!role) return fallback;
  if (isEffectiveWorkspaceOwner(role, opts)) return table.owner;
  return table[role] || fallback;
}

export function getWorkspaceRoleDescription(
  role: WorkspaceRole | undefined,
  opts?: WorkspaceRoleContext,
  locale: UiLocale = 'zh'
): string {
  const table = locale === 'en' ? WORKSPACE_ROLE_DESCRIPTIONS_EN : WORKSPACE_ROLE_DESCRIPTIONS;
  if (!role) return '';
  if (isEffectiveWorkspaceOwner(role, opts)) return table.owner;
  return table[role] || '';
}
