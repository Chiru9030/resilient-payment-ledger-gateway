import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ValidationError } from './errors.js';

export interface ResolvedWebhookTarget {
  url: URL;
  pinnedAddress?: string;
  pinnedFamily?: 4 | 6;
}

function parseIPv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function inCidr4(ipNum: number, network: number, prefixLen: number): boolean {
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipNum & mask) === (network & mask);
}

const BLOCKED_V4_CIDRS: Array<[number, number]> = [
  [0x00000000, 8],  // 0.0.0.0/8 ("this" network)
  [0x0a000000, 8],  // 10.0.0.0/8 (RFC 1918 private)
  [0x64400000, 10], // 100.64.0.0/10 (RFC 6598 CGNAT)
  [0x7f000000, 8],  // 127.0.0.0/8 (loopback)
  [0xa9fe0000, 16], // 169.254.0.0/16 (link-local / cloud metadata)
  [0xac100000, 12], // 172.16.0.0/12 (RFC 1918 private)
  [0xc0000000, 24], // 192.0.0.0/24 (IETF protocol assignments)
  [0xc0000200, 24], // 192.0.2.0/24 (TEST-NET-1)
  [0xc0586300, 24], // 192.88.99.0/24 (6to4 relay anycast)
  [0xc0a80000, 16], // 192.168.0.0/16 (RFC 1918 private)
  [0xc6120000, 15], // 198.18.0.0/15 (RFC 2544 benchmarking)
  [0xc6336400, 24], // 198.51.100.0/24 (TEST-NET-2)
  [0xcb007100, 24], // 203.0.113.0/24 (TEST-NET-3)
  [0xe0000000, 4],  // 224.0.0.0/4 (multicast)
  [0xf0000000, 4],  // 240.0.0.0/4 (reserved / broadcast)
];

function isDisallowedIPv4Uint32(ipNum: number): boolean {
  return BLOCKED_V4_CIDRS.some(([net, len]) => inCidr4(ipNum, net, len));
}

function isDisallowedIPv4(ip: string): boolean {
  const num = parseIPv4ToUint32(ip);
  if (num === null) return true;
  return isDisallowedIPv4Uint32(num);
}

