import { execFile } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import tls from 'node:tls';
import zlib from 'node:zlib';

const INITIAL_GLOBAL_FETCH = globalThis.fetch;

const CA_FILE_ENV_KEYS = [
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'PIP_CERT',
  'GIT_SSL_CAINFO',
  'AWS_CA_BUNDLE',
  'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH',
  'npm_config_cafile',
] as const;

const PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
] as const;

const SUPPORTED_PROXY_PROTOCOLS = new Set([
  'http:',
  'https:',
  'socks5:',
  'socks5h:',
  'socks:',
]);

const PEM_CERT_BLOCK_RE =
  /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]+?-----END CERTIFICATE-----/g;

const LOCAL_TUN_IFACE_RE =
  /^(utun|tun|tap|wintun|clash|mihomo|meta|sing|surge|stash|hiddify|v2ray|nekoray|nekobox|flclash|shadowrocket|sparkle|loon|quantumult)/i;

/**
 * Full OS root CA bundles (e.g. `/etc/ssl/cert.pem`, `/opt/homebrew/etc/openssl@3/cert.pem`)
 * carry ~120-160 root certificates. Files with fewer than 20 certificates are custom/proxy CAs
 * (e.g. corporate Zscaler/Proxyman/Charles CA or ephemeral wrapper `proxy_cert_*.pem`) which,
 * if left in `SSL_CERT_FILE` under shared-OpenSSL Node builds, replace all public roots and
 * break public HTTPS verification with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`.
 */
const MIN_FULL_ROOT_BUNDLE_CERTS = 20;
const MAX_CA_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CONNECT_HEADER_BYTES = 32 * 1024;
const DEFAULT_PROXY_CONNECT_TIMEOUT_MS = 10_000;
const LOOPBACK_PROXY_CONNECT_TIMEOUT_MS = 4_000;
const UPSTREAM_SOCKET_IDLE_TIMEOUT_MS = 300_000;
const DEAD_PROXY_TTL_MS = 10_000;
const MAC_SYSTEM_PROXY_CACHE_TTL_MS = 10_000;
const MAX_REDIRECT_HOPS = 20;
const NULL_BODY_STATUS_CODES = new Set([101, 204, 205, 304]);
const FOLLOWABLE_REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_AUTH_HEADERS = [
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'cookie',
];

interface TlsRuntimeState {
  initialized: boolean;
  systemCasLoaded: boolean;
  systemCasAdded: boolean;
  trustedCaCerts: string[];
  lastEnvSignature: string;
}

const tlsState: TlsRuntimeState = {
  initialized: false,
  systemCasLoaded: false,
  systemCasAdded: false,
  trustedCaCerts: [],
  lastEnvSignature: '',
};

const deadLoopbackProxyUntil = new Map<string, number>();

export interface MacSystemProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
  socksProxy?: string;
  exceptions: string[];
  excludeSimpleHostnames: boolean;
}

let cachedMacProxy: { expiresAt: number; value: MacSystemProxyConfig | null } | null = null;

function isSocksProtocol(protocol: string): boolean {
  return protocol === 'socks5:' || protocol === 'socks5h:' || protocol === 'socks:';
}

export function defaultPortForProxyProtocol(protocol: string): number {
  if (protocol === 'https:') return 443;
  if (isSocksProtocol(protocol)) return 1080;
  return 80;
}

function normalizeProxyCacheKey(proxyUrl: URL): string {
  const host = stripBrackets(proxyUrl.hostname).toLowerCase();
  const port = proxyUrl.port || String(defaultPortForProxyProtocol(proxyUrl.protocol));
  const family = isSocksProtocol(proxyUrl.protocol) ? 'socks5:' : proxyUrl.protocol;
  return `${family}//${host}:${port}`;
}

