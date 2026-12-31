import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

export interface BlobStorageAdapter {
  readonly kind: 'local' | 's3';
  putObject(key: string, body: string | Buffer, contentType?: string): Promise<string>;
  getObject(key: string): Promise<string | null>;
  getObjectBuffer(key: string): Promise<Buffer | null>;
  hasObject(key: string): Promise<boolean>;
  deleteObject(key: string): Promise<void>;
}

const EXTENSION_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.excalidrawlib': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

export function inferBlobContentType(key: string): string {
  const ext = path.extname((key || '').split(/[?#]/, 1)[0]).toLowerCase();
  return EXTENSION_CONTENT_TYPES[ext] || 'application/octet-stream';
}

/**
 * Local disk blob adapter for zero-Docker development.
 * Mirrors S3/R2 key layout under `.hidesign-data/blobs/` with strict path boundary guard.
 */
export class LocalBlobStorage implements BlobStorageAdapter {
  readonly kind = 'local' as const;
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
  }

  private resolveSafePath(key: string): string {
    const clean = key.replace(/^\/+/, '');
    const base = path.resolve(this.rootDir);
    const resolved = path.resolve(base, clean);
    if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) {
      throw new Error(`Unsafe blob key: ${key}`);
    }
    return resolved;
  }

  async putObject(key: string, body: string | Buffer): Promise<string> {
    const abs = this.resolveSafePath(key);
    await fs.mkdir(path.dirname(abs), { recursive: true, mode: 0o700 });
    const tmpPath = `${abs}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    try {
      await fs.writeFile(tmpPath, body, { mode: 0o600 });
      await fs.rename(tmpPath, abs);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
    return key;
  }

  async getObject(key: string): Promise<string | null> {
    try {
      const abs = this.resolveSafePath(key);
      return await fs.readFile(abs, 'utf8');
    } catch {
      return null;
    }
  }

  async getObjectBuffer(key: string): Promise<Buffer | null> {
    try {
      const abs = this.resolveSafePath(key);
      return await fs.readFile(abs);
    } catch {
      return null;
    }
  }

  async hasObject(key: string): Promise<boolean> {
    try {
      const abs = this.resolveSafePath(key);
      await fs.access(abs);
      return true;
    } catch {
      return false;
    }
  }

  async deleteObject(key: string): Promise<void> {
    try {
      const abs = this.resolveSafePath(key);
      await fs.unlink(abs);
    } catch {
      // idempotent
    }
  }
}

export const DEFAULT_S3_REQUEST_TIMEOUT_MS = 8_000;

export interface S3Config {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Defaults to true for custom S3/MinIO endpoints; set false for AWS virtual-hosted bucket URLs */
  forcePathStyle?: boolean;
  /** Per-request HTTP timeout in milliseconds (defaults to S3_REQUEST_TIMEOUT_MS or 8000ms) */
  requestTimeoutMs?: number;
}

export function resolveS3ForcePathStyle(
  explicit?: boolean,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (typeof explicit === 'boolean') return explicit;
  const raw = (env.S3_FORCE_PATH_STYLE || '').trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'off') return false;
  if (raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on') return true;
  return true;
}

export function resolveS3RequestTimeoutMs(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
    return Math.max(50, Math.floor(explicit));
  }
  const raw = Number((env.S3_REQUEST_TIMEOUT_MS || '').trim());
  if (Number.isFinite(raw) && raw > 0) {
    return Math.max(50, Math.floor(raw));
  }
  return DEFAULT_S3_REQUEST_TIMEOUT_MS;
}

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986Segment(seg: string): string {
  return encodeURIComponent(seg).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Zero-dependency AWS Signature V4 S3 / Cloudflare R2 / MinIO object storage adapter.
 * Activated automatically when S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY are set.
 */
export class S3BlobStorage implements BlobStorageAdapter {
  readonly kind = 's3' as const;
  private readonly cfg: S3Config;

  constructor(cfg: S3Config) {
    this.cfg = cfg;
  }

  private resolveObjectUrl(cleanKey: string): URL {
    const base = this.cfg.endpoint.replace(/\/+$/, '');
    const baseUrl = new URL(base);
    const baseHostClean = baseUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const usePathStyle =
      resolveS3ForcePathStyle(this.cfg.forcePathStyle) ||
      net.isIP(baseHostClean) !== 0 ||
      baseHostClean === 'localhost' ||
      this.cfg.bucket.includes('.');
    const basePath = baseUrl.pathname.replace(/\/+$/, '');
    if (usePathStyle) {
      return new URL(
        `${baseUrl.origin}${basePath}/${encodeRfc3986Segment(this.cfg.bucket)}/${cleanKey}`
      );
    }
    const virtualUrl = new URL(baseUrl.toString());
    virtualUrl.hostname = `${this.cfg.bucket}.${baseUrl.hostname}`;
    virtualUrl.pathname = `${basePath}/${cleanKey}`;
    return virtualUrl;
  }

  private createTimeoutSignal(): AbortSignal {
    return AbortSignal.timeout(resolveS3RequestTimeoutMs(this.cfg.requestTimeoutMs));
  }

  private signRequest(
    method: 'GET' | 'HEAD' | 'PUT' | 'DELETE',
    key: string,
    body: Buffer,
    contentType?: string
  ) {
    const cleanKey = key
      .replace(/^\/+/, '')
      .split('/')
      .map((seg) => encodeRfc3986Segment(seg))
      .join('/');
    const url = this.resolveObjectUrl(cleanKey);

    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body);

    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (contentType && method === 'PUT') {
      headers['content-type'] = contentType;
    }

    const sortedKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join('');
    const signedHeaders = sortedKeys.join(';');
    const canonicalRequest = [
      method,
      url.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${this.cfg.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.cfg.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.cfg.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return { url: url.toString(), headers };
  }

  async putObject(key: string, body: string | Buffer, contentType?: string): Promise<string> {
    const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
    const effectiveType = contentType?.trim() || inferBlobContentType(key);
    const { url, headers } = this.signRequest('PUT', key, buf, effectiveType);
    const res = await fetch(url, {
      method: 'PUT',
      headers,
      body: new Uint8Array(buf),
      signal: this.createTimeoutSignal(),
    });
    if (!res.ok) {
      throw new Error(`S3 putObject failed (${res.status}): ${await res.text()}`);
    }
    return key;
  }

  async getObject(key: string): Promise<string | null> {
    const { url, headers } = this.signRequest('GET', key, Buffer.alloc(0));
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: this.createTimeoutSignal(),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`S3 getObject failed (${res.status})`);
    }
    return await res.text();
  }

  async getObjectBuffer(key: string): Promise<Buffer | null> {
    const { url, headers } = this.signRequest('GET', key, Buffer.alloc(0));
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: this.createTimeoutSignal(),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`S3 getObjectBuffer failed (${res.status})`);
    }
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  }

  async hasObject(key: string): Promise<boolean> {
    const { url, headers } = this.signRequest('HEAD', key, Buffer.alloc(0));
    const res = await fetch(url, {
      method: 'HEAD',
      headers,
      signal: this.createTimeoutSignal(),
    });
    if (res.status === 404) return false;
    if (!res.ok) {
      throw new Error(`S3 hasObject failed (${res.status})`);
    }
    return true;
  }

  async deleteObject(key: string): Promise<void> {
    const { url, headers } = this.signRequest('DELETE', key, Buffer.alloc(0));
    const res = await fetch(url, {
      method: 'DELETE',
      headers,
      signal: this.createTimeoutSignal(),
    });
    if (res.status === 404) return;
    if (!res.ok) {
      throw new Error(`S3 deleteObject failed (${res.status}): ${await res.text().catch(() => '')}`);
    }
  }
}

export function resolveDataRoot(): string {
  const override = process.env.HIDESIGN_DATA_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  const cwd = process.cwd();
  const monorepoRoot = cwd.endsWith(`${path.sep}apps${path.sep}web`)
    ? path.resolve(cwd, '..', '..')
    : cwd;
  return path.join(monorepoRoot, '.hidesign-data');
}

export function createBlobStorage(): BlobStorageAdapter {
  const endpoint = process.env.S3_ENDPOINT?.trim();
  const bucket = process.env.S3_BUCKET?.trim();
  const accessKeyId = process.env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY?.trim();

  if (endpoint && bucket && accessKeyId && secretAccessKey) {
    return new S3BlobStorage({
      endpoint,
      bucket,
      region: process.env.S3_REGION?.trim() || 'auto',
      accessKeyId,
      secretAccessKey,
      forcePathStyle: resolveS3ForcePathStyle(),
      requestTimeoutMs: resolveS3RequestTimeoutMs(),
    });
  }

  const root = path.join(resolveDataRoot(), 'blobs');
  return new LocalBlobStorage(root);
}
