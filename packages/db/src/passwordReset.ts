import crypto from 'node:crypto';
import { and, eq, isNull, lte } from 'drizzle-orm';
import { resolveAuthMode } from '@hidesign/shared';
import {
  AuthActionError,
  EMAIL_RE,
  normalizeEmail,
  readLocalAuthStore,
  withAuthLock,
  writeLocalAuthStore,
} from './authStore';
import { hashPasswordAsync, sha256Token } from './crypto';
import {
  getMailerCapabilities,
  sendPasswordChangedEmail,
  sendPasswordResetEmail,
  type EmailDeliveryMode,
} from './mailer';
import { getPgDb } from './pgClient';
import * as schema from './schema';

const PASSWORD_RESET_TTL_MS = 1000 * 60 * 30; // 30 minutes
const PASSWORD_RESET_TTL_MINUTES = 30;

function maskEmailAddress(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  if (!domain) return '***';
  const visible = local.length <= 2 ? local.slice(0, 1) : `${local.slice(0, 2)}***`;
  return `${visible}@${domain}`;
}

function resolveAppOrigin(fallbackOrigin?: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.HIDESIGN_APP_URL || env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const fallback = (fallbackOrigin || '').trim().replace(/\/+$/, '');
  if (fallback && /^https?:\/\//i.test(fallback)) return fallback;
  return 'http://localhost:3000';
}

export interface RequestPasswordResetResult {
  ok: true;
  deliveryMode: EmailDeliveryMode;
  emailConfigured: boolean;
  message: string;
}

/**
 * Initiates a forgot-password email flow in `accounts` mode.
 * Always returns an identical generic response whether or not the email exists
 * to prevent account enumeration attacks. Raw reset tokens are NEVER returned in HTTP payloads.
 */
export async function requestPasswordReset(
  input: { email: string; appOrigin?: string; locale?: 'zh' | 'en' },
  env: NodeJS.ProcessEnv = process.env
): Promise<RequestPasswordResetResult> {
  if (resolveAuthMode(env) !== 'accounts') {
    throw new AuthActionError(
      '当前鉴权模式未开启多账号体系，无法使用找回密码功能',
      403,
      'ACCOUNTS_MODE_DISABLED'
    );
  }

  const email = normalizeEmail(input.email);
  if (!email || email.length > 200 || !EMAIL_RE.test(email)) {
    throw new AuthActionError('请填写有效的邮箱地址', 400, 'INVALID_EMAIL');
  }

  const caps = getMailerCapabilities(env);
  const genericMessage = caps.configured
    ? '如果该邮箱已注册，我们已向其发送密码重置邮件，请在 30 分钟内查收并完成重置。'
    : '如果该邮箱已注册，重置邮件已写入本地发件箱（当前未配置外部 SMTP/Resend，请联系管理员获取重置链接或在环境变量中配置 SMTP）。';

  const now = new Date();
  const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TTL_MS);
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = sha256Token(rawToken);
  const origin = resolveAppOrigin(input.appOrigin, env);
  const resetUrl = `${origin}/reset-password?token=${encodeURIComponent(rawToken)}`;

  let matchedUser: {
    id: string;
    email: string;
    name: string;
    preferredLocale?: string | null;
  } | null = null;

  const pgDb = getPgDb();
  if (pgDb) {
    const [found] = await pgDb
      .select({
        id: schema.users.id,
        email: schema.users.email,
        name: schema.users.name,
        preferredLocale: schema.users.preferredLocale,
      })
      .from(schema.users)
      .where(eq(schema.users.email, email))
      .limit(1);
    if (found) {
      matchedUser = found;
      await pgDb.transaction(async (tx) => {
        // Invalidate prior unused tokens for this user + prune expired tokens
        await tx
          .delete(schema.passwordResetTokens)
          .where(eq(schema.passwordResetTokens.userId, found.id));
        await tx
          .delete(schema.passwordResetTokens)
          .where(lte(schema.passwordResetTokens.expiresAt, now));
        await tx.insert(schema.passwordResetTokens).values({
          tokenHash,
          userId: found.id,
          expiresAt,
          usedAt: null,
          createdAt: now,
        });
      });
    }
  } else {
    matchedUser = await withAuthLock(async () => {
      const store = await readLocalAuthStore();
      const found = store.users.find((u) => u.email.toLowerCase() === email);
      if (!found) return null;
      const nowMs = now.getTime();
      const existingTokens = (store.passwordResetTokens || []).filter((t) => {
        if (t.userId === found.id) return false;
        const expMs = Date.parse(t.expiresAt);
        return Number.isFinite(expMs) && expMs > nowMs && !t.usedAt;
      });
      existingTokens.push({
        tokenHash,
        userId: found.id,
        expiresAt: expiresAt.toISOString(),
        usedAt: null,
        createdAt: now.toISOString(),
      });
      store.passwordResetTokens = existingTokens;
      await writeLocalAuthStore(store);
      return {
        id: found.id,
        email: found.email,
        name: found.name,
        preferredLocale: found.preferredLocale,
      };
    });
  }

  if (matchedUser) {
    const effectiveLocale: 'zh' | 'en' =
      matchedUser.preferredLocale === 'en'
        ? 'en'
        : matchedUser.preferredLocale === 'zh'
          ? 'zh'
          : input.locale === 'en'
            ? 'en'
            : 'zh';
    const mailPayload = {
      to: matchedUser.email,
      userName: matchedUser.name,
      resetUrl,
      expiresInMinutes: PASSWORD_RESET_TTL_MINUTES,
      locale: effectiveLocale,
    };
    if (caps.mode === 'local-outbox') {
      // Local disk outbox (<1ms) is awaited so local/dev inspection is immediate,
      // but errors NEVER surface as HTTP 502 to avoid status-code account enumeration.
      const delivery = await sendPasswordResetEmail(mailPayload, env).catch((err) => ({
        ok: false as const,
        mode: caps.mode,
        error: err instanceof Error ? err.message : String(err),
      }));
      if (!delivery.ok) {
        console.warn(
          `[auth] Failed to record password reset email in local outbox: ${delivery.error || 'unknown error'}`
        );
      }
    } else {
      // Dispatch external SMTP / Resend delivery asynchronously so network RTT and upstream
      // 5xx failures create neither a timing side-channel nor a 502 enumeration oracle.
      void sendPasswordResetEmail(mailPayload, env)
        .then((delivery) => {
          if (!delivery.ok) {
            console.warn(
              `[auth] Background password reset email delivery failed: ${delivery.error || 'unknown error'}`
            );
          }
        })
        .catch((err) => {
          console.warn('[auth] Background password reset email threw unexpectedly:', err);
        });
    }
  } else {
    // Perform uniform dummy token hash computation when email is unknown
    sha256Token(`${email}:${tokenHash}`);
  }

  return {
    ok: true,
    deliveryMode: caps.mode,
    emailConfigured: caps.configured,
    message: genericMessage,
  };
}