function isReadableFileSync(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CA_FILE_BYTES) {
      return false;
    }
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function isExistingDirSync(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function fileStateSignatureToken(rawPath: string | undefined): string {
  const trimmed = (rawPath || '').trim();
  if (!trimmed) return '';
  try {
    const st = fs.statSync(trimmed);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CA_FILE_BYTES) {
      return `${trimmed}:invalid`;
    }
    return `${trimmed}:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return `${trimmed}:missing`;
  }
}

function dirStateSignatureToken(rawDirs: string | undefined): string {
  const trimmed = (rawDirs || '').trim();
  if (!trimmed) return '';
  return trimmed
    .split(path.delimiter)
    .map((d) => {
      const clean = d.trim();
      if (!clean) return '';
      return isExistingDirSync(clean) ? `${clean}:ok` : `${clean}:missing`;
    })
    .join(';');
}

export function extractPemCertificatesFromText(pemText: string): string[] {
  if (!pemText) return [];
  const matches = pemText.match(PEM_CERT_BLOCK_RE);
  if (!matches) return [];
  return matches.map((block) => block.trim());
}

function readPemCertificatesFromFileSync(filePath: string): string[] {
  if (!isReadableFileSync(filePath)) return [];
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return extractPemCertificatesFromText(content);
  } catch {
    return [];
  }
}

function computeCaEnvSignature(env: NodeJS.ProcessEnv): string {
  return [
    ...CA_FILE_ENV_KEYS.map((k) => fileStateSignatureToken(env[k])),
    dirStateSignatureToken(env.SSL_CERT_DIR),
  ].join('|');
}

type TlsWithCaApis = typeof tls & {
  getCACertificates?: (type?: 'default' | 'system' | 'bundled' | 'extra') => string[];
  setDefaultCACertificates?: (certs: ReadonlyArray<string>) => void;
};

function getBundledAndExtraNodeCas(): string[] {
  const tlsExt = tls as TlsWithCaApis;
  if (typeof tlsExt.getCACertificates === 'function') {
    const bundled = tlsExt.getCACertificates('bundled') || [];
    const extra = tlsExt.getCACertificates('extra') || [];
    if (bundled.length > 0) {
      return [...bundled, ...extra];
    }
  }
  return Array.from(tls.rootCertificates || []);
}

/**
 * Ensures Node.js TLS verification always retains public Mozilla Root CAs even on shared-OpenSSL
 * builds (such as macOS Homebrew Node 22/24/25 or distro Node) when `SSL_CERT_FILE` / `SSL_CERT_DIR`
 * / `NODE_EXTRA_CA_CERTS` points to a deleted temp file or a single-cert local/corporate MITM CA:
 * - Removes CA bundle env vars whose target files no longer exist on disk (including files deleted
 *   after server boot, detected via stat signature).
 * - Additively merges any valid custom CA certificates from `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS`
 *   on top of Node's bundled root store (`tls.setDefaultCACertificates`), never discarding public roots.
 * - Clears partial (<20 certs) `SSL_CERT_FILE` from `env` after absorbing its certificates into
 *   `NODE_EXTRA_CA_CERTS` / `trustedCaCerts` so OpenSSL `X509_STORE_set_default_paths` cannot
 *   blackhole public HTTPS endpoints with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`.
 */
export function ensureHealthyNodeTlsStore(env: NodeJS.ProcessEnv = process.env): string[] {
  const currentSig = computeCaEnvSignature(env);
  if (
    env === process.env &&
    tlsState.initialized &&
    tlsState.lastEnvSignature === currentSig &&
    tlsState.trustedCaCerts.length > 0
  ) {
    return tlsState.trustedCaCerts;
  }

  // 1. Strip non-existent CA bundle file paths so OpenSSL & child CLIs never fail on deleted temp certs
  for (const key of CA_FILE_ENV_KEYS) {
    const val = env[key]?.trim();
    if (val && !isReadableFileSync(val)) {
      delete env[key];
    }
  }

  if (env.SSL_CERT_DIR?.trim()) {
    const validDirs = env.SSL_CERT_DIR
      .split(path.delimiter)
      .map((d) => d.trim())
      .filter((d) => d.length > 0 && isExistingDirSync(d));
    if (validDirs.length > 0) {
      env.SSL_CERT_DIR = validDirs.join(path.delimiter);
    } else {
      delete env.SSL_CERT_DIR;
    }
  }

  // 2. Collect custom certs from SSL_CERT_FILE & NODE_EXTRA_CA_CERTS before sanitizing SSL_CERT_FILE
  const sslCertFile = env.SSL_CERT_FILE?.trim();
  const extraCaFile = env.NODE_EXTRA_CA_CERTS?.trim();
  const sslFileCerts = sslCertFile ? readPemCertificatesFromFileSync(sslCertFile) : [];
  const extraFileCerts = extraCaFile ? readPemCertificatesFromFileSync(extraCaFile) : [];

  if (sslCertFile && sslFileCerts.length < MIN_FULL_ROOT_BUNDLE_CERTS) {
    // Partial/single-CA PEM in SSL_CERT_FILE wipes public roots in shared-OpenSSL Node.
    // Promote valid custom cert path to additive NODE_EXTRA_CA_CERTS (if unset) and clear SSL_CERT_FILE.
    if (sslFileCerts.length > 0 && !env.NODE_EXTRA_CA_CERTS) {
      env.NODE_EXTRA_CA_CERTS = sslCertFile;
    }
    delete env.SSL_CERT_FILE;
  }

  const deduped = new Set<string>(env === process.env ? tlsState.trustedCaCerts : []);
  for (const cert of getBundledAndExtraNodeCas()) {
    if (cert) deduped.add(cert.trim());
  }
  for (const cert of sslFileCerts) {
    deduped.add(cert);
  }
  for (const cert of extraFileCerts) {
    deduped.add(cert);
  }

  const merged = Array.from(deduped);
  const tlsExt = tls as TlsWithCaApis;
  if (env === process.env && typeof tlsExt.setDefaultCACertificates === 'function' && merged.length > 0) {
    try {
      tlsExt.setDefaultCACertificates(merged);
    } catch {
      // Ignore if restricted by runtime flags
    }
  }

  if (env === process.env) {
    tlsState.initialized = true;
    tlsState.trustedCaCerts = merged;
    tlsState.lastEnvSignature = computeCaEnvSignature(env);
  }

  return merged;
}

function resolveEffectiveCaCerts(env?: Record<string, string | undefined>): string[] {
  const base = ensureHealthyNodeTlsStore(process.env);
  if (!env || env === process.env) {
    return base;
  }
  const sslFile = env.SSL_CERT_FILE?.trim();
  const extraFile = env.NODE_EXTRA_CA_CERTS?.trim();
  if (!sslFile && !extraFile) {
    return base;
  }
  const sslCerts = sslFile ? readPemCertificatesFromFileSync(sslFile) : [];
  const extraCerts = extraFile ? readPemCertificatesFromFileSync(extraFile) : [];
  if (sslCerts.length === 0 && extraCerts.length === 0) {
    return base;
  }
  const combined = new Set<string>(base);
  for (const c of sslCerts) combined.add(c);
  for (const c of extraCerts) combined.add(c);
  return Array.from(combined);
}

/**
 * Lazily loads OS Keychain / System CA certificates (`tls.getCACertificates('system')`) at most
 * once per process when an HTTPS request encounters a local issuer / custom MITM CA error.
 * Avoids the ~3-5s macOS Keychain cold-start cost during normal operation.
 */
export function tryLoadSystemKeychainCasOnce(): boolean {
  if (tlsState.systemCasLoaded) return false;
  tlsState.systemCasLoaded = true;

  const tlsExt = tls as TlsWithCaApis;
  if (typeof tlsExt.getCACertificates !== 'function') {
    return false;
  }

  try {
    const systemCerts = tlsExt.getCACertificates('system') || [];
    if (systemCerts.length === 0) return false;

    const current = new Set<string>(ensureHealthyNodeTlsStore());
    const beforeSize = current.size;
    for (const cert of systemCerts) {
      if (cert?.trim()) current.add(cert.trim());
    }
    if (current.size === beforeSize) {
      return false;
    }

    const merged = Array.from(current);
    tlsState.trustedCaCerts = merged;
    tlsState.systemCasAdded = true;
    if (typeof tlsExt.setDefaultCACertificates === 'function') {
      tlsExt.setDefaultCACertificates(merged);
    }
    return true;
  } catch {
    return false;
  }
}

function shouldRetryWithSystemKeychainCas(err: unknown, hadSystemCasBeforeAttempt: boolean): boolean {
  if (!isTlsCertificateIssuerError(err)) return false;
  if (tryLoadSystemKeychainCasOnce()) return true;
  return !hadSystemCasBeforeAttempt && tlsState.systemCasAdded;
}

export function isTlsCertificateIssuerError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const obj = cur as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
      lastError?: unknown;
      errors?: unknown;
    };
    const code = typeof obj.code === 'string' ? obj.code : '';
    const msg = typeof obj.message === 'string' ? obj.message : '';
    if (
      /^(UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_UNTRUSTED)$/i.test(
        code
      ) ||
      /unable to get local issuer certificate|unable to verify the first certificate|self[- ]signed certificate in certificate chain/i.test(
        msg
      )
    ) {
      return true;
    }
    cur =
      obj.cause ??
      obj.lastError ??
      (Array.isArray(obj.errors) && obj.errors.length > 0
        ? obj.errors[obj.errors.length - 1]
        : undefined);
  }
  return false;
}

export function isPreResponseNetworkError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const obj = cur as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (obj.name === 'AbortError') return false;
    const code = typeof obj.code === 'string' ? obj.code : '';
    const msg = typeof obj.message === 'string' ? obj.message : '';
    if (
      /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EHOSTDOWN|EADDRNOTAVAIL|ENOTFOUND|EAI_AGAIN|EPIPE|EPROTO|ERR_TLS_CERT_ALTNAME_INVALID|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_SOCKET)$/i.test(
        code
      ) ||
      /^ERR_SSL_/i.test(code) ||
      /econnrefused|econnreset|etimedout|enetunreach|ehostunreach|socket hang up|connect timeout|headers timeout|hostname\/ip does not match certificate|tlsv1 alert|sslv3 alert|wrong version number/i.test(
        msg
      )
    ) {
      return true;
    }
    cur =
      obj.cause ??
      (Array.isArray(obj.errors) && obj.errors.length > 0
        ? obj.errors[obj.errors.length - 1]
        : undefined);
  }
  return false;
}

function stripBrackets(host: string): string {
  return host.replace(/^\[|\]$/g, '');
}

export function isLoopbackHostname(host: string): boolean {
  const clean = stripBrackets(host).toLowerCase();
  return (
    clean === 'localhost' ||
    clean.endsWith('.localhost') ||
    clean === '::1' ||
    clean === '0:0:0:0:0:0:0:1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean)
  );
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    acc = ((acc << 8) | n) >>> 0;
  }
  return acc >>> 0;
}

