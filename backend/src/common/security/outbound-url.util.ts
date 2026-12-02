/**
 * Guards for outbound HTTP requests to URLs the user or a tenant supplies.
 *
 * WHY THIS EXISTS
 * ---------------
 * A URL that comes from a tenant is not a destination, it is a *capability*: it
 * tells the server where to send a request, from inside the network, with the
 * server's own identity. Every cloud API this runs on exposes an instance
 * metadata endpoint at a link-local address; anything that can steer a request
 * there can read the machine's credentials.
 *
 * On 2026-12-02 webhooks did exactly this. A tenant admin registered
 * `http://169.254.169.254/latest/meta-data/...` as a webhook endpoint and the
 * delivery worker POSTed to it, then persisted the response into
 * `WebhookDelivery.responseBody` and showed it in the Integrations page. That is
 * not a blind SSRF: the attacker reads the reply through the product UI.
 *
 * Meanwhile `SsoService` already had a good defence — public-IP resolution, a
 * pinned `lookup` at connect time, `redirect: 'manual'`. It was private to that
 * one service. The company had built the right primitive once, for one caller,
 * and left the other caller with nothing.
 *
 * WHY THE CHECK IS AT CONNECT TIME, NOT BEFORE THE FETCH
 * -----------------------------------------------------
 * The obvious fix is "resolve the hostname, check the address, then fetch". That
 * has a hole: the attacker's DNS can answer with a public address for the check
 * and `169.254.169.254` for the connection (DNS rebinding), because the two are
 * separate resolutions. The only reliable place to judge the address is where the
 * socket is about to be opened against it — hence the custom undici `lookup`
 * below. `assertSafeOutboundUrl` is a fast fail-closed pre-check for the obvious
 * cases and for a useful error message; the `lookup` is what actually enforces.
 *
 * THREE BYPASSES A NAIVE FIX MISSES, ALL HANDLED HERE
 *  1. DNS rebinding            -> pinned `lookup`
 *  2. Redirects to internal    -> `redirect: 'manual'`
 *  3. Numeric/obfuscated IPs   -> the hostname must be a DNS name; IP literals
 *     (decimal, hex, octal, IPv6 with a v4 tail) are rejected before any
 *     resolution happens
 */

import { isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { lookup as dnsLookupCallback } from 'node:dns';
import { BadRequestException } from '@nestjs/common';
import { Agent, fetch as undiciFetch } from 'undici';

/**
 * Largest response we will read from someone else's server.
 *
 * A hostile endpoint that streams forever would otherwise consume memory until
 * the process dies — a cheap denial of service that needs no vulnerability at
 * all, only a webhook URL.
 */
export const MAX_OUTBOUND_RESPONSE_BYTES = 1_048_576; // 1 MiB

/** Default and ceiling for a delivery attempt. */
export const DEFAULT_OUTBOUND_TIMEOUT_MS = 8_000;
export const MAX_OUTBOUND_TIMEOUT_MS = 30_000;

/**
 * Is this IPv4 address one we must never connect to?
 *
 * Deliberately an allowlist-by-exclusion of every range that is not publicly
 * routable, rather than a blocklist of the two or three famous ones. Addresses
 * reachable from a container that are not "private" in the RFC1918 sense —
 * carrier-grade NAT, link-local, benchmarking, documentation — are just as
 * useful to an attacker probing for an internal service.
 */
export function isPublicIpv4(address: string): boolean {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4) return false;
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;

  const [a, b, c] = octets;
  if (a === 0) return false; // "this network"
  if (a === 10) return false; // private
  if (a === 127) return false; // loopback
  if (a === 169 && b === 254) return false; // link-local — cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0) return false; // IETF protocol assignments
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay anycast
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/**
 * Is this IPv6 address one we must never connect to?
 *
 * The important case is IPv4-mapped (`::ffff:127.0.0.1`): a socket to it reaches
 * IPv4 loopback, so an IPv6-unaware check that only asks "does this contain a
 * colon" waves it straight through.
 */
export function isPublicIpv6(address: string): boolean {
  const addr = address.toLowerCase().split('%')[0]; // strip zone id

  // IPv4-mapped and IPv4-compatible forms: judge the embedded IPv4.
  const mapped = /^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
  if (mapped) return isPublicIpv4(mapped[1]);

  if (addr === '::' || addr === '::1') return false; // unspecified, loopback
  if (addr.startsWith('fe8') || addr.startsWith('fe9') || addr.startsWith('fea') || addr.startsWith('feb')) {
    return false; // link-local fe80::/10
  }
  if (addr.startsWith('fc') || addr.startsWith('fd')) return false; // unique local fc00::/7
  if (addr.startsWith('ff')) return false; // multicast
  if (addr.startsWith('64:ff9b')) return false; // NAT64 — can reach IPv4
  if (addr.startsWith('2001:db8')) return false; // documentation
  return true;
}

/** Publicly routable, whether the address is IPv4 or IPv6. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

/**
 * A hostname that could plausibly be public infrastructure.
 *
 * This does NOT prove the host is public — only DNS does that. It rejects the
 * shapes that are never legitimate here: IP literals in any encoding, single
 * labels that resolve inside a container network (`postgres`, `redis`,
 * `metadata`), and internal-use TLDs.
 */
export function isPlausiblePublicHostname(hostname: string): boolean {
  const normalized = String(hostname ?? '').toLowerCase().replace(/\.$/, ''); // trailing dot
  if (!normalized || normalized.length > 253) return false;
  // Any IP literal, including decimal/hex/octal forms and bracketed IPv6.
  if (isIP(normalized)) return false;
  if (normalized.startsWith('[') || normalized.endsWith(']')) return false;

  const labels = normalized.split('.');
  // A single-label name is a container/compose service name, not a public host.
  if (labels.length < 2) return false;
  if (!labels.every((label) => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    return false;
  }
  // Reserved and internal-use names. `internal` also catches the GCP metadata
  // name `metadata.google.internal`.
  if (/(^|\.)(localhost|local|internal|localdomain|home\.arpa|test|example|invalid)$/.test(normalized)) {
    return false;
  }
  return true;
}

/**
 * Validate a tenant-supplied URL. Throws `BadRequestException` with a reason a
 * tenant can act on.
 *
 * Synchronous and offline: it does not resolve anything. Resolution happens in
 * the dispatcher, where the answer is binding.
 */
export function assertSafeOutboundUrl(value: unknown, label = 'URL'): URL {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BadRequestException(`${label} is required`);
  }
  const raw = value.trim();
  if (raw.length > 2048) {
    throw new BadRequestException(`${label} is too long`);
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BadRequestException(`${label} must be a valid absolute URL`);
  }

  if (url.protocol !== 'https:') {
    // http:// is not "less secure but working", it is a plaintext credential
    // and payload leak on every retry. Anything else (file:, gopher:, ftp:) is
    // a protocol-confusion primitive.
    throw new BadRequestException(`${label} must use https`);
  }
  if (url.username || url.password) {
    throw new BadRequestException(`${label} must not contain credentials`);
  }
  if (url.port && url.port !== '443') {
    // An explicit port is how an attacker reaches 6379/5432/2375 through a
    // hostname that passes the name check.
    throw new BadRequestException(`${label} must use the default https port`);
  }
  if (!isPlausiblePublicHostname(url.hostname)) {
    throw new BadRequestException(
      `${label} must be a public hostname — IP addresses and internal names are not allowed`,
    );
  }
  return url;
}

/**
 * Resolve a hostname and require EVERY answer to be public.
 *
 * Not "at least one public": a hostname resolving to one public and one private
 * address is a rebinding attempt, and `fetch` may pick either.
 */
export async function assertResolvesPublic(hostname: string, label = 'URL'): Promise<void> {
  let records: Array<{ address: string; family: number }>;
  try {
    records = await dnsLookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new BadRequestException(`${label} hostname did not resolve`);
  }
  if (!records.length) {
    throw new BadRequestException(`${label} hostname did not resolve`);
  }
  if (records.some((record) => !isPublicAddress(record.address))) {
    throw new BadRequestException(`${label} must not resolve to a private or reserved address`);
  }
}

/**
 * An undici agent whose DNS lookup refuses to return a private address.
 *
 * This is the part that actually closes DNS rebinding: the check runs against
 * the address the socket is about to connect to, in the same resolution that
 * produces it. A check-then-fetch cannot do that.
 *
 * Keep one instance per caller and close it on module destroy; a new agent per
 * request leaks sockets.
 */
export function createOutboundDispatcher(options: { connections?: number } = {}): Agent {
  return new Agent({
    connections: options.connections ?? 4,
    pipelining: 1,
    connect: {
      lookup: (hostname: string, opts: any, callback?: any) => {
        const done = typeof opts === 'function' ? opts : callback;
        const lookupOptions = typeof opts === 'function' ? {} : opts ?? {};

        // An IP literal must never reach here (assertSafeOutboundUrl rejects
        // them), but a caller that skips that check must not get a free pass.
        if (isIP(hostname)) {
          return done(new Error('Outbound requests must use a public DNS hostname'));
        }

        dnsLookupCallback(hostname, { all: true, verbatim: true }, (error, addresses) => {
          if (error) return done(error);
          const list = (addresses ?? []) as Array<{ address: string; family: number }>;
          if (!list.length) return done(new Error('Hostname did not resolve'));
          const offending = list.find((entry) => !isPublicAddress(entry.address));
          if (offending) {
            return done(
              new Error(`Hostname resolved to a non-public address (${offending.address})`),
            );
          }
          if (lookupOptions.all) return done(null, list);
          return done(null, list[0].address, list[0].family);
        });
      },
    },
  });
}

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  dispatcher: Agent;
}

/**
 * `fetch` for a tenant-supplied destination.
 *
 * Refuses redirects (a 3xx is an attempt to move the request somewhere the URL
 * check never saw), bounds the timeout, and cancels a body that exceeds the size
 * ceiling.
 */
export async function safeOutboundFetch(
  url: string | URL,
  options: SafeFetchOptions,
): Promise<{ status: number; ok: boolean; text: string }> {
  const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS, MAX_OUTBOUND_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await undiciFetch(url as any, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      dispatcher: options.dispatcher,
      redirect: 'manual',
      signal: controller.signal,
    } as any);

    // Cancel rather than follow. The response body must still be drained, or the
    // socket is left holding the connection.
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error(`Outbound request was redirected (${response.status}) — refusing to follow`);
    }

    const declared = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(declared) && declared > MAX_OUTBOUND_RESPONSE_BYTES) {
      await response.body?.cancel();
      throw new Error('Outbound response exceeded the size limit');
    }

    // Read with a ceiling. A missing or lying Content-Length is exactly how a
    // hostile server streams forever.
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength;
      if (total > MAX_OUTBOUND_RESPONSE_BYTES) {
        await response.body?.cancel();
        throw new Error('Outbound response exceeded the size limit');
      }
      chunks.push(chunk);
    }

    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      text: Buffer.concat(chunks).toString('utf8'),
    };
  } finally {
    clearTimeout(timer);
  }
}
