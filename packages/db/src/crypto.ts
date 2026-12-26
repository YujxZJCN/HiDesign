import crypto from 'node:crypto';
import { resolveAuthMode } from '@hidesign/shared';

const DEV_FALLBACK_KEY = 'hidesign-local-dev-encryption-key-change-in-production';
// SHA-256 of legacy local dev fallback key so existing encrypted local vault entries decrypt seamlessly
const LEGACY_FALLBACK_AES_KEY = Buffer.from(
  'a15f7eef5e49b0258abbfd2fd8d4c4fad3ec5749f7936b048674d9924851dc93',
  'hex'
);

const KNOWN_PLACEHOLDER_KEYS = new Set([
  DEV_FALLBACK_KEY,
  'replace-with-strong-32-byte-random-secret',
  'change-me-in-production-32-bytes',
  'changeme',
  'secret',
  'password',
  'default',
]);

const PLACEHOLDER_KEY_PREFIX_RE =
  /^(?:replace[-_]?with|change[-_]?me|your[-_]?secret|example[-_]?key|dev[-_]?fallback)/i;

const MIN_PRODUCTION_KEY_LENGTH = 32;

export function isEncryptionKeyWeakOrDefault(rawKey: string | undefined): boolean {
  const trimmed = (rawKey || '').trim();
  if (!trimmed || trimmed.length < MIN_PRODUCTION_KEY_LENGTH) return true;
  if (KNOWN_PLACEHOLDER_KEYS.has(trimmed.toLowerCase())) return true;
  if (PLACEHOLDER_KEY_PREFIX_RE.test(trimmed)) return true;
  return false;
}

/**
 * Guards production protected deployments (`NODE_ENV=production` with auth mode `password` or `accounts`)
 * against running with an empty, short, or placeholder `HIDESIGN_ENCRYPTION_KEY`.
 */
export function assertEncryptionKeySecurity(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  if (resolveAuthMode(env) === 'none') return;
  const candidate = (env.HIDESIGN_ENCRYPTION_KEY || env.HIDESIGN_AUTH_SECRET || '').trim();
  if (isEncryptionKeyWeakOrDefault(candidate)) {
    throw new Error(
      '生产环境开启鉴权时必须配置高强度 HIDESIGN_ENCRYPTION_KEY（至少 32 字符随机密钥，不得使用默认占位值）'
    );
  }
}

function deriveAesKey(rawSecret?: string, env: NodeJS.ProcessEnv = process.env): Buffer {
  if (!rawSecret) {
    assertEncryptionKeySecurity(env);
  }
  const seed =
    rawSecret ||
    env.HIDESIGN_ENCRYPTION_KEY?.trim() ||
    env.HIDESIGN_AUTH_SECRET?.trim() ||
    DEV_FALLBACK_KEY;
  return crypto.createHash('sha256').update(seed).digest();
}

function decryptWithAesKey(ivHex: string, tagHex: string, dataHex: string, key: Buffer): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/**
 * Encrypts sensitive BYOK API keys using AES-256-GCM before persisting to DB/disk.
 * Format: `v1:<ivHex>:<authTagHex>:<cipherHex>`
 */
export function encryptSecret(plaintext: string, secretKey?: string): string {
  const key = deriveAesKey(secretKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(encoded: string, secretKey?: string): string {
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted payload format');
  }
  const [, ivHex, tagHex, dataHex] = parts;
  const primaryKey = deriveAesKey(secretKey);
  try {
    return decryptWithAesKey(ivHex, tagHex, dataHex, primaryKey);
  } catch (primaryErr) {
    if (
      !secretKey &&
      !process.env.HIDESIGN_ENCRYPTION_KEY?.trim() &&
      !process.env.HIDESIGN_AUTH_SECRET?.trim() &&
      !(process.env.NODE_ENV === 'production' && resolveAuthMode(process.env) !== 'none')
    ) {
      return decryptWithAesKey(ivHex, tagHex, dataHex, LEGACY_FALLBACK_AES_KEY);
    }
    throw primaryErr;
  }
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 8) return '••••';
  return `${trimmed.slice(0, 5)}•••${trimmed.slice(-4)}`;
}

export interface ReencryptSecretOptions {
  /** Previous raw encryption secret; omit when upgrading from `none`-mode default dev fallback key */
  oldKey?: string;
  /** Target strong 32+ character encryption secret */
  newKey: string;
  /** Only for unit tests verifying custom key transitions with non-production test keys */
  allowWeakNewKey?: boolean;
}

export interface ReencryptSecretResult {
  rotated: string;
  usedLegacyFallback: boolean;
  alreadyCurrent: boolean;
}