function ipv6ToBytes(rawInput: string): Buffer | null {
  const withoutZone = stripBrackets(rawInput).split('%')[0].toLowerCase();
  if (!withoutZone.includes(':')) return null;

  let working = withoutZone;
  const lastColon = working.lastIndexOf(':');
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map((s) => Number(s));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (seg: string): number[] | null => {
    if (!seg) return [];
    const pieces = seg.split(':');
    const out: number[] = [];
    for (const p of pieces) {
      if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };

  let groups: number[] | null = null;
  if (doubleColonParts.length === 1) {
    const parsed = parseSegment(doubleColonParts[0]);
    if (parsed && parsed.length === 8) groups = parsed;
  } else {
    const left = parseSegment(doubleColonParts[0]);
    const right = parseSegment(doubleColonParts[1]);
    if (left && right && left.length + right.length <= 7) {
      const missing = 8 - (left.length + right.length);
      groups = [...left, ...new Array<number>(missing).fill(0), ...right];
    }
  }

  if (!groups || groups.length !== 8) return null;
  const buf = Buffer.allocUnsafe(16);
  for (let i = 0; i < 8; i += 1) {
    buf.writeUInt16BE(groups[i], i * 2);
  }
  return buf;
}

function matchesIpv4Cidr(ip: string, cidr: string): boolean {
  const slash = cidr.indexOf('/');
  if (slash <= 0) return false;
  const baseIp = ipv4ToUint32(cidr.slice(0, slash).trim());
  const prefix = Number(cidr.slice(slash + 1).trim());
  const targetIp = ipv4ToUint32(ip);
  if (baseIp === null || targetIp === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (baseIp & mask) === (targetIp & mask);
}

function isDefaultNonProxiedIp(host: string): boolean {
  const clean = stripBrackets(host).toLowerCase();
  if (isLoopbackHostname(clean) || clean === '0.0.0.0') return true;
  const ipNum = ipv4ToUint32(clean);
  if (ipNum !== null) {
    const a = (ipNum >>> 24) & 0xff;
    const b = (ipNum >>> 16) & 0xff;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
  }
  if (clean.startsWith('fe80:')) return true;
  return false;
}

function hasActiveLocalTunProxy(): boolean {
  try {
    for (const rawServer of dns.getServers() || []) {
      const host = stripBrackets(rawServer.trim()).toLowerCase();
      if (/^198\.1[89]\.\d{1,3}\.\d{1,3}(?::\d+)?$/.test(host)) return true;
      if (host.startsWith('fc00:') || host.startsWith('fdfe:dcba:9876:')) return true;
    }
  } catch {
    // ignore resolver query failure
  }

  try {
    const ifaces = os.networkInterfaces();
    for (const [ifaceName, entries] of Object.entries(ifaces || {})) {
      if (!Array.isArray(entries)) continue;
      const isTun = LOCAL_TUN_IFACE_RE.test(ifaceName);
      for (const entry of entries) {
        const addr = (entry?.address || '').toLowerCase();
        if (/^198\.1[89]\.\d{1,3}\.\d{1,3}$/.test(addr)) return true;
        if (isTun && /^172\.19\.\d{1,3}\.\d{1,3}$/.test(addr)) return true;
        if (isTun && (addr.startsWith('fc00:') || addr.startsWith('fdfe:dcba:9876:'))) return true;
      }
    }
  } catch {
    // ignore interface query failure
  }

  return false;
}

export function shouldBypassProxy(
  targetUrl: URL,
  noProxyEntries: ReadonlyArray<string>,
  excludeSimpleHostnames = false
): boolean {
  const host = stripBrackets(targetUrl.hostname).toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (isDefaultNonProxiedIp(host) || host.endsWith('.local')) {
    return true;
  }
  if (excludeSimpleHostnames && net.isIP(host) === 0 && !host.includes('.')) {
    return true;
  }

  const effectivePort =
    targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : targetUrl.protocol === 'http:' ? '80' : '');

  for (const rawRule of noProxyEntries) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;

    if (rule.includes('/') && matchesIpv4Cidr(host, rule)) {
      return true;
    }

    let ruleHost = rule;
    let rulePort = '';
    if (rule.startsWith('[')) {
      const closeIdx = rule.indexOf(']');
      if (closeIdx > 0) {
        ruleHost = rule.slice(1, closeIdx);
        if (rule[closeIdx + 1] === ':') {
          rulePort = rule.slice(closeIdx + 2);
        }
      }
    } else {
      const colonIdx = rule.lastIndexOf(':');
      if (colonIdx > 0 && rule.indexOf(':') === colonIdx) {
        ruleHost = rule.slice(0, colonIdx);
        rulePort = rule.slice(colonIdx + 1);
      }
    }

    if (rulePort && rulePort !== effectivePort) {
      continue;
    }

    const normalizedRuleHost = ruleHost.replace(/^\*\./, '.').replace(/\.+$/, '');
    if (!normalizedRuleHost) continue;

    if (normalizedRuleHost.startsWith('.')) {
      const bare = normalizedRuleHost.slice(1);
      if (host === bare || host.endsWith(normalizedRuleHost)) {
        return true;
      }
    } else if (host === normalizedRuleHost || host.endsWith(`.${normalizedRuleHost}`)) {
      return true;
    }
  }

  return false;
}

export function resolveExplicitHttpProxyFromEnv(
  targetUrl: URL,
  env: Record<string, string | undefined> = process.env
): string | null {
  const rawNoProxy = env.NO_PROXY ?? env.no_proxy ?? '';
  const noProxyList = rawNoProxy.split(',').map((s) => s.trim()).filter(Boolean);
  if (shouldBypassProxy(targetUrl, noProxyList, false)) {
    return null;
  }

  const rawProxy =
    targetUrl.protocol === 'https:'
      ? env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy
      : targetUrl.protocol === 'http:'
        ? env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy
        : undefined;

  const trimmed = (rawProxy || '').trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol)) {
      return null;
    }
    const key = normalizeProxyCacheKey(parsed);
    const deadUntil = deadLoopbackProxyUntil.get(key);
    if (deadUntil && deadUntil > Date.now()) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export const resolveExplicitProxyFromEnv = resolveExplicitHttpProxyFromEnv;

export function parseScutilProxyOutput(output: string): MacSystemProxyConfig {
  const getField = (name: string): string | undefined => {
    const m = output.match(new RegExp(`^\\s*${name}\\s*:\\s*(.+?)\\s*$`, 'm'));
    return m?.[1]?.trim();
  };

  const httpEnable = getField('HTTPEnable') === '1';
  const httpHost = getField('HTTPProxy');
  const httpPort = getField('HTTPPort');
  const httpsEnable = getField('HTTPSEnable') === '1';
  const httpsHost = getField('HTTPSProxy');
  const httpsPort = getField('HTTPSPort');
  const socksEnable = getField('SOCKSEnable') === '1';
  const socksHost = getField('SOCKSProxy');
  const socksPort = getField('SOCKSPort');
  const excludeSimpleHostnames = getField('ExcludeSimpleHostnames') === '1';

  const exceptions: string[] = [];
  const blockMatch = output.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/);
  if (blockMatch?.[1]) {
    for (const line of blockMatch[1].split(/\r?\n/)) {
      const itemMatch = line.match(/^\s*\d+\s*:\s*(.+?)\s*$/);
      if (itemMatch?.[1]) {
        exceptions.push(itemMatch[1].trim());
      }
    }
  }

  const formatHost = (h: string) => (h.includes(':') && !h.startsWith('[') ? `[${h}]` : h);

  return {
    httpProxy:
      httpEnable && httpHost && httpPort && /^\d+$/.test(httpPort)
        ? `http://${formatHost(httpHost)}:${httpPort}`
        : undefined,
    httpsProxy:
      httpsEnable && httpsHost && httpsPort && /^\d+$/.test(httpsPort)
        ? `http://${formatHost(httpsHost)}:${httpsPort}`
        : undefined,
    socksProxy:
      socksEnable && socksHost && socksPort && /^\d+$/.test(socksPort)
        ? `socks5h://${formatHost(socksHost)}:${socksPort}`
        : undefined,
    exceptions,
    excludeSimpleHostnames,
  };
}

