import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import { parseEnvBooleanFlag, resolveAuthMode } from '@hidesign/shared';
import {
  createResilientOutboundFetch,
  defaultResilientOutboundFetch,
} from './networkTransport';

export interface BaseUrlValidationResult {
  ok: boolean;
  normalizedUrl?: string;
  error?: string;
}

export interface IpAddressClassification {
  blocked: boolean;
  isMetadata: boolean;
  isFakeIp?: boolean;
  fakeIpFamily?: 'ipv4' | 'ipv6';
  reason?: string;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

export interface FakeIpDetectionContext {
  networkInterfaces?: () => ReturnType<typeof os.networkInterfaces>;
  dnsServers?: () => string[];
}

export interface LocalFakeIpRuntimeStatus {
  active: boolean;
  localAddresses: Set<string>;
}

const CLOUD_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
  'metadata.azure.internal',
  'metadata.tencentyun.com',
]);

const CLOUD_METADATA_DOMAIN_SUFFIXES = Array.from(CLOUD_METADATA_HOSTS)
  .filter((h) => h.includes('.'))
  .map((h) => `.${h}`);

const PRIVATE_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
];

const LOOPBACK_ALIAS_DOMAINS = ['localtest.me', 'lvh.me', 'vcap.me', 'localho.st'];

const IP_REFLECTION_DOMAINS = ['nip.io', 'sslip.io', 'xip.io', 'xip.name', 'traefik.me', 'nip.sh'];

const TUN_INTERFACE_NAME_RE =
  /^(utun|tun|tap|wintun|clash|mihomo|meta|sing|surge|stash|hiddify|v2ray|nekoray|nekobox|flclash|shadowrocket|sparkle|loon|quantumult)/i;

const RESERVED_FAKE_IP_ANCHORS = new Set([
  '198.18.0.0',
  '198.18.0.1',
  '198.18.0.2',
  // Canonical 8-group IPv6 forms for fc00::, fc00::1, fc00::2, fdfe:dcba:9876::{0,1,2}
  'fc00:0000:0000:0000:0000:0000:0000:0000',
  'fc00:0000:0000:0000:0000:0000:0000:0001',
  'fc00:0000:0000:0000:0000:0000:0000:0002',
  'fdfe:dcba:9876:0000:0000:0000:0000:0000',
  'fdfe:dcba:9876:0000:0000:0000:0000:0001',
  'fdfe:dcba:9876:0000:0000:0000:0000:0002',
]);

/**
 * Controls whether custom `byok.baseUrl` may target loopback/private LAN gateways (e.g. Ollama).
 * - Explicit `HIDESIGN_ALLOW_PRIVATE_BASE_URL=true|false` always wins.
 * - Defaults to `true` in local single-user `none` mode, and `false` in protected `password`/`accounts` modes.
 */
export function isPrivateBaseUrlAllowed(
  env: Record<string, string | undefined> = process.env
): boolean {
  const explicit = parseEnvBooleanFlag(env.HIDESIGN_ALLOW_PRIVATE_BASE_URL);
  if (explicit !== undefined) return explicit;
  return resolveAuthMode(env) === 'none';
}

function isCloudMetadataIpv4(a: number, b: number, c: number, d: number): boolean {
  return (
    (a === 169 && b === 254 && c === 169 && d === 254) || // AWS / GCP / Azure IMDS
    (a === 169 && b === 254 && c === 170 && d === 2) || // AWS ECS task metadata
    (a === 100 && b === 100 && c === 100 && d === 200) // Alibaba Cloud metadata
  );
}

function classifyIpv4(ip: string): IpAddressClassification | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  const [a, b, c, d] = nums;
  if (isCloudMetadataIpv4(a, b, c, d)) {
    return { blocked: true, isMetadata: true, reason: '云元数据服务地址' };
  }
  if (a === 0) return { blocked: true, isMetadata: false, reason: '未指定网络地址 (0.0.0.0/8)' };
  if (a === 10) return { blocked: true, isMetadata: false, reason: '内网地址 (10.0.0.0/8)' };
  if (a === 100 && b >= 64 && b <= 127) {
    return { blocked: true, isMetadata: false, reason: '共享/内网地址段 (100.64.0.0/10)' };
  }
  if (a === 127) return { blocked: true, isMetadata: false, reason: '本机回环地址 (127.0.0.0/8)' };
  if (a === 169 && b === 254) {
    return { blocked: true, isMetadata: true, reason: '链路本地 / 元数据地址段 (169.254.0.0/16)' };
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return { blocked: true, isMetadata: false, reason: '内网地址 (172.16.0.0/12)' };
  }
  if (a === 192 && b === 0 && (c === 0 || c === 2)) {
    return { blocked: true, isMetadata: false, reason: '保留网络地址' };
  }
  if (a === 192 && b === 88 && c === 99) {
    return { blocked: true, isMetadata: false, reason: '6to4 中继保留地址段 (192.88.99.0/24)' };
  }
  if (a === 192 && b === 168) {
    return { blocked: true, isMetadata: false, reason: '内网地址 (192.168.0.0/16)' };
  }
  if (a === 198 && (b === 18 || b === 19)) {
    return {
      blocked: true,
      isMetadata: false,
      isFakeIp: true,
      fakeIpFamily: 'ipv4',
      reason: '保留/透明代理 Fake-IP 地址段 (198.18.0.0/15)',
    };
  }
  if (a >= 224) {
    return { blocked: true, isMetadata: false, reason: '组播或保留地址段' };
  }
  return { blocked: false, isMetadata: false };
}

