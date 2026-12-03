/**
 * URL Security Utilities
 *
 * Provides functions for validating URLs to prevent SSRF (Server-Side Request Forgery)
 * and other URL-based attacks.
 */

import * as dns from "node:dns/promises";
import { isIP } from "node:net";

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;
const proxyConfiguredAtStartup = PROXY_ENV_KEYS.some((key) =>
  Boolean(process.env[key]?.trim()),
);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Check if an IPv4 address (as 4 octets) is private/internal.
 */
function isPrivateIPv4(a: number, b: number, c: number, d: number): boolean {
  // Validate octets are in valid range
  if (
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return true; // Invalid = unsafe
  }
  // 127.0.0.0/8 (loopback range)
  if (a === 127) return true;
  // 10.0.0.0/8
  if (a === 10) return true;
  // 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16
  if (a === 192 && b === 168) return true;
  // 169.254.0.0/16 (link-local, including AWS metadata)
  if (a === 169 && b === 254) return true;
  // 0.0.0.0/8 (current network)
  if (a === 0) return true;
  // 100.64.0.0/10 (carrier-grade NAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 0) return true;
  // 198.18.0.0/15 (benchmarking; not globally reachable)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24 (documentation/test)
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 (multicast)
  if (a >= 224 && a <= 239) return true;
  // 240.0.0.0/4 (reserved)
  if (a >= 240) return true;
  return false;
}

/**
 * Check if an IPv6 address is private/internal.
 * Handles various IPv6 formats including IPv4-mapped addresses.
 */
function isPrivateIPv6(hostname: string): boolean {
  // Remove brackets if present
  const addr =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1).toLowerCase()
      : hostname.toLowerCase();

  if (isIP(addr) !== 6) return true;

  // URL canonicalization turns dotted tails into hex (127.0.0.1 -> 7f00:1).
  // Compare numeric words so both compressed and expanded spellings agree.
  const [head = "", tail] = addr.split("::");
  const left = head
    ? head.split(":").map((word) => Number.parseInt(word, 16))
    : [];
  const right = tail
    ? tail.split(":").map((word) => Number.parseInt(word, 16))
    : [];
  const words =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array<number>(8 - left.length - right.length).fill(0),
          ...right,
        ];
  if (words.length !== 8 || words.some((word) => !Number.isInteger(word))) {
    return true;
  }

  const ipv4Tail = () =>
    isPrivateIPv4(
      words[6]! >>> 8,
      words[6]! & 0xff,
      words[7]! >>> 8,
      words[7]! & 0xff,
    );

  // IPv4-mapped (::ffff:0:0/96), compatible (::/96), and translated forms.
  // The compatible range also contains the unspecified and loopback addresses.
  if (
    words.slice(0, 5).every((word) => word === 0) &&
    (words[5] === 0 || words[5] === 0xffff)
  ) {
    return ipv4Tail();
  }
  if (
    words.slice(0, 4).every((word) => word === 0) &&
    words[4] === 0xffff &&
    words[5] === 0
  ) {
    return ipv4Tail();
  }

  // NAT64's well-known prefix embeds the destination IPv4 address too.
  if (
    words[0] === 0x64 &&
    words[1] === 0xff9b &&
    words.slice(2, 6).every((word) => word === 0)
  ) {
    return ipv4Tail();
  }

  const first = words[0]!;
  return (
    (first & 0xfe00) === 0xfc00 || // Unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // Link-local fe80::/10
    (first & 0xffc0) === 0xfec0 || // Deprecated site-local fec0::/10
    (first & 0xff00) === 0xff00 || // Multicast ff00::/8
    (first === 0x2001 && words[1] === 0xdb8) || // Documentation
    (first === 0x64 && words[1] === 0xff9b && words[2] === 1) // Local-use NAT64
  );
}

/**
 * Parse decimal IP notation (e.g., 2130706433 = 127.0.0.1).
 * Returns [a, b, c, d] octets or null if not a valid decimal IP.
 */
function parseDecimalIP(
  hostname: string,
): [number, number, number, number] | null {
  // Must be all digits and within valid range for 32-bit unsigned int
  if (!/^\d+$/.test(hostname)) return null;
  const num = Number(hostname);
  if (!Number.isFinite(num) || num < 0 || num > 0xffffffff) return null;
  return [
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff,
  ];
}

/**
 * Check if a URL points to a private/internal network address.
 * Used to prevent SSRF attacks via webhook URLs or other external requests.
 *
 * Blocks:
 * - localhost and loopback addresses (127.0.0.0/8, ::1)
 * - Private IPv4 ranges (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16)
 * - Link-local addresses (169.254.0.0/16, fe80::/10) including cloud metadata endpoints
 * - IPv4-mapped IPv6 addresses (::ffff:x.x.x.x) pointing to private ranges
 * - Unique local IPv6 (fc00::/7)
 * - Decimal/numeric IP representations
 * - Common internal/metadata hostnames
 *
 * @param url - The URL to check
 * @returns true if the URL points to a private/internal address
 */