export async function getMacOsSystemProxyForUrl(targetUrl: URL): Promise<string | null> {
  if (process.platform !== 'darwin') return null;

  const now = Date.now();
  let config: MacSystemProxyConfig | null = null;
  if (cachedMacProxy && cachedMacProxy.expiresAt > now) {
    config = cachedMacProxy.value;
  } else {
    config = await new Promise<MacSystemProxyConfig | null>((resolve) => {
      execFile('scutil', ['--proxy'], { timeout: 1200 }, (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        try {
          resolve(parseScutilProxyOutput(String(stdout)));
        } catch {
          resolve(null);
        }
      });
    });
    cachedMacProxy = { expiresAt: Date.now() + MAC_SYSTEM_PROXY_CACHE_TTL_MS, value: config };
  }

  if (!config) return null;
  if (shouldBypassProxy(targetUrl, config.exceptions, config.excludeSimpleHostnames)) {
    return null;
  }

  const candidate =
    targetUrl.protocol === 'https:'
      ? config.httpsProxy || config.httpProxy || config.socksProxy
      : targetUrl.protocol === 'http:'
        ? config.httpProxy || config.socksProxy
        : undefined;
  if (!candidate) return null;

  try {
    const parsed = new URL(candidate);
    const key = normalizeProxyCacheKey(parsed);
    const deadUntil = deadLoopbackProxyUntil.get(key);
    if (deadUntil && deadUntil > Date.now()) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export async function isLoopbackTcpPortOpen(
  host: string,
  port: number,
  timeoutMs = 200
): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  const connectHost = stripBrackets(host);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.connect({ host: connectHost, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/**
 * Cleans dead loopback proxy variables (e.g. `HTTPS_PROXY=http://127.0.0.1:58392` left over from
 * an exited wrapper/IDE session or closed local proxy client) and missing CA bundle files from an
 * environment dictionary so Node workers, headless browsers, and local CLI subprocesses (`codex`,
 * `claude`) do not fail with `ECONNREFUSED` or `No such file or directory`.
 */
export async function sanitizeDeadProxyAndCaEnv(
  env: Record<string, string | undefined> = process.env
): Promise<void> {
  ensureHealthyNodeTlsStore(env as NodeJS.ProcessEnv);

  const checkedPorts = new Map<string, boolean>();
  let removedDeadLoopbackProxy = false;

  for (const key of PROXY_ENV_KEYS) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    if (!isLoopbackHostname(parsed.hostname)) continue;
    const port = Number(parsed.port || defaultPortForProxyProtocol(parsed.protocol));
    const cacheKey = `${stripBrackets(parsed.hostname).toLowerCase()}:${port}`;
    let alive = checkedPorts.get(cacheKey);
    if (alive === undefined) {
      alive = await isLoopbackTcpPortOpen(parsed.hostname, port, 200);
      checkedPorts.set(cacheKey, alive);
    }
    if (!alive) {
      delete env[key];
      removedDeadLoopbackProxy = true;
      deadLoopbackProxyUntil.set(normalizeProxyCacheKey(parsed), Date.now() + DEAD_PROXY_TTL_MS);
    }
  }

  // If a dead ephemeral wrapper proxy was stripped and NODE_EXTRA_CA_CERTS points to an ephemeral
  // `/proxy_cert_*.pem` file from that dead wrapper, clean it as well so child CLIs stay clean.
  if (
    removedDeadLoopbackProxy &&
    env.NODE_EXTRA_CA_CERTS &&
    /[\\/]proxy_cert_\d+\.pem$/i.test(env.NODE_EXTRA_CA_CERTS.trim())
  ) {
    delete env.NODE_EXTRA_CA_CERTS;
  }
}

export class ProxyTunnelError extends Error {
  readonly beforeOriginRequest: boolean;

  constructor(message: string, opts: { beforeOriginRequest: boolean; cause?: unknown }) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ProxyTunnelError';
    this.beforeOriginRequest = opts.beforeOriginRequest;
  }
}

function markDeadLoopbackProxyIfRefused(proxyUrl: URL, err: unknown): void {
  if (!isLoopbackHostname(proxyUrl.hostname)) return;
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  if (code === 'ECONNREFUSED' || code === 'EADDRNOTAVAIL') {
    deadLoopbackProxyUntil.set(normalizeProxyCacheKey(proxyUrl), Date.now() + DEAD_PROXY_TTL_MS);
  }
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

async function normalizeBodyToBuffer(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          chunks.push(buf);
          total += buf.byteLength;
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    return Buffer.concat(chunks, total);
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  return Buffer.from(String(body), 'utf8');
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username || '');
  const pass = decodeURIComponent(proxyUrl.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function proxyHandshakeTimeoutMs(proxyUrl: URL): number {
  return isLoopbackHostname(proxyUrl.hostname)
    ? LOOPBACK_PROXY_CONNECT_TIMEOUT_MS
    : DEFAULT_PROXY_CONNECT_TIMEOUT_MS;
}

function openProxySocket(
  proxyUrl: URL,
  caCerts: string[],
  signal?: AbortSignal | null
): Promise<net.Socket | tls.TLSSocket> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }

  const proxyHost = stripBrackets(proxyUrl.hostname);
  const proxyPort = Number(proxyUrl.port || defaultPortForProxyProtocol(proxyUrl.protocol));
  const timeoutMs = proxyHandshakeTimeoutMs(proxyUrl);

  return new Promise((resolve, reject) => {
    let settled = false;
    const socket =
      proxyUrl.protocol === 'https:'
        ? tls.connect({
            host: proxyHost,
            port: proxyPort,
            ...(net.isIP(proxyHost) === 0 ? { servername: proxyHost } : {}),
            ca: caCerts.length > 0 ? caCerts : undefined,
          })
        : net.connect({ host: proxyHost, port: proxyPort });

    const connectEvent = proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect';

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(
        new ProxyTunnelError(`Connecting to proxy ${proxyUrl.host} timed out`, {
          beforeOriginRequest: true,
        })
      );
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(createAbortError(signal?.reason));
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      markDeadLoopbackProxyIfRefused(proxyUrl, err);
      socket.destroy();
      reject(
        new ProxyTunnelError(`Failed to connect to proxy ${proxyUrl.host}: ${err.message}`, {
          beforeOriginRequest: true,
          cause: err,
        })
      );
    };

    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener(connectEvent, onConnect);
      socket.removeListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once(connectEvent, onConnect);
    socket.once('error', onError);
  });
}

function upgradeTunnelSocketToTls(
  rawSocket: net.Socket | tls.TLSSocket,
  targetUrl: URL,
  caCerts: string[],
  signal?: AbortSignal | null
): Promise<tls.TLSSocket> {
  const rawHost = stripBrackets(targetUrl.hostname);
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    let settled = false;
    const tlsSocket = tls.connect({
      socket: rawSocket,
      ...(net.isIP(rawHost) === 0 ? { servername: rawHost } : {}),
      ca: caCerts.length > 0 ? caCerts : undefined,
      ALPNProtocols: ['http/1.1'],
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.destroy();
      rawSocket.destroy();
      reject(new Error(`TLS connection to ${rawHost} over proxy timed out`));
    }, DEFAULT_PROXY_CONNECT_TIMEOUT_MS);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.destroy();
      rawSocket.destroy();
      reject(createAbortError(signal?.reason));
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.destroy();
      rawSocket.destroy();
      reject(err);
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        Object.assign(new Error(`Socket closed during TLS handshake with ${rawHost}`), {
          code: 'ECONNRESET',
        })
      );
    };

    const onSecure = () => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.once('close', () => {
        if (!rawSocket.destroyed) {
          rawSocket.destroy();
        }
      });
      resolve(tlsSocket);
    };

    const cleanup = () => {
      clearTimeout(timer);
      tlsSocket.removeListener('secureConnect', onSecure);
      tlsSocket.removeListener('error', onError);
      tlsSocket.removeListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    tlsSocket.once('secureConnect', onSecure);
    tlsSocket.once('error', onError);
    tlsSocket.once('close', onClose);
  });
}

function findHttpHeaderTerminator(buf: Buffer): { index: number; length: number } | null {
  const crlf = buf.indexOf('\r\n\r\n');
  const lf = buf.indexOf('\n\n');
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    return { index: crlf, length: 4 };
  }
  if (lf !== -1) {
    return { index: lf, length: 2 };
  }
  return null;
}

async function establishHttpsConnectTunnel(
  proxyUrl: URL,
  targetUrl: URL,
  caCerts: string[],
  signal?: AbortSignal | null
): Promise<tls.TLSSocket> {
  const rawSocket = await openProxySocket(proxyUrl, caCerts, signal);
  const targetPort = Number(targetUrl.port || 443);
  const rawHost = stripBrackets(targetUrl.hostname);
  const authorityHost = rawHost.includes(':') ? `[${rawHost}]` : rawHost;
  const authority = `${authorityHost}:${targetPort}`;
  const proxyAuth = buildProxyAuthHeader(proxyUrl);

  const connectLines = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    'Proxy-Connection: keep-alive',
    ...(proxyAuth ? [`Proxy-Authorization: ${proxyAuth}`] : []),
    '',
    '',
  ].join('\r\n');

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let headerBuf = Buffer.alloc(0);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rawSocket.destroy();
      reject(
        new ProxyTunnelError(`Proxy CONNECT tunnel to ${authority} timed out`, {
          beforeOriginRequest: true,
        })
      );
    }, DEFAULT_PROXY_CONNECT_TIMEOUT_MS);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rawSocket.destroy();
      reject(createAbortError(signal?.reason));
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rawSocket.destroy();
      reject(
        new ProxyTunnelError(`Proxy CONNECT error for ${authority}: ${err.message}`, {
          beforeOriginRequest: true,
          cause: err,
        })
      );
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new ProxyTunnelError(`Proxy closed socket before establishing CONNECT tunnel to ${authority}`, {
          beforeOriginRequest: true,
        })
      );
    };

    const onData = (chunk: Buffer) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const term = findHttpHeaderTerminator(headerBuf);
      if (!term) {
        if (headerBuf.byteLength > MAX_CONNECT_HEADER_BYTES) {
          settled = true;
          cleanup();
          rawSocket.destroy();
          reject(
            new ProxyTunnelError('Proxy CONNECT response header exceeded limit', {
              beforeOriginRequest: true,
            })
          );
        }
        return;
      }

      const statusLine =
        headerBuf.subarray(0, term.index).toString('latin1').split(/\r?\n/)[0] || '';
      const statusMatch = statusLine.match(/^HTTP\/1\.[01]\s+(\d{3})/i);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      const remainder = headerBuf.subarray(term.index + term.length);

      settled = true;
      cleanup();

      if (statusCode !== 200) {
        rawSocket.destroy();
        const authSuffix = statusCode === 407 ? ' (Proxy Authentication Required)' : '';
        reject(
          new ProxyTunnelError(
            `Proxy ${proxyUrl.host} rejected CONNECT to ${authority} with HTTP ${statusCode || 'invalid'}${authSuffix}`,
            { beforeOriginRequest: true }
          )
        );
        return;
      }

      if (remainder.byteLength > 0) {
        rawSocket.unshift(remainder);
      }
      resolve();
    };

    const cleanup = () => {
      clearTimeout(timer);
      rawSocket.removeListener('data', onData);
      rawSocket.removeListener('error', onError);
      rawSocket.removeListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    rawSocket.on('data', onData);
    rawSocket.once('error', onError);
    rawSocket.once('close', onClose);
    rawSocket.write(connectLines);
  });

  return upgradeTunnelSocketToTls(rawSocket, targetUrl, caCerts, signal);
}