function parseIpv6Groups(rawInput: string): number[] | null {
  const withoutZone = rawInput.split('%')[0].toLowerCase();
  if (!withoutZone.includes(':')) return null;

  let working = withoutZone;
  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups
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

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSegment(doubleColonParts[0]);
  const right = parseSegment(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function canonicalizeIpForCompare(ip: string): string | null {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!cleaned) return null;
  const v4Parts = cleaned.split('.');
  if (v4Parts.length === 4 && v4Parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) {
    return v4Parts.map((p) => String(Number(p))).join('.');
  }
  const g = parseIpv6Groups(cleaned);
  if (!g) return null;
  // Unwrap IPv4-mapped (::ffff:0:0/96) and IPv4-translated (::ffff:0:0:0/96) IPv6 to canonical IPv4
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    ((g[4] === 0 && g[5] === 0xffff) || (g[4] === 0xffff && g[5] === 0))
  ) {
    return `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
  }
  return g.map((v) => v.toString(16).padStart(4, '0')).join(':');
}

function extractIpFromDnsServerEntry(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end > 1 ? trimmed.slice(1, end) : trimmed;
  }
  // IPv4:port has a single colon; raw IPv6 has >= 2 colons
  const firstColon = trimmed.indexOf(':');
  if (firstColon !== -1 && trimmed.indexOf(':', firstColon + 1) === -1) {
    return trimmed.slice(0, firstColon);
  }
  return trimmed;
}

function classifyIpv6(ip: string): IpAddressClassification | null {
  const g = parseIpv6Groups(ip);
  if (!g) return null;

  const isAllZero = g.every((v) => v === 0);
  if (isAllZero) return { blocked: true, isMetadata: false, reason: 'IPv6 未指定地址 (::)' };

  const isLoopback = g.slice(0, 7).every((v) => v === 0) && g[7] === 1;
  if (isLoopback) return { blocked: true, isMetadata: false, reason: 'IPv6 回环地址 (::1)' };

  // AWS EC2 IPv6 IMDS: fd00:ec2::254
  if (
    g[0] === 0xfd00 &&
    g[1] === 0x0ec2 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 0x0254
  ) {
    return { blocked: true, isMetadata: true, reason: 'IPv6 云元数据服务地址 (fd00:ec2::254)' };
  }

  // IPv4-mapped IPv6 (::ffff:0:0/96)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const v4 = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
    return classifyIpv4(v4) || { blocked: true, isMetadata: false, reason: 'IPv4 映射受限地址' };
  }

  // IPv4-translated IPv6 (::ffff:0:0:0/96, RFC 2765) — also used by macOS Clash/Surge TUN AAAA Fake-IP synthesis (e.g. ::ffff:0:c612:21)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    const v4 = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
    return classifyIpv4(v4) || { blocked: true, isMetadata: false, reason: 'IPv4 转换受限地址' };
  }

  // IPv4-compatible IPv6 (::/96)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const v4 = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
    const v4Check = classifyIpv4(v4);
    if (v4Check) {
      return { blocked: v4Check.blocked, isMetadata: v4Check.isMetadata, reason: v4Check.reason };
    }
    return { blocked: true, isMetadata: false, reason: 'IPv4 兼容受限地址' };
  }

  // NAT64 well-known prefix (64:ff9b::/96) & local-use prefix (64:ff9b:1::/48, RFC 8215)
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const v4 = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
      const v4Check = classifyIpv4(v4);
      if (v4Check) {
        return { blocked: v4Check.blocked, isMetadata: v4Check.isMetadata, reason: v4Check.reason };
      }
      return { blocked: true, isMetadata: false, reason: 'NAT64 受限内网地址' };
    }
    if (g[2] === 0x0001) {
      return { blocked: true, isMetadata: false, reason: 'NAT64 本地专用地址段 (64:ff9b:1::/48)' };
    }
  }

  // Teredo tunneling (2001:0000::/32) embeds arbitrary IPv4 endpoints
  if (g[0] === 0x2001 && g[1] === 0x0000) {
    return { blocked: true, isMetadata: false, reason: 'Teredo 隧道保留地址段 (2001::/32)' };
  }

  // Discard-only prefix (100::/64)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return { blocked: true, isMetadata: false, reason: 'IPv6 保留丢弃地址段 (100::/64)' };
  }

  // 6to4 (2002::/16) embeds IPv4 in groups 1 & 2
  if (g[0] === 0x2002) {
    const v4 = `${(g[1] >> 8) & 0xff}.${g[1] & 0xff}.${(g[2] >> 8) & 0xff}.${g[2] & 0xff}`;
    const v4Check = classifyIpv4(v4);
    if (v4Check?.blocked) {
      return { blocked: true, isMetadata: v4Check.isMetadata, reason: v4Check.reason };
    }
  }

  // Mihomo / Sing-box / Hiddify IPv6 Fake-IP range (fc00::/18; L=0 unassigned by RFC 4193 §3.1)
  if (g[0] === 0xfc00 && (g[1] & 0xc000) === 0) {
    return {
      blocked: true,
      isMetadata: false,
      isFakeIp: true,
      fakeIpFamily: 'ipv6',
      reason: 'IPv6 透明代理 Fake-IP / 保留地址段 (fc00::/18)',
    };
  }

  // Surge IPv6 Fake-IP range (fdfe:dcba:9876::/48)
  if (g[0] === 0xfdfe && g[1] === 0xdcba && g[2] === 0x9876) {
    return {
      blocked: true,
      isMetadata: false,
      isFakeIp: true,
      fakeIpFamily: 'ipv6',
      reason: 'IPv6 透明代理 Fake-IP 地址段 (fdfe:dcba:9876::/48)',
    };
  }

  // Unique Local Addresses (fc00::/7 — real private networks use fd00::/8)
  if ((g[0] & 0xfe00) === 0xfc00) {
    return { blocked: true, isMetadata: false, reason: 'IPv6 内网地址 (fc00::/7)' };
  }
  // Link-Local (fe80::/10)
  if ((g[0] & 0xffc0) === 0xfe80) {
    return { blocked: true, isMetadata: true, reason: 'IPv6 链路本地地址 (fe80::/10)' };
  }
  // Deprecated Site-Local (fec0::/10)
  if ((g[0] & 0xffc0) === 0xfec0) {
    return { blocked: true, isMetadata: false, reason: 'IPv6 站点本地地址 (fec0::/10)' };
  }
  // Multicast (ff00::/8)
  if ((g[0] & 0xff00) === 0xff00) {
    return { blocked: true, isMetadata: false, reason: 'IPv6 组播地址 (ff00::/8)' };
  }

  return { blocked: false, isMetadata: false };
}

export function isBlockedIpAddress(ip: string): IpAddressClassification {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '');
  const v4 = classifyIpv4(cleaned);
  if (v4) return v4;
  const v6 = classifyIpv6(cleaned);
  if (v6) return v6;
  return { blocked: false, isMetadata: false };
}

/**
 * Detects whether the current host is running a transparent TUN / Fake-IP proxy
 * (e.g. Clash, Mihomo, Surge, Sing-box, Stash, Hiddify, v2rayN) by inspecting local
 * DNS resolvers and network interfaces — strictly local, zero outbound network I/O.
 */
export function detectLocalFakeIpRuntime(
  ctx?: FakeIpDetectionContext
): LocalFakeIpRuntimeStatus {
  const localAddresses = new Set<string>();
  let active = false;

  try {
    const servers = ctx?.dnsServers ? ctx.dnsServers() : dns.getServers();
    for (const rawEntry of servers || []) {
      const ip = extractIpFromDnsServerEntry(rawEntry);
      if (!ip) continue;
      const canonical = canonicalizeIpForCompare(ip);
      if (canonical) localAddresses.add(canonical);
      const check = isBlockedIpAddress(ip);
      if (check.isFakeIp) {
        active = true;
      }
    }
  } catch {
    // ignore OS resolver query errors
  }

  try {
    const ifaces = ctx?.networkInterfaces ? ctx.networkInterfaces() : os.networkInterfaces();
    for (const [ifaceName, entries] of Object.entries(ifaces || {})) {
      if (!Array.isArray(entries)) continue;
      const isTunIface = TUN_INTERFACE_NAME_RE.test(ifaceName);
      for (const entry of entries) {
        if (!entry?.address) continue;
        const canonical = canonicalizeIpForCompare(entry.address);
        if (canonical) localAddresses.add(canonical);
        const check = isBlockedIpAddress(entry.address);
        if (check.isFakeIp && (check.fakeIpFamily === 'ipv4' || isTunIface)) {
          active = true;
        }
        // Sing-box / Hiddify / Mihomo TUN interfaces commonly bind 172.19.0.1 while issuing 198.18.0.0/15 Fake-IPs
        if (isTunIface && canonical && /^172\.19\.\d{1,3}\.\d{1,3}$/.test(canonical)) {
          active = true;
        }
      }
    }
  } catch {
    // ignore OS interface enumeration errors
  }

  return { active, localAddresses };
}

/**
 * Controls whether DNS-resolved Fake-IP proxy addresses (e.g. `198.18.0.0/15`, `fc00::/18`)
 * are permitted for valid public FQDNs in protected auth modes:
 * - Explicit `HIDESIGN_ALLOW_FAKE_IP_PROXY=true|false` always wins.
 * - Defaults to auto-detecting an active local TUN / Fake-IP proxy runtime.
 */
export function isFakeIpProxyAllowed(
  env: Record<string, string | undefined> = process.env,
  ctx?: FakeIpDetectionContext
): boolean {
  const explicit = parseEnvBooleanFlag(env.HIDESIGN_ALLOW_FAKE_IP_PROXY);
  if (explicit !== undefined) return explicit;
  return detectLocalFakeIpRuntime(ctx).active;
}

function isCloudMetadataHostname(host: string): boolean {
  return (
    CLOUD_METADATA_HOSTS.has(host) ||
    CLOUD_METADATA_DOMAIN_SUFFIXES.some((suffix) => host.endsWith(suffix))
  );
}

/**
 * Classifies a dashed IPv6 (or prefixed dashed IPv6 such as `my-fd00-ec2--254` or `app---1`
 * or `app--ffff-a9fe-a9fe`) label on wildcard IP-reflection domains (`sslip.io` / `nip.io`).
 * Uses the leftmost-longest valid IPv6 suffix so legitimate public IPv6 labels such as
 * `app-2606-4700-4700--1111.sslip.io` are never mis-sliced into trailing `::1111`.
 */
function classifyDashedIpv6Label(label: string): IpAddressClassification | null {
  if (!label.includes('--') && (label.match(/-/g) || []).length < 2) {
    return null;
  }

  const starts: number[] = [0];
  for (let i = 0; i < label.length; i += 1) {
    if (label[i] !== '-') continue;
    if (label[i + 1] === '-' && starts[starts.length - 1] !== i) {
      starts.push(i);
    }
    if (i + 1 < label.length && starts[starts.length - 1] !== i + 1) {
      starts.push(i + 1);
    }
  }

  for (const start of starts) {
    const sub = label.slice(start);
    if (!sub.includes('--') && (sub.match(/-/g) || []).length < 2) {
      continue;
    }

    const directCandidate = sub.replace(/-/g, ':');
    const directV6 = classifyIpv6(directCandidate);
    if (directV6) {
      return directV6;
    }

    // Dashed IPv4-mapped/translated IPv6 such as `--ffff-127-0-0-1` or `app--ffff-169-254-169-254`
    const embeddedV4Tail = sub.match(/^(.*)-(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})$/);
    if (embeddedV4Tail) {
      const candidateV6 = `${embeddedV4Tail[1].replace(/-/g, ':')}:${embeddedV4Tail[2]}.${embeddedV4Tail[3]}.${embeddedV4Tail[4]}.${embeddedV4Tail[5]}`;
      const mappedV6 = classifyIpv6(candidateV6);
      if (mappedV6) {
        return mappedV6;
      }
    }
  }

  return null;
}

/**
 * Inspects a hostname for embedded cloud metadata IPs, loopback-alias domains, or wildcard
 * IP-reflection domains (e.g. `127.0.0.1.nip.io`, `169-254-169-254.sslip.io`, `my-fd00-ec2--254.sslip.io`).
 * This runs synchronously before DNS lookup so wildcard SSRF tricks are still caught even when
 * a transparent Fake-IP proxy intercepts DNS resolution.
 */
function inspectSuspiciousReflectionHostname(host: string): IpAddressClassification | null {
  const labels = host.split('.').filter(Boolean);

  // Any hostname carrying a dotted cloud metadata IPv4 (e.g. `169.254.169.254.attacker.com`)
  for (let i = 0; i + 3 < labels.length; i += 1) {
    const candidate = `${labels[i]}.${labels[i + 1]}.${labels[i + 2]}.${labels[i + 3]}`;
    const v4 = classifyIpv4(candidate);
    if (v4?.isMetadata) {
      return v4;
    }
  }

  // Any hostname label carrying an exact dashed cloud metadata IPv4 (e.g. `169-254-169-254.attacker.com`)
  for (const label of labels) {
    const dashedMeta = label.match(/(?:^|-)(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})(?:$|-)/);
    if (dashedMeta) {
      const a = Number(dashedMeta[1]);
      const b = Number(dashedMeta[2]);
      const c = Number(dashedMeta[3]);
      const d = Number(dashedMeta[4]);
      if (isCloudMetadataIpv4(a, b, c, d)) {
        return { blocked: true, isMetadata: true, reason: '云元数据服务地址' };
      }
    }
  }

  for (const domain of LOOPBACK_ALIAS_DOMAINS) {
    if (host === domain || host.endsWith(`.${domain}`)) {
      return { blocked: true, isMetadata: false, reason: '本机回环别名域名' };
    }
  }

  const matchedReflection = IP_REFLECTION_DOMAINS.find((d) => host.endsWith(`.${d}`));
  if (!matchedReflection) {
    return null;
  }

  const prefix = host.slice(0, -(matchedReflection.length + 1));
  const prefixLabels = prefix.split('.').filter(Boolean);

  // 1. Dotted IPv4 inside reflection prefix (e.g. `127.0.0.1.nip.io`, `app.10.0.0.5.nip.io`)
  for (let i = 0; i + 3 < prefixLabels.length; i += 1) {
    const candidate = `${prefixLabels[i]}.${prefixLabels[i + 1]}.${prefixLabels[i + 2]}.${prefixLabels[i + 3]}`;
    const v4 = classifyIpv4(candidate);
    if (v4?.blocked) return v4;
  }

  // 2. Dashed IPv4, 8-char hex IPv4, or (possibly prefixed) dashed IPv6 inside any prefix label
  for (const label of prefixLabels) {
    const dashedV4 = label.match(/(?:^|-)(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})$/);
    if (dashedV4) {
      const v4 = classifyIpv4(`${dashedV4[1]}.${dashedV4[2]}.${dashedV4[3]}.${dashedV4[4]}`);
      if (v4?.blocked) return v4;
    }

    const hexV4 = label.match(/(?:^|-)([0-9a-f]{8})$/);
    if (hexV4) {
      const hex = hexV4[1];
      const v4Str = [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        parseInt(hex.slice(6, 8), 16),
      ].join('.');
      const v4 = classifyIpv4(v4Str);
      if (v4?.blocked) return v4;
    }

    const dashedV6 = classifyDashedIpv6Label(label);
    if (dashedV6?.blocked) return dashedV6;
  }

  return null;
}

/**
 * Synchronous validation of a custom `byok.baseUrl` against malformed schemes, credentials,
 * cloud metadata endpoints, wildcard IP-reflection domains, and (in protected deployments)
 * loopback / private / internal targets.
 */
export function validateByokBaseUrlSync(
  rawUrl: string | undefined,
  env: Record<string, string | undefined> = process.env
): BaseUrlValidationResult {
  if (rawUrl !== undefined && rawUrl !== null && typeof rawUrl !== 'string') {
    return { ok: false, error: '自定义 Base URL 格式不正确，请填写完整的 http(s):// 地址' };
  }
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    return { ok: true, normalizedUrl: undefined };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '自定义 Base URL 格式不正确，请填写完整的 http(s):// 地址' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '自定义 Base URL 仅支持 http:// 或 https:// 协议' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: '自定义 Base URL 不允许包含内嵌账号或密码凭据' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) {
    return { ok: false, error: '自定义 Base URL 缺少有效主机名' };
  }

  const allowPrivate = isPrivateBaseUrlAllowed(env);

  // Cloud metadata targets (and subdomains) are unconditionally blocked even when private LAN gateways (e.g. Ollama) are enabled
  if (isCloudMetadataHostname(host)) {
    return {
      ok: false,
      error: '自定义 Base URL 指向云元数据地址，已出于安全原因拦截（SSRF 防护）',
    };
  }

  const ipCheck = isBlockedIpAddress(host);
  if (ipCheck.blocked) {
    if (ipCheck.isMetadata) {
      return {
        ok: false,
        error: `自定义 Base URL 指向受限的${ipCheck.reason || '元数据/链路本地地址'}，已拦截（SSRF 防护）`,
      };
    }
    if (!allowPrivate) {
      return {
        ok: false,
        error: `受保护部署模式下不允许自定义 Base URL 指向${ipCheck.reason || '内网或回环地址'}（SSRF 防护）`,
      };
    }
  }

  const reflectionCheck = inspectSuspiciousReflectionHostname(host);
  if (reflectionCheck?.blocked) {
    if (reflectionCheck.isMetadata) {
      return {
        ok: false,
        error: `自定义 Base URL 指向受限的${reflectionCheck.reason || '元数据/链路本地地址'}，已拦截（SSRF 防护）`,
      };
    }
    if (!allowPrivate) {
      return {
        ok: false,
        error: `受保护部署模式下不允许自定义 Base URL 指向${reflectionCheck.reason || '内网或回环地址'}（SSRF 防护）`,
      };
    }
  }

  if (!allowPrivate) {
    if (
      host === 'localhost' ||
      PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))
    ) {
      return {
        ok: false,
        error: '受保护部署模式下不允许自定义 Base URL 指向本机或内网主机名（SSRF 防护）',
      };
    }
    if (net.isIP(host) === 0 && !host.includes('.')) {
      return {
        ok: false,
        error: '受保护部署模式下不允许自定义 Base URL 使用单标签内网服务名（SSRF 防护）',
      };
    }
  }

  return { ok: true, normalizedUrl: trimmed };
}

/**
 * Full async SSRF guard for custom `byok.baseUrl`:
 * runs synchronous URL/IP/hostname validation AND resolves DNS records to block cloud metadata
 * targets (always) and private/loopback/internal targets (in protected deployments), while
 * safely recognizing local transparent proxy Fake-IP allocations (`198.18.0.0/15`, `fc00::/18`,
 * `fdfe:dcba:9876::/48`) for valid public FQDNs.
 */
export async function assertSafeByokBaseUrl(
  rawUrl: string | undefined,
  opts?: {
    env?: Record<string, string | undefined>;
    lookup?: DnsLookupFn;
    networkInterfaces?: () => ReturnType<typeof os.networkInterfaces>;
    dnsServers?: () => string[];
  }
): Promise<string | undefined> {
  const env = opts?.env ?? process.env;
  const syncRes = validateByokBaseUrlSync(rawUrl, env);
  if (!syncRes.ok) {
    throw new Error(syncRes.error || '自定义 Base URL 未通过安全校验');
  }
  if (!syncRes.normalizedUrl) {
    return undefined;
  }

  const allowPrivate = isPrivateBaseUrlAllowed(env);

  const host = new URL(syncRes.normalizedUrl).hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

  if (net.isIP(host) !== 0) {
    return syncRes.normalizedUrl;
  }

  const lookupFn: DnsLookupFn =
    opts?.lookup ||
    ((h, o) => dns.lookup(h, o) as Promise<Array<{ address: string; family: number }>>);

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(host, { all: true });
  } catch {
    // Non-resolvable hostnames cannot reach internal services; let upstream fetch surface network error
    return syncRes.normalizedUrl;
  }

  const detectionCtx: FakeIpDetectionContext | undefined =
    opts?.networkInterfaces || opts?.dnsServers
      ? { networkInterfaces: opts.networkInterfaces, dnsServers: opts.dnsServers }
      : undefined;
  let cachedFakeIpRuntime: LocalFakeIpRuntimeStatus | null = null;
  let cachedFakeIpAllowed: boolean | null = null;

  for (const rec of records) {
    const check = isBlockedIpAddress(rec.address);
    if (!check.blocked) continue;
    if (check.isMetadata) {
      throw new Error(
        `自定义 Base URL 域名解析到了受限的${check.reason || '元数据/链路本地地址'}，已拦截（SSRF 防护）`
      );
    }
    if (!allowPrivate) {
      if (check.isFakeIp) {
        if (cachedFakeIpRuntime === null) {
          cachedFakeIpRuntime = detectLocalFakeIpRuntime(detectionCtx);
          const explicitFakeIp = parseEnvBooleanFlag(env.HIDESIGN_ALLOW_FAKE_IP_PROXY);
          cachedFakeIpAllowed =
            explicitFakeIp !== undefined ? explicitFakeIp : cachedFakeIpRuntime.active;
        }
        const canonical = canonicalizeIpForCompare(rec.address);
        const isReservedAnchorOrLocal =
          !canonical ||
          RESERVED_FAKE_IP_ANCHORS.has(canonical) ||
          cachedFakeIpRuntime.localAddresses.has(canonical);
        if (cachedFakeIpAllowed) {
          if (!isReservedAnchorOrLocal) {
            continue;
          }
          throw new Error(
            '自定义 Base URL 域名解析到了本机或透明代理网关保留地址，已拦截（SSRF 防护）'
          );
        }
      }
      throw new Error(
        `自定义 Base URL 域名解析到了受限的${check.reason || '内网或回环地址'}，已拦截（SSRF 防护）`
      );
    }
  }

  return syncRes.normalizedUrl;
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_SAFE_REDIRECTS = 3;
const SENSITIVE_CROSS_ORIGIN_HEADERS = [
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'cookie',
];

/**
 * Wraps `fetch` with per-hop SSRF validation (`assertSafeByokBaseUrl`) and manual redirect handling
 * so a malicious public custom `byok.baseUrl` cannot issue a 301/302/307/308 redirect into cloud
 * metadata endpoints (`169.254.169.254`), loopback, or internal services, and strips auth headers on
 * cross-origin redirects.
 */
export function createSafeByokFetch(opts?: {
  env?: Record<string, string | undefined>;
  lookup?: DnsLookupFn;
  networkInterfaces?: () => ReturnType<typeof os.networkInterfaces>;
  dnsServers?: () => string[];
  baseFetch?: typeof globalThis.fetch;
}): typeof globalThis.fetch {
  const underlyingFetch =
    opts?.baseFetch ||
    (opts?.env ? createResilientOutboundFetch({ env: opts.env }) : defaultResilientOutboundFetch);
  const guardOpts = {
    env: opts?.env,
    lookup: opts?.lookup,
    networkInterfaces: opts?.networkInterfaces,
    dnsServers: opts?.dnsServers,
  };

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let currentUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const baseRequestInit: RequestInit =
      input instanceof Request
        ? {
            method: init?.method ?? input.method,
            headers: init?.headers ?? input.headers,
            body: init?.body !== undefined ? init.body : input.body,
            signal: init?.signal ?? input.signal,
            ...(input.body ? ({ duplex: 'half' } as Record<string, unknown>) : {}),
          }
        : { ...(init || {}) };

    let currentMethod = (baseRequestInit.method || 'GET').toUpperCase();
    let currentBody = baseRequestInit.body;
    if (typeof ReadableStream !== 'undefined' && currentBody instanceof ReadableStream) {
      const reader = currentBody.getReader();
      const bodyChunks: Uint8Array[] = [];
      let totalLen = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            bodyChunks.push(value);
            totalLen += value.byteLength;
          }
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
      const buffered = new Uint8Array(totalLen);
      let offset = 0;
      for (const c of bodyChunks) {
        buffered.set(c, offset);
        offset += c.byteLength;
      }
      currentBody = buffered;
    }
    let currentHeaders = new Headers(baseRequestInit.headers);

    await assertSafeByokBaseUrl(currentUrl, guardOpts);

    for (let hop = 0; hop <= MAX_SAFE_REDIRECTS; hop += 1) {
      const res = await underlyingFetch(currentUrl, {
        ...baseRequestInit,
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        redirect: 'manual',
      });

      if (!REDIRECT_STATUS_CODES.has(res.status)) {
        return res;
      }

      const location = res.headers.get('location');
      if (!location) {
        return res;
      }

      await res.body?.cancel().catch(() => undefined);

      if (hop === MAX_SAFE_REDIRECTS) {
        throw new Error('自定义 Base URL 重定向次数过多，已拦截（SSRF 防护）');
      }

      let resolvedNext: URL;
      let prevOrigin: string;
      try {
        const prevParsed = new URL(currentUrl);
        prevOrigin = prevParsed.origin;
        resolvedNext = new URL(location, prevParsed);
      } catch {
        throw new Error('自定义 Base URL 返回了无效的重定向目标，已拦截（SSRF 防护）');
      }

      await assertSafeByokBaseUrl(resolvedNext.toString(), guardOpts);

      if (resolvedNext.origin !== prevOrigin) {
        for (const h of SENSITIVE_CROSS_ORIGIN_HEADERS) {
          currentHeaders.delete(h);
        }
      }

      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
        currentHeaders.delete('content-type');
        currentHeaders.delete('content-length');
      }

      currentUrl = resolvedNext.toString();
    }

    throw new Error('自定义 Base URL 重定向次数过多，已拦截（SSRF 防护）');
  }) as typeof globalThis.fetch;
}

/**
 * Controls whether outbound fetches for website extraction / design system imports / subscriptions
 * may target loopback or private LAN addresses:
 * - Explicit `HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL=true|false` always wins.
 * - Falls back to `HIDESIGN_ALLOW_PRIVATE_BASE_URL` if explicitly set.
 * - Defaults to `true` in local single-user `none` mode (so local dev servers work),
 *   and `false` in protected `password`/`accounts` modes.
 * Cloud metadata targets are ALWAYS blocked regardless of this setting.
 */
export function isPrivateOutboundUrlAllowed(
  env: Record<string, string | undefined> = process.env
): boolean {
  const explicit = parseEnvBooleanFlag(env.HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL);
  if (explicit !== undefined) return explicit;
  return isPrivateBaseUrlAllowed(env);
}

export interface OutboundUrlGuardOptions {
  label?: string;
  allowPrivate?: boolean;
  env?: Record<string, string | undefined>;
  lookup?: DnsLookupFn;
  networkInterfaces?: () => ReturnType<typeof os.networkInterfaces>;
  dnsServers?: () => string[];
}

export function validateOutboundUrlSync(
  rawUrl: string | undefined,
  opts?: Pick<OutboundUrlGuardOptions, 'label' | 'allowPrivate' | 'env'>
): BaseUrlValidationResult {
  const label = (opts?.label || '目标网址').trim();
  const env = opts?.env ?? process.env;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: `请输入有效的${label}` };
  }
  const trimmed = rawUrl.trim();

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `${label}格式不正确，请填写完整的 http(s):// 地址` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `${label}仅支持 http:// 或 https:// 协议` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: `${label}不允许包含内嵌账号或密码凭据` };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) {
    return { ok: false, error: `${label}缺少有效主机名` };
  }

  const allowPrivate =
    typeof opts?.allowPrivate === 'boolean' ? opts.allowPrivate : isPrivateOutboundUrlAllowed(env);

  if (isCloudMetadataHostname(host)) {
    return {
      ok: false,
      error: `${label}指向云元数据地址，已出于安全原因拦截（SSRF 防护）`,
    };
  }

  const ipCheck = isBlockedIpAddress(host);
  if (ipCheck.blocked) {
    if (ipCheck.isMetadata) {
      return {
        ok: false,
        error: `${label}指向受限的${ipCheck.reason || '元数据/链路本地地址'}，已拦截（SSRF 防护）`,
      };
    }
    if (!allowPrivate) {
      return {
        ok: false,
        error: `受保护部署模式下不允许${label}指向${ipCheck.reason || '内网或回环地址'}（SSRF 防护）`,
      };
    }
  }

  const reflectionCheck = inspectSuspiciousReflectionHostname(host);
  if (reflectionCheck?.blocked) {
    if (reflectionCheck.isMetadata) {
      return {
        ok: false,
        error: `${label}指向受限的${reflectionCheck.reason || '元数据/链路本地地址'}，已拦截（SSRF 防护）`,
      };
    }
    if (!allowPrivate) {
      return {
        ok: false,
        error: `受保护部署模式下不允许${label}指向${reflectionCheck.reason || '内网或回环地址'}（SSRF 防护）`,
      };
    }
  }

  if (!allowPrivate) {
    if (
      host === 'localhost' ||
      PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))
    ) {
      return {
        ok: false,
        error: `受保护部署模式下不允许${label}指向本机或内网主机名（SSRF 防护）`,
      };
    }
    if (net.isIP(host) === 0 && !host.includes('.')) {
      return {
        ok: false,
        error: `受保护部署模式下不允许${label}使用单标签内网服务名（SSRF 防护）`,
      };
    }
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  opts?: OutboundUrlGuardOptions
): Promise<string> {
  const label = (opts?.label || '目标网址').trim();
  const env = opts?.env ?? process.env;
  const syncRes = validateOutboundUrlSync(rawUrl, {
    label,
    allowPrivate: opts?.allowPrivate,
    env,
  });
  if (!syncRes.ok || !syncRes.normalizedUrl) {
    throw new Error(syncRes.error || `${label}未通过安全校验`);
  }

  const allowPrivate =
    typeof opts?.allowPrivate === 'boolean' ? opts.allowPrivate : isPrivateOutboundUrlAllowed(env);

  const host = new URL(syncRes.normalizedUrl).hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

  if (net.isIP(host) !== 0) {
    return syncRes.normalizedUrl;
  }

  const lookupFn: DnsLookupFn =
    opts?.lookup ||
    ((h, o) => dns.lookup(h, o) as Promise<Array<{ address: string; family: number }>>);

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(host, { all: true });
  } catch {
    return syncRes.normalizedUrl;
  }

  const detectionCtx: FakeIpDetectionContext | undefined =
    opts?.networkInterfaces || opts?.dnsServers
      ? { networkInterfaces: opts.networkInterfaces, dnsServers: opts.dnsServers }
      : undefined;
  let cachedFakeIpRuntime: LocalFakeIpRuntimeStatus | null = null;
  let cachedFakeIpAllowed: boolean | null = null;

  for (const rec of records) {
    const check = isBlockedIpAddress(rec.address);
    if (!check.blocked) continue;
    if (check.isMetadata) {
      throw new Error(
        `${label}域名解析到了受限的${check.reason || '元数据/链路本地地址'}，已拦截（SSRF 防护）`
      );
    }
    if (!allowPrivate) {
      if (check.isFakeIp) {
        if (cachedFakeIpRuntime === null) {
          cachedFakeIpRuntime = detectLocalFakeIpRuntime(detectionCtx);
          const explicitFakeIp = parseEnvBooleanFlag(env.HIDESIGN_ALLOW_FAKE_IP_PROXY);
          cachedFakeIpAllowed =
            explicitFakeIp !== undefined ? explicitFakeIp : cachedFakeIpRuntime.active;
        }
        const canonical = canonicalizeIpForCompare(rec.address);
        const isReservedAnchorOrLocal =
          !canonical ||
          RESERVED_FAKE_IP_ANCHORS.has(canonical) ||
          cachedFakeIpRuntime.localAddresses.has(canonical);
        if (cachedFakeIpAllowed) {
          if (!isReservedAnchorOrLocal) {
            continue;
          }
          throw new Error(
            `${label}域名解析到了本机或透明代理网关保留地址，已拦截（SSRF 防护）`
          );
        }
      }
      throw new Error(
        `${label}域名解析到了受限的${check.reason || '内网或回环地址'}，已拦截（SSRF 防护）`
      );
    }
  }

  return syncRes.normalizedUrl;
}