export interface VerifyPasswordResetTokenResult {
  valid: boolean;
  emailHint?: string;
  reason?: 'expired' | 'used' | 'invalid';
}

export async function verifyPasswordResetToken(
  rawToken: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<VerifyPasswordResetTokenResult> {
  if (resolveAuthMode(env) !== 'accounts') {
    return { valid: false, reason: 'invalid' };
  }
  const trimmed = (rawToken || '').trim();
  if (!trimmed || trimmed.length < 16 || trimmed.length > 256) {
    return { valid: false, reason: 'invalid' };
  }
  const tokenHash = sha256Token(trimmed);
  const nowMs = Date.now();

  const pgDb = getPgDb();
  if (pgDb) {
    const [row] = await pgDb
      .select({
        userId: schema.passwordResetTokens.userId,
        expiresAt: schema.passwordResetTokens.expiresAt,
        usedAt: schema.passwordResetTokens.usedAt,
        email: schema.users.email,
      })
      .from(schema.passwordResetTokens)
      .innerJoin(schema.users, eq(schema.users.id, schema.passwordResetTokens.userId))
      .where(eq(schema.passwordResetTokens.tokenHash, tokenHash))
      .limit(1);
    if (!row) return { valid: false, reason: 'invalid' };
    if (row.usedAt) return { valid: false, reason: 'used' };
    if (row.expiresAt.getTime() <= nowMs) return { valid: false, reason: 'expired' };
    return { valid: true, emailHint: maskEmailAddress(row.email) };
  }

  const store = await readLocalAuthStore();
  const rec = (store.passwordResetTokens || []).find((t) => t.tokenHash === tokenHash);
  if (!rec) return { valid: false, reason: 'invalid' };
  if (rec.usedAt) return { valid: false, reason: 'used' };
  const expMs = Date.parse(rec.expiresAt);
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return { valid: false, reason: 'expired' };
  }
  const user = store.users.find((u) => u.id === rec.userId);
  if (!user) return { valid: false, reason: 'invalid' };
  return { valid: true, emailHint: maskEmailAddress(user.email) };
}

/**
 * Atomically verifies and consumes a single-use password reset token, updates the user's
 * scrypt password hash, revokes ALL active login sessions for that user, and sends a confirmation email.
 */
