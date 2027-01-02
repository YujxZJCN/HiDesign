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
  resolveRequestUiLocale,
  translateUiText,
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
  'vault:manage': '仅空间所有者或管理员可修改工作区模型与密钥配置',
  'workspace:update': '仅空间所有者或管理员可修改空间信息',
  'workspace:manage_members': '仅空间所有者或管理员可管理空间成员与邀请',
  'workspace:delete': '仅空间所有者可删除工作空间',
  'workspace:transfer_ownership': '仅空间所有者可转让所有权',
};

export function localizeRequestError(request: Request, rawMessage: string): string {
  const locale = resolveRequestUiLocale(request.headers);
  return locale === 'en' ? translateUiText(rawMessage, 'en') : rawMessage;
}

export function checkWorkspacePermission(
  user: AuthUser,
  permission: WorkspacePermission,
  customMessageOrRequest?: string | Request,
  requestArg?: Request
): NextResponse | null {
  const customMessage =
    typeof customMessageOrRequest === 'string' ? customMessageOrRequest : undefined;
  const request =
    customMessageOrRequest && typeof customMessageOrRequest !== 'string'
      ? customMessageOrRequest
      : requestArg;
  const allowed = hasWorkspacePermission(user.role, permission, {
    isWorkspaceOwner: user.isWorkspaceOwner,
  });
  if (allowed) return null;
  const roleLabel = getWorkspaceRoleLabel(user.role);
  const rawMessage =
    customMessage ||
    PERMISSION_DENIED_MESSAGES[permission] ||
    `当前角色（${roleLabel}）无权执行此操作`;
  const locale = request ? resolveRequestUiLocale(request.headers) : 'zh';
  const message = translateUiText(rawMessage, locale);
  return NextResponse.json(
    { error: message, code: 'FORBIDDEN', requiredPermission: permission, role: user.role },
    { status: 403 }
  );
}

/**
 * Returns true if a client request body includes a non-empty `byok` payload attempting
 * to override the workspace's server-managed model vault / gateway policy.
 */
export function hasRequestByokOverride(rawByok: unknown): boolean {
  if (rawByok === undefined || rawByok === null) return false;
  if (typeof rawByok !== 'object' || Array.isArray(rawByok)) return true;
  const obj = rawByok as Record<string, unknown>;
  return Boolean(
    (typeof obj.provider === 'string' && obj.provider.trim()) ||
      (typeof obj.model === 'string' && obj.model.trim()) ||
      (typeof obj.apiKey === 'string' && obj.apiKey.trim()) ||
      (typeof obj.baseUrl === 'string' && obj.baseUrl.trim()) ||
      obj.visionSupported !== undefined
  );
}

/**
 * Blocks members without `vault:manage` (e.g. `editor` / `viewer` in `accounts` mode)
 * from injecting `body.byok` to bypass the workspace's configured model gateway.
 */
export function checkRequestByokPermission(
  user: AuthUser,
  rawByok: unknown,
  request?: Request
): NextResponse | null {
  if (!hasRequestByokOverride(rawByok)) return null;
  return checkWorkspacePermission(
    user,
    'vault:manage',
    '当前角色无权通过请求体覆盖工作空间模型配置，请联系空间所有者或管理员在「模型配置」中统一设置',
    request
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
    ...(user.isWorkspaceOwner ? { isWorkspaceOwner: true } : {}),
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

export function handleAuthRouteError(
  err: unknown,
  fallbackMessage = '操作失败',
  request?: Request
): NextResponse {
  const locale = request ? resolveRequestUiLocale(request.headers) : 'zh';
  if (err instanceof AuthActionError) {
    return NextResponse.json(
      { error: translateUiText(err.message, locale), code: err.code },
      { status: err.statusCode }
    );
  }
  const msg = err instanceof Error && err.message ? err.message : fallbackMessage;
  const status = msg.includes('HIDESIGN_ENCRYPTION_KEY') ? 500 : 400;
  return NextResponse.json({ error: translateUiText(msg, locale) }, { status });
}