/**
 * Establishes an RFC 1928 SOCKS5 `CONNECT` tunnel (with optional RFC 1929 username/password auth)
 * to `targetUrl.hostname:port`. Every failure during greeting, auth, or `CONNECT` occurs strictly
 * before any origin bytes are sent (`beforeOriginRequest: true`).
 */
async function openSocks5TunnelSocket(
  proxyUrl: URL,
  targetUrl: URL,
  signal?: AbortSignal | null
): Promise<net.Socket> {
  const socket = (await openProxySocket(proxyUrl, [], signal)) as net.Socket;
  const rawHost = stripBrackets(targetUrl.hostname);
  const targetPort = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));

  let buf = Buffer.alloc(0);
  let totalRead = 0;
  let fatalErr: Error | null = null;
  let pendingNeeded = 0;
  let pendingResolve: ((chunk: Buffer) => void) | null = null;
  let pendingReject: ((err: Error) => void) | null = null;

  const failWaiter = (err: Error) => {
    if (!fatalErr) fatalErr = err;
    if (pendingReject) {
      const rej = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      pendingNeeded = 0;
      rej(err);
    }
  };

  const timer = setTimeout(() => {
    socket.destroy();
    failWaiter(
      new ProxyTunnelError(`SOCKS5 CONNECT tunnel to ${rawHost}:${targetPort} timed out`, {
        beforeOriginRequest: true,
      })
    );
  }, DEFAULT_PROXY_CONNECT_TIMEOUT_MS);
  timer.unref?.();

  const onAbort = () => {
    socket.destroy();
    failWaiter(createAbortError(signal?.reason));
  };

  const onError = (err: Error) => {
    socket.destroy();
    failWaiter(
      new ProxyTunnelError(`SOCKS5 proxy error for ${rawHost}:${targetPort}: ${err.message}`, {
        beforeOriginRequest: true,
        cause: err,
      })
    );
  };

  const onClose = () => {
    failWaiter(
      new ProxyTunnelError(`SOCKS5 proxy closed socket before connecting to ${rawHost}:${targetPort}`, {
        beforeOriginRequest: true,
      })
    );
  };

  const onData = (chunk: Buffer) => {
    totalRead += chunk.byteLength;
    if (totalRead > MAX_CONNECT_HEADER_BYTES) {
      socket.destroy();
      failWaiter(
        new ProxyTunnelError('SOCKS5 handshake response exceeded limit', {
          beforeOriginRequest: true,
        })
      );
      return;
    }
    buf = Buffer.concat([buf, chunk]);
    if (pendingResolve && buf.byteLength >= pendingNeeded) {
      const out = buf.subarray(0, pendingNeeded);
      buf = buf.subarray(pendingNeeded);
      const resFn = pendingResolve;
      pendingResolve = null;
      pendingReject = null;
      pendingNeeded = 0;
      resFn(out);
    }
  };

  const cleanup = () => {
    clearTimeout(timer);
    socket.removeListener('data', onData);
    socket.removeListener('error', onError);
    socket.removeListener('close', onClose);
    signal?.removeEventListener('abort', onAbort);
  };

  const readExact = (n: number): Promise<Buffer> => {
    if (fatalErr) return Promise.reject(fatalErr);
    if (buf.byteLength >= n) {
      const out = buf.subarray(0, n);
      buf = buf.subarray(n);
      return Promise.resolve(out);
    }
    return new Promise<Buffer>((resolve, reject) => {
      pendingNeeded = n;
      pendingResolve = resolve;
      pendingReject = reject;
    });
  };

  signal?.addEventListener('abort', onAbort, { once: true });
  socket.on('data', onData);
  socket.once('error', onError);
  socket.once('close', onClose);

  try {
    const hasAuth = Boolean(proxyUrl.username || proxyUrl.password);
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));

    const greetingReply = await readExact(2);
    if (greetingReply[0] !== 0x05 || greetingReply[1] === 0xff) {
      throw new ProxyTunnelError(
        hasAuth
          ? `SOCKS5 proxy ${proxyUrl.host} rejected offered authentication methods`
          : `SOCKS5 proxy ${proxyUrl.host} requires authentication (HTTP 407)`,
        { beforeOriginRequest: true }
      );
    }

    if (greetingReply[1] === 0x02) {
      if (!hasAuth) {
        throw new ProxyTunnelError(`SOCKS5 proxy ${proxyUrl.host} requires authentication (HTTP 407)`, {
          beforeOriginRequest: true,
        });
      }
      const userBuf = Buffer.from(decodeURIComponent(proxyUrl.username || ''), 'utf8');
      const passBuf = Buffer.from(decodeURIComponent(proxyUrl.password || ''), 'utf8');
      if (userBuf.byteLength > 255 || passBuf.byteLength > 255) {
        throw new ProxyTunnelError('SOCKS5 username or password exceeds 255 bytes', {
          beforeOriginRequest: true,
        });
      }
      const authReq = Buffer.concat([
        Buffer.from([0x01, userBuf.byteLength]),
        userBuf,
        Buffer.from([passBuf.byteLength]),
        passBuf,
      ]);
      socket.write(authReq);

      const authReply = await readExact(2);
      if (authReply[1] !== 0x00) {
        throw new ProxyTunnelError(
          `SOCKS5 proxy ${proxyUrl.host} authentication failed (Proxy Authentication Required 407)`,
          { beforeOriginRequest: true }
        );
      }
    } else if (greetingReply[1] !== 0x00) {
      throw new ProxyTunnelError(
        `SOCKS5 proxy ${proxyUrl.host} selected unsupported auth method 0x${greetingReply[1].toString(16)}`,
        { beforeOriginRequest: true }
      );
    }

    const ipVer = net.isIP(rawHost);
    let addrPart: Buffer;
    if (ipVer === 4) {
      const octets = rawHost.split('.').map((part) => Number(part));
      addrPart = Buffer.from([0x01, octets[0], octets[1], octets[2], octets[3]]);
    } else if (ipVer === 6) {
      const v6Bytes = ipv6ToBytes(rawHost);
      if (!v6Bytes) {
        throw new ProxyTunnelError(`Invalid IPv6 target for SOCKS5: ${rawHost}`, {
          beforeOriginRequest: true,
        });
      }
      addrPart = Buffer.concat([Buffer.from([0x04]), v6Bytes]);
    } else {
      const domainBytes = Buffer.from(rawHost, 'utf8');
      if (domainBytes.byteLength === 0 || domainBytes.byteLength > 255) {
        throw new ProxyTunnelError(`Invalid domain length for SOCKS5: ${rawHost}`, {
          beforeOriginRequest: true,
        });
      }
      addrPart = Buffer.concat([Buffer.from([0x03, domainBytes.byteLength]), domainBytes]);
    }

    const portBytes = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBytes]));

    const connectHead = await readExact(4);
    if (connectHead[0] !== 0x05 || connectHead[1] !== 0x00) {
      throw new ProxyTunnelError(
        `SOCKS5 proxy ${proxyUrl.host} rejected CONNECT to ${rawHost}:${targetPort} (code=0x${connectHead[1].toString(16)})`,
        { beforeOriginRequest: true }
      );
    }

    const atyp = connectHead[3];
    if (atyp === 0x01) {
      await readExact(6);
    } else if (atyp === 0x04) {
      await readExact(18);
    } else if (atyp === 0x03) {
      const lenBuf = await readExact(1);
      await readExact(lenBuf[0] + 2);
    } else {
      throw new ProxyTunnelError(`SOCKS5 proxy returned unknown ATYP 0x${atyp.toString(16)}`, {
        beforeOriginRequest: true,
      });
    }

    cleanup();
    if (buf.byteLength > 0) {
      socket.unshift(buf);
      buf = Buffer.alloc(0);
    }
    return socket;
  } catch (err) {
    cleanup();
    socket.destroy();
    throw err;
  }
}