/**
 * Smoothly re-encrypts an AES-256-GCM `v1:...` vault secret from either the `none`-mode local dev
 * fallback key (or an explicit `oldKey`) to a strong production `newKey`.
 * Idempotent: if `encoded` is already encrypted under `newKey`, verifies decryption and re-seals
 * cleanly without throwing on crash-recovery reruns.
 */
export function reencryptSecretPayload(
  encoded: string,
  opts: ReencryptSecretOptions
): ReencryptSecretResult {
  const trimmedNewKey = (opts.newKey || '').trim();
  if (!trimmedNewKey) {
    throw new Error('缺少新加密密钥（HIDESIGN_NEW_ENCRYPTION_KEY / HIDESIGN_ENCRYPTION_KEY）');
  }
  if (!opts.allowWeakNewKey && isEncryptionKeyWeakOrDefault(trimmedNewKey)) {
    throw new Error(
      '目标加密密钥强度不足：请提供至少 32 字符的高强度随机密钥，且不得使用默认占位值'
    );
  }

  const parts = (encoded || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted payload format');
  }
  const [, ivHex, tagHex, dataHex] = parts;
  const targetAesKey = crypto.createHash('sha256').update(trimmedNewKey).digest();
  const trimmedOldKey = (opts.oldKey || '').trim();

  const candidates: Array<{
    key: Buffer;
    usedLegacyFallback: boolean;
    alreadyCurrent: boolean;
  }> = [];

  if (trimmedOldKey) {
    candidates.push({
      key: crypto.createHash('sha256').update(trimmedOldKey).digest(),
      usedLegacyFallback: false,
      alreadyCurrent: false,
    });
    candidates.push({
      key: targetAesKey,
      usedLegacyFallback: false,
      alreadyCurrent: true,
    });
  } else {
    const authSecret = (process.env.HIDESIGN_AUTH_SECRET || '').trim();
    if (authSecret && authSecret !== trimmedNewKey) {
      candidates.push({
        key: crypto.createHash('sha256').update(authSecret).digest(),
        usedLegacyFallback: false,
        alreadyCurrent: false,
      });
    }
    candidates.push({
      key: crypto.createHash('sha256').update(DEV_FALLBACK_KEY).digest(),
      usedLegacyFallback: true,
      alreadyCurrent: false,
    });
    candidates.push({
      key: LEGACY_FALLBACK_AES_KEY,
      usedLegacyFallback: true,
      alreadyCurrent: false,
    });
    candidates.push({
      key: targetAesKey,
      usedLegacyFallback: false,
      alreadyCurrent: true,
    });
  }

  let plaintext: string | null = null;
  let usedLegacyFallback = false;
  let alreadyCurrent = false;
  let lastErr: unknown;

  for (const cand of candidates) {
    try {
      plaintext = decryptWithAesKey(ivHex, tagHex, dataHex, cand.key);
      usedLegacyFallback = cand.usedLegacyFallback;
      alreadyCurrent = cand.alreadyCurrent;
      break;
    } catch (err) {
      lastErr = err;
    }
  }

  if (plaintext === null) {
    const detail = lastErr instanceof Error ? lastErr.message : 'decrypt failed';
    throw new Error(
      `无法使用旧密钥（或默认本地开发密钥）解密现有保险箱密文（${detail}）。如曾使用自定义旧密钥，请设置 HIDESIGN_OLD_ENCRYPTION_KEY。`
    );
  }

  const rotated = encryptSecret(plaintext, trimmedNewKey);
  if (decryptSecret(rotated, trimmedNewKey) !== plaintext) {
    throw new Error('Rotated vault secret failed round-trip verification');
  }
  return {
    rotated,
    usedLegacyFallback,
    alreadyCurrent,
  };
}

function scryptAsync(password: string, salt: string, keylen: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

/**
 * Non-blocking salted scrypt password hashing (`scrypt:<saltHex>:<derivedHex>`).
 * Used across all server auth flows so password hashing never blocks the Node event loop.
 */
export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export async function verifyPasswordAsync(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !/^[0-9a-f]{128}$/i.test(expectedHex)) return false;
  const derived = await scryptAsync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

/**
 * Legacy synchronous salted scrypt password hashing retained only for backward-compatible
 * synchronous unit callers. Server request paths MUST use `hashPasswordAsync` / `verifyPasswordAsync`.
 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !/^[0-9a-f]{128}$/i.test(expectedHex)) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

/**
 * Constant-time string comparison via SHA-256 digests so differing lengths never leak timing.
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function sha256Token(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}