function parseIPv6ToBigInt(rawIp: string): bigint | null {
  const ip = rawIp.split('%')[0]?.toLowerCase() ?? '';
  if (!ip) return null;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const expandHalf = (half: string): number[] | null => {
    if (!half) return [];
    const tokens = half.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        // Dotted-quad IPv4 suffix allowed only in final position
        if (i !== tokens.length - 1) return null;
        const v4 = parseIPv4ToUint32(tok);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  let hextets: number[];
  if (doubleColonParts.length === 2) {
    const left = expandHalf(doubleColonParts[0]);
    const right = expandHalf(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...Array<number>(missing).fill(0), ...right];
  } else {
    const all = expandHalf(doubleColonParts[0]);
    if (!all || all.length !== 8) return null;
    hextets = all;
  }

  let acc = 0n;
  for (const h of hextets) {
    acc = (acc << 16n) | BigInt(h & 0xffff);
  }
  return acc;
}

function inCidr6(ip: bigint, prefixHex: bigint, prefixBits: number): boolean {
  const shift = 128n - BigInt(prefixBits);
  return (ip >> shift) === (prefixHex >> shift);
}

function isDisallowedIPv6(ip: string): boolean {
  const v6 = parseIPv6ToBigInt(ip);
  if (v6 === null) return true;

  // ::/128 (unspecified) and ::1/128 (loopback)
  if (v6 === 0n || v6 === 1n) return true;
  // ::/96 IPv4-compatible IPv6
  if ((v6 >> 32n) === 0n) {
    return isDisallowedIPv4Uint32(Number(v6 & 0xffffffffn));
  }
  // ::ffff:0:0/96 IPv4-mapped IPv6
  if ((v6 >> 32n) === 0xffffn) {
    return isDisallowedIPv4Uint32(Number(v6 & 0xffffffffn));
  }
  // ::ffff:0:0:0/96 IPv4-translated IPv6 (SIIT / RFC 2765)
  if ((v6 >> 32n) === 0xffff0000n) {
    return true;
  }
  // 2001::/32 Teredo tunneling
  if (inCidr6(v6, 0x20010000000000000000000000000000n, 32)) {
    return true;
  }
  // 64:ff9b::/96 (NAT64 well-known prefix) & 64:ff9b:1::/48 (local-use NAT64)
  if ((v6 >> 32n) === 0x0064ff9b0000000000000000n) {
    return isDisallowedIPv4Uint32(Number(v6 & 0xffffffffn));
  }
  if (inCidr6(v6, 0x0064ff9b000100000000000000000000n, 48)) return true;
  // 100::/64 (discard-only)
  if (inCidr6(v6, 0x01000000000000000000000000000000n, 64)) return true;
  // 2001:db8::/32 (documentation)
  if (inCidr6(v6, 0x20010db8000000000000000000000000n, 32)) return true;
  // 2002::/16 (6to4 — inspect embedded IPv4 bits 16..48)
  if (inCidr6(v6, 0x20020000000000000000000000000000n, 16)) {
    const embeddedV4 = Number((v6 >> 80n) & 0xffffffffn);
    return isDisallowedIPv4Uint32(embeddedV4);
  }
  // fc00::/7 (Unique Local Addresses)
  if (inCidr6(v6, 0xfc000000000000000000000000000000n, 7)) return true;
  // fe80::/10 (Link-Local Unicasts fe80..febf)
  if (inCidr6(v6, 0xfe800000000000000000000000000000n, 10)) return true;
  // fec0::/10 (Deprecated Site-Local)
  if (inCidr6(v6, 0xfec00000000000000000000000000000n, 10)) return true;
  // ff00::/8 (Multicast)
  if (inCidr6(v6, 0xff000000000000000000000000000000n, 8)) return true;

  return false;
}

export function isDisallowedIpAddress(ip: string): boolean {
  const clean = ip.split('%')[0] ?? ip;
  const version = isIP(clean);
  if (version === 4) return isDisallowedIPv4(clean);
  if (version === 6) return isDisallowedIPv6(clean);
  return true;
}

export async function validateAndResolveWebhookDestination(
  rawUrl: string,
  allowPrivate = false,
  requireDns = false,
): Promise<ResolvedWebhookTarget> {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError('Webhook url must be a valid http(s) URL');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new ValidationError('Webhook url must use http:// or https:// with a valid hostname');
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError('Webhook url must not embed credentials');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (allowPrivate) {
    if (isIP(host) !== 0) {
      return { url: parsed, pinnedAddress: host, pinnedFamily: isIP(host) === 6 ? 6 : 4 };
    }
    return { url: parsed };
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    throw new ValidationError('Private, local, or internal metadata webhook destinations are prohibited');
  }

  const literalFamily = isIP(host);
  if (literalFamily !== 0) {
    if (isDisallowedIpAddress(host)) {
      throw new ValidationError('Private, loopback, or link-local webhook IP destinations are prohibited');
    }
    return { url: parsed, pinnedAddress: host, pinnedFamily: literalFamily === 6 ? 6 : 4 };
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await lookup(host, { all: true });
  } catch (err) {
    if (requireDns) {
      throw new ValidationError(
        `Unable to resolve webhook destination hostname safely: ${err instanceof Error ? err.message : 'DNS lookup failed'}`,
      );
    }
    return { url: parsed };
  }

  if (resolved.length === 0) {
    throw new ValidationError('Webhook destination hostname resolved to zero addresses');
  }

  for (const entry of resolved) {
    if (isDisallowedIpAddress(entry.address)) {
      throw new ValidationError('Webhook destination hostname resolves to a restricted private network');
    }
  }

  const chosen = resolved[0];
  return {
    url: parsed,
    pinnedAddress: chosen.address,
    pinnedFamily: chosen.family === 6 ? 6 : 4,
  };
}

export async function validateWebhookDestination(rawUrl: string, allowPrivate = false): Promise<string> {
  await validateAndResolveWebhookDestination(rawUrl, allowPrivate, false);
  return rawUrl.trim();
}