function isZlibWrappedDeflate(firstBytes: Buffer): boolean {
  if (firstBytes.byteLength < 2) return false;
  const cmf = firstBytes[0];
  const flg = firstBytes[1];
  return (cmf & 0x0f) === 0x08 && (cmf >>> 4) <= 7 && ((cmf << 8) + flg) % 31 === 0;
}

function createStreamingDecompressor(
  res: http.IncomingMessage,
  encoding: 'gzip' | 'deflate' | 'br'
): Readable {
  let inner: Transform | null = null;
  let pendingDeflateFirstByte: Buffer | null = null;

  const ensureInner = (sample: Buffer): Transform => {
    if (inner) return inner;
    if (encoding === 'gzip') {
      inner = zlib.createGunzip({
        flush: zlib.constants.Z_SYNC_FLUSH,
        finishFlush: zlib.constants.Z_SYNC_FLUSH,
      });
    } else if (encoding === 'br') {
      inner = zlib.createBrotliDecompress({
        flush: zlib.constants.BROTLI_OPERATION_FLUSH,
        finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
      });
    } else {
      const opts: zlib.ZlibOptions = {
        flush: zlib.constants.Z_SYNC_FLUSH,
        finishFlush: zlib.constants.Z_SYNC_FLUSH,
      };
      inner = isZlibWrappedDeflate(sample)
        ? zlib.createInflate(opts)
        : zlib.createInflateRaw(opts);
    }
    inner.on('data', (chunk: Buffer) => {
      wrapper.push(chunk);
    });
    return inner;
  };

  const wrapper = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (!chunk || chunk.byteLength === 0) {
        cb();
        return;
      }

      let toWrite = chunk;
      if (!inner && encoding === 'deflate') {
        if (pendingDeflateFirstByte) {
          toWrite = Buffer.concat([pendingDeflateFirstByte, chunk]);
          pendingDeflateFirstByte = null;
        } else if (chunk.byteLength === 1) {
          pendingDeflateFirstByte = chunk;
          cb();
          return;
        }
      }

      const decoder = ensureInner(toWrite);
      const onErr = (err: Error) => {
        cb(err);
      };
      decoder.once('error', onErr);
      decoder.write(toWrite, (writeErr) => {
        decoder.removeListener('error', onErr);
        cb(writeErr || null);
      });
    },
    flush(cb) {
      if (pendingDeflateFirstByte) {
        const single = pendingDeflateFirstByte;
        pendingDeflateFirstByte = null;
        const decoder = ensureInner(single);
        decoder.once('error', (err) => cb(err));
        decoder.once('end', () => cb());
        decoder.end(single);
        return;
      }
      if (!inner) {
        // 0-byte body with Content-Encoding header: yield clean empty stream without Z_BUF_ERROR
        cb();
        return;
      }
      const decoder = inner;
      decoder.once('error', (err) => cb(err));
      decoder.once('end', () => cb());
      decoder.end();
    },
    destroy(err, cb) {
      if (inner && !inner.destroyed) {
        inner.destroy();
      }
      if (!res.destroyed) {
        res.destroy(err || undefined);
      }
      cb(err);
    },
  });

  res.on('error', (err) => {
    wrapper.destroy(err);
  });
  wrapper.once('close', () => {
    if (!res.destroyed && !res.complete) {
      res.destroy();
    }
  });

  res.pipe(wrapper);
  return wrapper;
}

function buildFetchHeadersFromIncoming(res: http.IncomingMessage): Headers {
  const responseHeaders = new Headers();
  const setCookieList =
    typeof (res.headers as http.IncomingHttpHeaders & { 'set-cookie'?: string[] })['set-cookie'] !==
    'undefined'
      ? res.headers['set-cookie']
      : undefined;

  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    if (key.toLowerCase() === 'set-cookie') continue;
    if (Array.isArray(value)) {
      responseHeaders.set(key, value.join(', '));
    } else {
      responseHeaders.set(key, value);
    }
  }
  if (Array.isArray(setCookieList)) {
    for (const cookie of setCookieList) {
      responseHeaders.append('set-cookie', cookie);
    }
  }
  return responseHeaders;
}

function wrapIncomingStreamWithDecompression(
  res: http.IncomingMessage,
  signal?: AbortSignal | null,
  isHead = false
): { bodyStream: ReadableStream<Uint8Array> | null; headers: Headers } {
  const responseHeaders = buildFetchHeadersFromIncoming(res);
  const statusCode = res.statusCode || 200;

  if (isHead || NULL_BODY_STATUS_CODES.has(statusCode)) {
    res.resume();
    return { bodyStream: null, headers: responseHeaders };
  }

  const encoding = (res.headers['content-encoding'] || '').trim().toLowerCase();
  let outputNodeStream: Readable = res;

  if (encoding === 'gzip' || encoding === 'x-gzip') {
    outputNodeStream = createStreamingDecompressor(res, 'gzip');
    responseHeaders.delete('content-encoding');
    responseHeaders.delete('content-length');
  } else if (encoding === 'deflate') {
    outputNodeStream = createStreamingDecompressor(res, 'deflate');
    responseHeaders.delete('content-encoding');
    responseHeaders.delete('content-length');
  } else if (encoding === 'br') {
    outputNodeStream = createStreamingDecompressor(res, 'br');
    responseHeaders.delete('content-encoding');
    responseHeaders.delete('content-length');
  }

  if (signal) {
    const onAbort = () => {
      const abortErr = createAbortError(signal.reason);
      res.destroy(abortErr);
      if (outputNodeStream !== res && !outputNodeStream.destroyed) {
        outputNodeStream.destroy(abortErr);
      }
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
      outputNodeStream.once('close', () => signal.removeEventListener('abort', onAbort));
    }
  }

  return {
    bodyStream: Readable.toWeb(outputNodeStream) as unknown as ReadableStream<Uint8Array>,
    headers: responseHeaders,
  };
}