interface ResponseDeadlineMeta {
  deadlineMs: number;
  timeoutMs: number;
  label: string;
  controller: AbortController;
}

const responseDeadlineRegistry = new WeakMap<Response, ResponseDeadlineMeta>();

/**
 * Fetches an external web resource with per-hop SSRF validation (including Fake-IP compatibility),
 * strict redirect cap, timeout (propagated to `readResponseTextWithLimit` for body streaming),
 * and no credential leakage across origins.
 */
export async function safeFetchExternalUrl(
  rawUrl: string,
  opts?: OutboundUrlGuardOptions & {
    headers?: Record<string, string>;
    timeoutMs?: number;
    maxRedirects?: number;
    baseFetch?: typeof globalThis.fetch;
  }
): Promise<{ response: Response; finalUrl: string }> {
  const label = (opts?.label || '目标网址').trim();
  const underlyingFetch =
    opts?.baseFetch ||
    (opts?.env ? createResilientOutboundFetch({ env: opts.env }) : defaultResilientOutboundFetch);
  const maxRedirects = typeof opts?.maxRedirects === 'number' ? opts.maxRedirects : 5;
  const timeoutMs = typeof opts?.timeoutMs === 'number' ? opts.timeoutMs : 12_000;
  const deadlineMs = Date.now() + timeoutMs;

  let currentUrl = await assertSafeOutboundUrl(rawUrl, opts);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let currentHeaders = new Headers({
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 HiDesign/1.0',
      Accept: '*/*',
      ...(opts?.headers || {}),
    });

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const res = await underlyingFetch(currentUrl, {
        method: 'GET',
        headers: currentHeaders,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (!REDIRECT_STATUS_CODES.has(res.status)) {
        responseDeadlineRegistry.set(res, { deadlineMs, timeoutMs, label, controller });
        return { response: res, finalUrl: currentUrl };
      }

      const location = res.headers.get('location');
      if (!location) {
        responseDeadlineRegistry.set(res, { deadlineMs, timeoutMs, label, controller });
        return { response: res, finalUrl: currentUrl };
      }

      await res.body?.cancel().catch(() => undefined);

      if (hop === maxRedirects) {
        throw new Error(`${label}重定向次数过多，已拦截（SSRF 防护）`);
      }

      let resolvedNext: URL;
      let prevOrigin: string;
      try {
        const prevParsed = new URL(currentUrl);
        prevOrigin = prevParsed.origin;
        resolvedNext = new URL(location, prevParsed);
      } catch {
        throw new Error(`${label}返回了无效的重定向目标，已拦截（SSRF 防护）`);
      }

      currentUrl = await assertSafeOutboundUrl(resolvedNext.toString(), opts);

      if (resolvedNext.origin !== prevOrigin) {
        const nextHeaders = new Headers(currentHeaders);
        for (const h of SENSITIVE_CROSS_ORIGIN_HEADERS) {
          nextHeaders.delete(h);
        }
        currentHeaders = nextHeaders;
      }
    }

    throw new Error(`${label}重定向次数过多，已拦截（SSRF 防护）`);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(
        `请求${label}超时（>${Math.max(1, Math.round(timeoutMs / 1000))}s），请检查网络或地址是否可访问`
      );
    }
    if (err instanceof Error) {
      const cause = (err as Error & { cause?: unknown }).cause;
      const causeMsg =
        cause instanceof Error
          ? cause.message
          : typeof cause === 'object' && cause !== null && 'message' in cause
            ? String((cause as { message?: unknown }).message || '')
            : '';
      const causeCode =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? String((cause as { code?: unknown }).code || '')
          : '';
      if (causeMsg.includes('SSRF')) {
        throw new Error(causeMsg);
      }
      if (/^fetch failed$/i.test(err.message.trim())) {
        const detail = causeCode || causeMsg;
        throw new Error(
          `无法连接${label}（网络请求失败${detail ? `：${detail}` : ''}），请检查网络连接或地址是否可访问`
        );
      }
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function detectTextCharset(res: Response, bytes: Uint8Array): string {
  const ct = res.headers?.get('content-type') || '';
  const headerMatch = ct.match(/charset\s*=\s*["']?([a-zA-Z0-9._-]+)["']?/i);
  if (headerMatch?.[1]) {
    return headerMatch[1].trim().toLowerCase();
  }
  // Inspect ASCII prefix for HTML <meta charset> / http-equiv or CSS @charset
  const headSlice = bytes.subarray(0, Math.min(bytes.byteLength, 2048));
  let asciiHead = '';
  for (let i = 0; i < headSlice.length; i += 1) {
    const b = headSlice[i];
    asciiHead += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ' ';
  }
  const metaCharset = asciiHead.match(/<meta\b[^>]*\bcharset\s*=\s*["']?([a-zA-Z0-9._-]+)/i);
  if (metaCharset?.[1]) {
    return metaCharset[1].trim().toLowerCase();
  }
  const cssCharset = asciiHead.match(/@charset\s+["']([a-zA-Z0-9._-]+)["']/i);
  if (cssCharset?.[1]) {
    return cssCharset[1].trim().toLowerCase();
  }
  return 'utf-8';
}

function decodeBytesWithCharset(bytes: Uint8Array, rawCharset: string): string {
  const normalized = (rawCharset || 'utf-8').trim().toLowerCase();
  const mapped =
    normalized === 'gb2312' || normalized === 'gbk' || normalized === 'gb_2312'
      ? 'gb18030'
      : normalized;
  try {
    return new TextDecoder(mapped, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

/**
 * Safely reads a Response body as text while enforcing BOTH a hard byte cap AND a read deadline
 * (protects server memory & workers against oversized or slow-drip streaming responses) and
 * decoding declared charsets (UTF-8, GBK/GB18030, Big5, Shift-JIS, etc.) accurately.
 */
export async function readResponseTextWithLimit(
  res: Response,
  maxBytes: number,
  opts?: { timeoutMs?: number; label?: string }
): Promise<{ text: string; truncated: boolean; bytes: number }> {
  const registered = responseDeadlineRegistry.get(res);
  const label = (opts?.label || registered?.label || '目标网址').trim();
  const timeoutMs =
    typeof opts?.timeoutMs === 'number'
      ? opts.timeoutMs
      : registered
        ? registered.timeoutMs
        : 15_000;
  const deadlineMs =
    typeof opts?.timeoutMs === 'number'
      ? Date.now() + opts.timeoutMs
      : registered
        ? registered.deadlineMs
        : Date.now() + timeoutMs;

  const makeTimeoutError = () =>
    new Error(
      `请求${label}超时（>${Math.max(1, Math.round(timeoutMs / 1000))}s），请检查网络或地址是否可访问`
    );

  const reader = res.body?.getReader();
  if (!reader) {
    const raw = await res.text();
    const encoded = new TextEncoder().encode(raw);
    if (encoded.byteLength > maxBytes) {
      return {
        text: new TextDecoder('utf-8', { fatal: false }).decode(encoded.slice(0, maxBytes)),
        truncated: true,
        bytes: maxBytes,
      };
    }
    return { text: raw, truncated: false, bytes: encoded.byteLength };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  let timedOut = false;
  const remainingInitial = deadlineMs - Date.now();
  if (remainingInitial <= 0) {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    throw makeTimeoutError();
  }

  let bodyTimer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    bodyTimer = setTimeout(() => {
      timedOut = true;
      reject(makeTimeoutError());
      try {
        registered?.controller?.abort();
      } catch {
        // ignore abort error
      }
      void reader.cancel().catch(() => undefined);
    }, remainingInitial);
  });
  timeoutPromise.catch(() => undefined);

  try {
    while (true) {
      const readRes = await Promise.race([reader.read(), timeoutPromise]);
      if (timedOut) {
        throw makeTimeoutError();
      }
      const { done, value } = readRes;
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remain = maxBytes - total;
        if (remain > 0) {
          chunks.push(value.subarray(0, remain));
          total += remain;
        }
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
    if (timedOut) {
      throw makeTimeoutError();
    }
  } catch (err) {
    if (timedOut) {
      throw makeTimeoutError();
    }
    throw err;
  } finally {
    if (bodyTimer) clearTimeout(bodyTimer);
    try {
      reader.releaseLock();
    } catch {
      // ignore if already released
    }
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const charset = detectTextCharset(res, combined);
  return {
    text: decodeBytesWithCharset(combined, charset),
    truncated,
    bytes: total,
  };
}