export async function resetPasswordWithToken(
  input: { token: string; newPassword: string; locale?: 'zh' | 'en' },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ ok: true; revokedSessions: number; userId: string }> {
  if (resolveAuthMode(env) !== 'accounts') {
    throw new AuthActionError(
      '当前鉴权模式未开启多账号体系，无法重置密码',
      403,
      'ACCOUNTS_MODE_DISABLED'
    );
  }
  const rawToken = (input.token || '').trim();
  if (!rawToken || rawToken.length < 16 || rawToken.length > 256) {
    throw new AuthActionError('重置链接无效或已失效，请重新发起找回密码', 400, 'INVALID_RESET_TOKEN');
  }
  const newPassword = typeof input.newPassword === 'string' ? input.newPassword : '';
  if (newPassword.length < 6 || newPassword.length > 256) {
    throw new AuthActionError('新密码长度须在 6 至 256 个字符之间', 400, 'INVALID_PASSWORD');
  }

  const tokenHash = sha256Token(rawToken);
  const nextPasswordHash = await hashPasswordAsync(newPassword);
  const now = new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  let affectedUser: {
    id: string;
    email: string;
    name: string;
    preferredLocale?: string | null;
  } | null = null;
  let revokedSessions = 0;

  const pgDb = getPgDb();
  if (pgDb) {
    const result = await pgDb.transaction(async (tx) => {
      const [rec] = await tx
        .select()
        .from(schema.passwordResetTokens)
        .where(eq(schema.passwordResetTokens.tokenHash, tokenHash))
        .for('update')
        .limit(1);
      if (!rec || rec.usedAt || rec.expiresAt.getTime() <= nowMs) {
        throw new AuthActionError(
          rec?.usedAt
            ? '该重置链接已被使用，请重新发起找回密码'
            : '重置链接无效或已过期，请重新发起找回密码',
          400,
          'INVALID_RESET_TOKEN'
        );
      }

      const [userRow] = await tx
        .select({
          id: schema.users.id,
          email: schema.users.email,
          name: schema.users.name,
          preferredLocale: schema.users.preferredLocale,
        })
        .from(schema.users)
        .where(eq(schema.users.id, rec.userId))
        .limit(1);
      if (!userRow) {
        throw new AuthActionError('账号不存在', 404, 'USER_NOT_FOUND');
      }

      // Mark token used & delete any other unused tokens for this user
      await tx
        .update(schema.passwordResetTokens)
        .set({ usedAt: now })
        .where(
          and(
            eq(schema.passwordResetTokens.tokenHash, tokenHash),
            isNull(schema.passwordResetTokens.usedAt)
          )
        );
      await tx
        .update(schema.users)
        .set({ passwordHash: nextPasswordHash, updatedAt: now })
        .where(eq(schema.users.id, userRow.id));
      const deletedSess = await tx
        .delete(schema.sessions)
        .where(eq(schema.sessions.userId, userRow.id))
        .returning({ tokenHash: schema.sessions.tokenHash });

      return { user: userRow, revoked: deletedSess.length };
    });
    affectedUser = result.user;
    revokedSessions = result.revoked;
  } else {
    const result = await withAuthLock(async () => {
      const store = await readLocalAuthStore();
      const tokens = store.passwordResetTokens || [];
      const rec = tokens.find((t) => t.tokenHash === tokenHash);
      if (!rec) {
        throw new AuthActionError('重置链接无效或已过期，请重新发起找回密码', 400, 'INVALID_RESET_TOKEN');
      }
      if (rec.usedAt) {
        throw new AuthActionError('该重置链接已被使用，请重新发起找回密码', 400, 'INVALID_RESET_TOKEN');
      }
      const expMs = Date.parse(rec.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        throw new AuthActionError('重置链接已过期，请重新发起找回密码', 400, 'INVALID_RESET_TOKEN');
      }
      const userRec = store.users.find((u) => u.id === rec.userId);
      if (!userRec) {
        throw new AuthActionError('账号不存在', 404, 'USER_NOT_FOUND');
      }

      rec.usedAt = nowIso;
      userRec.passwordHash = nextPasswordHash;
      userRec.updatedAt = nowIso;

      const beforeSess = store.sessions.length;
      store.sessions = store.sessions.filter((s) => s.userId !== userRec.id);
      const revoked = beforeSess - store.sessions.length;

      store.passwordResetTokens = tokens;
      await writeLocalAuthStore(store);
      return {
        user: {
          id: userRec.id,
          email: userRec.email,
          name: userRec.name,
          preferredLocale: userRec.preferredLocale,
        },
        revoked,
      };
    });
    affectedUser = result.user;
    revokedSessions = result.revoked;
  }

  if (affectedUser) {
    const effectiveLocale: 'zh' | 'en' =
      affectedUser.preferredLocale === 'en'
        ? 'en'
        : affectedUser.preferredLocale === 'zh'
          ? 'zh'
          : input.locale === 'en'
            ? 'en'
            : 'zh';
    await sendPasswordChangedEmail(
      { to: affectedUser.email, userName: affectedUser.name, locale: effectiveLocale },
      env
    ).catch(() => undefined);
  }

  return { ok: true, revokedSessions, userId: affectedUser!.id };
}