function sendHttpOverEstablishedSocket(opts: {
  isTlsOrigin: boolean;
  socket: net.Socket | tls.TLSSocket;
  requestHost: string;
  requestPort: number | string;
  requestPath: string;
  method: string;
  headers: Record<string, string>;
  bodyBuffer?: Buffer;
  signal?: AbortSignal | null;
}): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const reqModule = opts.isTlsOrigin ? https : http;
    const oneShotAgent = opts.isTlsOrigin
      ? new https.Agent({ keepAlive: false })
      : new http.Agent({ keepAlive: false });
    oneShotAgent.createConnection = () => opts.socket as net.Socket & tls.TLSSocket;

    const req = reqModule.request(
      {
        hostname: opts.requestHost,
        port: opts.requestPort,
        path: opts.requestPath,
        method: opts.method,
        headers: opts.headers,
        agent: oneShotAgent,
      },
      (res) => {
        if (settled) return;
        settled = true;
        opts.signal?.removeEventListener('abort', onAbort);
        const closeOneShotSocket = () => {
          if (!opts.socket.destroyed) {
            opts.socket.destroy();
          }
        };
        res.once('end', closeOneShotSocket);
        res.once('close', closeOneShotSocket);
        const isHead = opts.method === 'HEAD';
        const { bodyStream, headers } = wrapIncomingStreamWithDecompression(
          res,
          opts.signal,
          isHead
        );
        if (isHead || bodyStream === null) {
          closeOneShotSocket();
        }
        resolve(
          new Response(isHead ? null : bodyStream, {
            status: res.statusCode || 200,
            statusText: res.statusMessage || '',
            headers,
          })
        );
      }
    );

    const idleTimer = req.setTimeout(UPSTREAM_SOCKET_IDLE_TIMEOUT_MS, () => {
      req.destroy(
        Object.assign(new Error(`Upstream connection to ${opts.requestHost} timed out`), {
          code: 'ETIMEDOUT',
        })
      );
    });
    void idleTimer;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      req.destroy(createAbortError(opts.signal?.reason));
      reject(createAbortError(opts.signal?.reason));
    };

    opts.signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      if (err.name === 'AbortError' || opts.signal?.aborted) {
        reject(createAbortError(opts.signal?.reason ?? err));
        return;
      }
      reject(new TypeError('fetch failed', { cause: err }));
    });

    if (opts.bodyBuffer && opts.bodyBuffer.byteLength > 0) {
      req.end(opts.bodyBuffer);
    } else {
      req.end();
    }
  });
}

export async function fetchViaHttpProxy(
  targetUrl: URL,
  init: {
    method: string;
    headers: Headers;
    bodyBuffer?: Buffer;
    signal?: AbortSignal | null;
  },
  rawProxyUrl: string,
  env?: Record<string, string | undefined>
): Promise<Response> {
  if (init.signal?.aborted) {
    throw createAbortError(init.signal.reason);
  }

  const proxyUrl = new URL(rawProxyUrl);
  const caCerts = resolveEffectiveCaCerts(env);
  const outgoingHeaders: Record<string, string> = {};
  init.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'content-length' ||
      lower === 'transfer-encoding' ||
      lower === 'proxy-authorization' ||
      lower === 'connection' ||
      lower === 'proxy-connection'
    ) {
      return;
    }
    outgoingHeaders[key] = value;
  });
  outgoingHeaders.connection = 'close';
  if (!init.headers.has('accept-encoding')) {
    outgoingHeaders['accept-encoding'] = 'gzip, deflate, br';
  }
  if (init.bodyBuffer !== undefined) {
    outgoingHeaders['content-length'] = String(init.bodyBuffer.byteLength);
  } else if (init.method === 'POST' || init.method === 'PUT' || init.method === 'PATCH') {
    outgoingHeaders['content-length'] = '0';
  }

  // SOCKS5 / SOCKS5h tunnel (`socks5://`, `socks5h://`, `socks://`)
  if (isSocksProtocol(proxyUrl.protocol)) {
    if (targetUrl.protocol === 'https:') {
      const establishSocksTls = async (certs: string[]) => {
        const socksSocket = await openSocks5TunnelSocket(proxyUrl, targetUrl, init.signal);
        try {
          return await upgradeTunnelSocketToTls(socksSocket, targetUrl, certs, init.signal);
        } catch (tlsErr) {
          socksSocket.destroy();
          throw tlsErr;
        }
      };

      const hadSystemCas = tlsState.systemCasAdded;
      let tlsSocket: tls.TLSSocket;
      try {
        tlsSocket = await establishSocksTls(caCerts);
      } catch (err) {
        if (!init.signal?.aborted && shouldRetryWithSystemKeychainCas(err, hadSystemCas)) {
          tlsSocket = await establishSocksTls(resolveEffectiveCaCerts(env));
        } else {
          throw err;
        }
      }

      return sendHttpOverEstablishedSocket({
        isTlsOrigin: true,
        socket: tlsSocket,
        requestHost: stripBrackets(targetUrl.hostname),
        requestPort: targetUrl.port || 443,
        requestPath: `${targetUrl.pathname}${targetUrl.search}`,
        method: init.method,
        headers: outgoingHeaders,
        bodyBuffer: init.bodyBuffer,
        signal: init.signal,
      });
    }

    const socksSocket = await openSocks5TunnelSocket(proxyUrl, targetUrl, init.signal);
    return sendHttpOverEstablishedSocket({
      isTlsOrigin: false,
      socket: socksSocket,
      requestHost: stripBrackets(targetUrl.hostname),
      requestPort: targetUrl.port || 80,
      requestPath: `${targetUrl.pathname}${targetUrl.search}`,
      method: init.method,
      headers: outgoingHeaders,
      bodyBuffer: init.bodyBuffer,
      signal: init.signal,
    });
  }

  // HTTPS target over HTTP(S) `CONNECT` proxy
  if (targetUrl.protocol === 'https:') {
    const hadSystemCas = tlsState.systemCasAdded;
    let tlsSocket: tls.TLSSocket;
    try {
      tlsSocket = await establishHttpsConnectTunnel(proxyUrl, targetUrl, caCerts, init.signal);
    } catch (err) {
      if (!init.signal?.aborted && shouldRetryWithSystemKeychainCas(err, hadSystemCas)) {
        tlsSocket = await establishHttpsConnectTunnel(
          proxyUrl,
          targetUrl,
          resolveEffectiveCaCerts(env),
          init.signal
        );
      } else {
        throw err;
      }
    }

    return sendHttpOverEstablishedSocket({
      isTlsOrigin: true,
      socket: tlsSocket,
      requestHost: stripBrackets(targetUrl.hostname),
      requestPort: targetUrl.port || 443,
      requestPath: `${targetUrl.pathname}${targetUrl.search}`,
      method: init.method,
      headers: outgoingHeaders,
      bodyBuffer: init.bodyBuffer,
      signal: init.signal,
    });
  }

  // Plain HTTP request forwarded through HTTP(S) proxy (absolute-form without #fragment per RFC 9112 §3.2.2)
  const hadSystemCas = tlsState.systemCasAdded;
  let proxySocket: net.Socket | tls.TLSSocket;
  try {
    proxySocket = await openProxySocket(proxyUrl, caCerts, init.signal);
  } catch (err) {
    if (
      proxyUrl.protocol === 'https:' &&
      !init.signal?.aborted &&
      shouldRetryWithSystemKeychainCas(err, hadSystemCas)
    ) {
      proxySocket = await openProxySocket(proxyUrl, resolveEffectiveCaCerts(env), init.signal);
    } else {
      throw err;
    }
  }

  const proxyAuth = buildProxyAuthHeader(proxyUrl);
  if (proxyAuth) {
    outgoingHeaders['Proxy-Authorization'] = proxyAuth;
  }
  outgoingHeaders['Proxy-Connection'] = 'close';
  outgoingHeaders.Host = targetUrl.host;
  const isHttpsProxy = proxyUrl.protocol === 'https:';
  const absoluteRequestTarget = `${targetUrl.origin}${targetUrl.pathname}${targetUrl.search}`;

  return sendHttpOverEstablishedSocket({
    isTlsOrigin: isHttpsProxy,
    socket: proxySocket,
    requestHost: stripBrackets(proxyUrl.hostname),
    requestPort: proxyUrl.port || (isHttpsProxy ? 443 : 80),
    requestPath: absoluteRequestTarget,
    method: init.method,
    headers: outgoingHeaders,
    bodyBuffer: init.bodyBuffer,
    signal: init.signal,
  });
}

function combineProxyAndDirectFailure(proxyErr: ProxyTunnelError, directErr: unknown): Error {
  // If the proxy explicitly rejected with HTTP 407 / authentication failure, surface the proxy error
  // primary so the user knows proxy credentials failed while direct access is also unreachable.
  if (/407|authentication/i.test(proxyErr.message)) {
    return new TypeError('fetch failed', { cause: proxyErr });
  }
  if (directErr instanceof Error) {
    // Preserve directErr while appending proxy failure context if not already present
    const code =
      typeof (proxyErr.cause as { code?: unknown } | undefined)?.code === 'string'
        ? String((proxyErr.cause as { code: string }).code)
        : '';
    if (code !== 'ECONNREFUSED' && code !== 'EADDRNOTAVAIL') {
      return new TypeError(`fetch failed (${proxyErr.message})`, {
        cause: directErr.cause ?? directErr,
      });
    }
    return directErr;
  }
  return proxyErr;
}