export function isPrivateNetworkUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    // Bun fetch also supports file:, data:, blob:, and S3 URLs. Webhook
    // destinations must never turn those capabilities into local file access.
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return true;
    }
    // Normalize hostname: lowercase and strip trailing dots (FQDNs like "localhost." are equivalent to "localhost")
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");

    // Check for localhost variants
    if (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "localhost.localdomain"
    ) {
      return true;
    }

    // Check for private IPv4 ranges (standard dotted decimal notation)
    const ipv4Match = hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (ipv4Match) {
      const [, a, b, c, d] = ipv4Match.map(Number);
      return isPrivateIPv4(a!, b!, c!, d!);
    }

    // Check for decimal IP notation (e.g., 2130706433 = 127.0.0.1)
    const decimalIP = parseDecimalIP(hostname);
    if (decimalIP) {
      return isPrivateIPv4(...decimalIP);
    }

    // Check for IPv6 addresses (including IPv4-mapped)
    if (
      hostname.includes(":") ||
      (hostname.startsWith("[") && hostname.endsWith("]"))
    ) {
      return isPrivateIPv6(hostname);
    }

    // Block common cloud metadata endpoints
    if (
      hostname === "metadata.google.internal" ||
      hostname === "metadata" ||
      hostname === "instance-data" ||
      hostname.endsWith(".internal") ||
      hostname.endsWith(".local") ||
      // AWS metadata
      hostname === "169.254.169.254" ||
      // Azure metadata
      hostname === "169.254.169.253" ||
      // GCP metadata alternate
      hostname === "metadata.google.com"
    ) {
      return true;
    }

    return false;
  } catch {
    // If URL parsing fails, consider it unsafe
    return true;
  }
}

/**
 * Validate that a URL is safe for server-side requests.
 * Throws an error if the URL points to a private/internal network.
 *
 * @param url - The URL to validate
 * @param context - Context for the error message (e.g., "webhook", "notification")
 * @throws Error if the URL is not safe
 */
export function assertSafeExternalUrl(url: string, context: string): void {
  if (isPrivateNetworkUrl(url)) {
    throw new Error(
      `${context} URL blocked: Use HTTP(S) and a public network address`,
    );
  }
}

/** Resolve once, with the caller's deadline covering DNS as well as HTTP. */
async function resolveExternalAddresses(
  hostname: string,
  signal?: AbortSignal | null,
) {
  signal?.throwIfAborted();
  const lookup = dns.lookup(hostname, { all: true, verbatim: true });
  if (!signal) return lookup;

  return new Promise<Awaited<typeof lookup>>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    lookup.then(
      (addresses) => {
        signal.removeEventListener("abort", onAbort);
        resolve(addresses);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
    if (signal.aborted) onAbort();
  });
}

/**
 * Send a webhook only to a checked public address. A second DNS lookup and
 * automatic redirects could undo validation, so dial the checked IP directly
 * while preserving the original HTTP Host and HTTPS certificate identity.
 *
 * Bun 1.3.9 does not disable ambient proxies with proxy: "" or proxy: false.
 * Require a direct connection until the runtime offers a reliable override.
 * Never retry another address here: a failed POST may already have taken effect.
 */
export async function fetchSafeExternalUrl(
  url: string,
  options: Pick<RequestInit, "method" | "headers" | "body" | "signal"> = {},
): Promise<Response> {
  assertSafeExternalUrl(url, "External request");
  const origin = new URL(url);
  if (origin.username || origin.password) {
    throw new Error(
      "External request URL blocked: Embedded credentials are not allowed",
    );
  }
  if (
    proxyConfiguredAtStartup ||
    PROXY_ENV_KEYS.some((key) => Boolean(process.env[key]?.trim()))
  ) {
    throw new Error(
      "External request blocked: Webhooks require a direct connection; remove ambient HTTP(S)/ALL_PROXY settings before starting the gateway",
    );
  }

  const hostname = origin.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  options.signal?.throwIfAborted();
  const addresses = family
    ? [{ address: hostname, family }]
    : await resolveExternalAddresses(hostname, options.signal);
  if (
    addresses.length === 0 ||
    addresses.some(({ address, family }) => {
      if ((family !== 4 && family !== 6) || isIP(address) !== family)
        return true;
      const host = family === 6 ? `[${address}]` : address;
      return isPrivateNetworkUrl(`http://${host}/`);
    })
  ) {
    throw new Error(
      "External request blocked: DNS resolved to a private or invalid network address",
    );
  }
  options.signal?.throwIfAborted();

  const destination =
    addresses.find((address) => address.family === 4) ?? addresses[0]!;
  const target = new URL(origin);
  target.hostname =
    destination.family === 6 ? `[${destination.address}]` : destination.address;
  const headers = new Headers(options.headers);
  headers.set("Host", origin.host);
  if (!headers.has("User-Agent")) {
    headers.set(
      "User-Agent",
      "flywheel_gateway/1.0 (+https://github.com/Dicklesworthstone/flywheel_gateway)",
    );
  }
  const response = await fetch(target.href, {
    method: options.method ?? "GET",
    headers,
    body: options.body ?? null,
    signal: options.signal ?? null,
    redirect: "manual",
    tls: {
      rejectUnauthorized: true,
      ...(family === 0 && { serverName: hostname }),
    },
  });
  if (
    REDIRECT_STATUSES.has(response.status) ||
    response.type === "opaqueredirect"
  ) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      "External request blocked: Webhook redirects are not allowed; configure the receiver's final URL",
    );
  }
  return response;
}
