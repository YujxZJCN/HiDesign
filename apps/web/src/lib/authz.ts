import { NextResponse } from 'next/server';
import {
  AuthActionError,
  parseCookieHeader,
  SESSION_COOKIE_NAME,
} from '@hidesign/db';
import {
  getWorkspaceRoleLabel,
  hasWorkspacePermission,
  isEffectiveWorkspaceOwner,
  type AuthMode,
  type AuthUser,
  type VersionActorInfo,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@hidesign/shared';

const PERMISSION_DENIED_MESSAGES: Partial<Record<WorkspacePermission, string>> = {
  'project:write': '当前角色为只读权限，无权创建或修改项目',
  'project:delete': '当前角色无权删除项目',
  'project:share': '当前角色无权修改公开分享设置',
  'comment:manage': '当前角色仅可发表或删除本人批注，无权管理他人批注',
  'design_system:write': '当前角色无权创建、修改或删除自定义设计规范',
  'vault:manage': '仅空间所有者或管理员可修改模型配置与密钥保险箱',
  'workspace:update': '仅空间所有者或管理员可修改空间信息',
  'workspace:manage_members': '仅空间所有者或管理员可管理空间成员与邀请',
  'workspace:delete': '仅空间所有者可删除工作空间',
  'workspace:transfer_ownership': '仅空间所有者可转让所有权',
};

export function checkWorkspacePermission(
  user: AuthUser,
  permission: WorkspacePermission,
  customMessage?: string
): NextResponse | null {
  const allowed = hasWorkspacePermission(user.role, permission, {
    isWorkspaceOwner: user.isWorkspaceOwner,
  });
  if (allowed) return null;
  const roleLabel = getWorkspaceRoleLabel(user.role);
  const message =
    customMessage ||
    PERMISSION_DENIED_MESSAGES[permission] ||
    `当前角色（${roleLabel}）无权执行此操作`;
  return NextResponse.json(
    { error: message, code: 'FORBIDDEN', requiredPermission: permission, role: user.role },
    { status: 403 }
  );
}

export function buildServerVersionActor(
  user: AuthUser,
  authMode: AuthMode
): VersionActorInfo | undefined {
  if (authMode !== 'accounts' || user.isGuest) return undefined;
  const effectiveRole: WorkspaceRole = isEffectiveWorkspaceOwner(user.role, {
    isWorkspaceOwner: user.isWorkspaceOwner,
  })
    ? 'owner'
    : user.role;
  return {
    userId: user.id,
    userName: (user.name || user.email || '成员').trim().slice(0, 80) || '成员',
    role: effectiveRole,
  };
}

export function getRequestSessionToken(request: Request): string | undefined {
  return parseCookieHeader(request.headers.get('cookie'), SESSION_COOKIE_NAME);
}

export function isHttpsRequest(request: Request): boolean {
  if (request.url.startsWith('https://')) return true;
  const forwardedProto = request.headers.get('x-forwarded-proto') || '';
  const firstProto = forwardedProto.split(',')[0]?.trim().toLowerCase();
  return firstProto === 'https';
}

export function handleAuthRouteError(err: unknown, fallbackMessage = '操作失败'): NextResponse {
  if (err instanceof AuthActionError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.statusCode }
    );
  }
  const msg = err instanceof Error ? err.message : fallbackMessage;
  const status = msg.includes('HIDESIGN_ENCRYPTION_KEY') ? 500 : 400;
  return NextResponse.json({ error: msg || fallbackMessage }, { status });
}