export interface ResilientFetchOptions {
  env?: Record<string, string | undefined>;
  macSystemProxyLookup?: (targetUrl: URL) => Promise<string | null>;
  directFetch?: typeof globalThis.fetch;
  /**
   * Controls whether an active macOS `scutil --proxy` is tried BEFORE direct `fetch` when no
   * explicit env proxy is set and no local TUN Fake-IP interface is active. Defaults to `true`
   * in production when neither `directFetch` nor custom `env` override is injected.
   */
  preferMacSystemProxyWhenNoTun?: boolean;
}

/**
 * Creates a resilient outbound `fetch` implementation for LLM providers and external URL fetches:
 * 1. Guarantees Node's TLS root CA store preserves all bundled public Root CAs alongside any valid
 *    custom CA certificates (`SSL_CERT_FILE` / `NODE_EXTRA_CA_CERTS`), preventing shared-OpenSSL
 *    `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` failures.
 * 2. Honors explicit `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` (`http://`, `https://`, `socks5://`,
 *    `socks5h://`, `socks://`) & `NO_PROXY` environment variables per redirect hop, and if a proxy
 *    tunnel fails before any origin request bytes are sent, cleanly falls back to direct `fetch`.
 * 3. Lazily loads OS Keychain CAs (`tls.getCACertificates('system')`) once and retries (including
 *    concurrent in-flight requests) if a corporate or local MITM proxy presents a system-trusted CA.
 * 4. On macOS, honors `scutil --proxy` (`HTTP`, `HTTPS`, and `SOCKS`) cleanly: primary when System
 *    Proxy mode is enabled without TUN (avoiding 10-30s GFW blackhole stalls and DNS-poisoned TLS
 *    mismatches), and automatic post-error fallback when TUN is active.
 */
export function createResilientOutboundFetch(
  opts?: ResilientFetchOptions
): typeof globalThis.fetch {
  const macProxyResolver = opts?.macSystemProxyLookup ?? getMacOsSystemProxyForUrl;

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    ensureHealthyNodeTlsStore();

    const directFetchImpl = opts?.directFetch ?? globalThis.fetch;
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    let initialUrl: URL;
    try {
      initialUrl = new URL(rawUrl);
    } catch {
      return directFetchImpl(input, init);
    }

    if (initialUrl.protocol !== 'http:' && initialUrl.protocol !== 'https:') {
      return directFetchImpl(input, init);
    }

    const initialMethod = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const initialHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const rawBody =
      init?.body !== undefined ? init.body : input instanceof Request ? input.body : undefined;
    const initialBodyBuffer = await normalizeBodyToBuffer(rawBody);
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
    const envSource = opts?.env ?? process.env;

    const executeSingleHop = async (
      hopUrl: URL,
      hopInit: {
        method: string;
        headers: Headers;
        bodyBuffer?: Buffer;
        signal?: AbortSignal | null;
      }
    ): Promise<Response> => {
      const buildDirectInit = (): RequestInit => ({
        ...(init || {}),
        method: hopInit.method,
        headers: new Headers(hopInit.headers),
        body: hopInit.bodyBuffer ? new Uint8Array(hopInit.bodyBuffer) : undefined,
        redirect: 'manual',
        ...(hopInit.signal ? { signal: hopInit.signal } : {}),
      });

      const runDirectFetchWithSystemCaFallback = async (): Promise<Response> => {
        const hadSystemCas = tlsState.systemCasAdded;
        try {
          return await directFetchImpl(hopUrl.toString(), buildDirectInit());
        } catch (directErr) {
          if (
            !hopInit.signal?.aborted &&
            shouldRetryWithSystemKeychainCas(directErr, hadSystemCas)
          ) {
            return await directFetchImpl(hopUrl.toString(), buildDirectInit());
          }
          throw directErr;
        }
      };

      const shouldTryMacProxyFirst =
        opts?.preferMacSystemProxyWhenNoTun ??
        (!opts?.directFetch &&
          !opts?.env &&
          globalThis.fetch === INITIAL_GLOBAL_FETCH &&
          process.platform === 'darwin' &&
          !hasActiveLocalTunProxy());

      const runDirectAndMacProxy = async (skipProxyUrl?: string): Promise<Response> => {
        if (shouldTryMacProxyFirst) {
          const macProxy = await macProxyResolver(hopUrl);
          if (macProxy && macProxy !== skipProxyUrl) {
            try {
              return await fetchViaHttpProxy(hopUrl, hopInit, macProxy, envSource);
            } catch (macProxyErr) {
              if (hopInit.signal?.aborted) throw macProxyErr;
              if (macProxyErr instanceof ProxyTunnelError && macProxyErr.beforeOriginRequest) {
                try {
                  return await runDirectFetchWithSystemCaFallback();
                } catch (directErr) {
                  throw combineProxyAndDirectFailure(macProxyErr, directErr);
                }
              }
              throw macProxyErr;
            }
          }
        }

        try {
          return await runDirectFetchWithSystemCaFallback();
        } catch (directErr) {
          if (hopInit.signal?.aborted || !isPreResponseNetworkError(directErr)) {
            throw directErr;
          }

          const macSystemProxy = await macProxyResolver(hopUrl);
          if (!macSystemProxy || macSystemProxy === skipProxyUrl) {
            throw directErr;
          }

          return await fetchViaHttpProxy(hopUrl, hopInit, macSystemProxy, envSource);
        }
      };

      const explicitProxy = resolveExplicitHttpProxyFromEnv(hopUrl, envSource);
      if (explicitProxy) {
        try {
          return await fetchViaHttpProxy(hopUrl, hopInit, explicitProxy, envSource);
        } catch (proxyErr) {
          if (hopInit.signal?.aborted) throw proxyErr;
          // Safe to fall back ONLY when the proxy failed strictly before sending any origin bytes
          if (proxyErr instanceof ProxyTunnelError && proxyErr.beforeOriginRequest) {
            try {
              return await runDirectAndMacProxy(explicitProxy);
            } catch (fallbackErr) {
              if (hopInit.signal?.aborted) throw fallbackErr;
              throw combineProxyAndDirectFailure(proxyErr, fallbackErr);
            }
          }
          throw proxyErr;
        }
      }

      return await runDirectAndMacProxy();
    };

    let currentUrl = initialUrl;
    let currentMethod = initialMethod;
    const currentHeaders = new Headers(initialHeaders);
    let currentBody = initialBodyBuffer;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const res = await executeSingleHop(currentUrl, {
        method: currentMethod,
        headers: currentHeaders,
        bodyBuffer: currentBody,
        signal,
      });

      if (redirectMode === 'manual') {
        return res;
      }

      if (!FOLLOWABLE_REDIRECT_CODES.has(res.status)) {
        return res;
      }

      if (redirectMode === 'error') {
        await res.body?.cancel().catch(() => undefined);
        throw new TypeError('fetch failed: redirect mode is set to error');
      }

      const location = res.headers.get('location');
      if (!location) {
        return res;
      }

      await res.body?.cancel().catch(() => undefined);

      if (hop === MAX_REDIRECT_HOPS) {
        throw new TypeError('fetch failed: maximum redirect count exceeded');
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new TypeError('fetch failed: invalid redirect Location header');
      }

      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new TypeError('fetch failed: unsupported redirect protocol');
      }

      if (nextUrl.origin !== currentUrl.origin) {
        for (const h of CROSS_ORIGIN_AUTH_HEADERS) {
          currentHeaders.delete(h);
        }
      }

      if (
        res.status === 303 ||
        ((res.status === 301 || res.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        currentBody = undefined;
        currentHeaders.delete('content-type');
        currentHeaders.delete('content-length');
      }

      currentUrl = nextUrl;
    }

    throw new TypeError('fetch failed: maximum redirect count exceeded');
  }) as typeof globalThis.fetch;
}

// Heal Node's TLS root CA store immediately on module load (even under `next dev` / `next start`)
ensureHealthyNodeTlsStore();

export const defaultResilientOutboundFetch: typeof globalThis.fetch =
  createResilientOutboundFetch();

/** Test helper to clear cached proxy state between unit tests */
export function resetNetworkTransportCachesForTests(): void {
  deadLoopbackProxyUntil.clear();
  cachedMacProxy = null;
  tlsState.lastEnvSignature = '';
}
