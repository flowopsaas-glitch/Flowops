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
 * and left the other caller with nothing. Both callers now share this module;
 * there is exactly one implementation of "is this address safe to talk to".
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
 *
 * WHY THE ADDRESS CHECK IS A TABLE AND NOT A PARSER
 * ------------------------------------------------
 * The first version of this file decided "is this public?" with hand-written
 * prefix matching. It contained a real hole: `isIP()` — and so the real network
 * stack — also understands IPv4-mapped addresses written as hextets, and the
 * string prefix list did not. `::ffff:7f00:1` is `127.0.0.1`, and the check said
 * it was public. The dotted form `::ffff:127.0.0.1` was handled, which is
 * exactly why it looked covered.
 *
 * `net.BlockList` is Node's own type for this. It parses, it normalises
 * v4-mapped forms against the IPv4 rules, and it is maintained by people who do
 * this for a living. The ranges below are declared once; nothing downstream
 * re-interprets an address. If a new reserved range matters, it is one line in
 * one table rather than an edit to a chain of string comparisons.
 */

import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { lookup as dnsLookupCallback } from 'node:dns';
import { BadRequestException } from '@nestjs/common';
import { Agent, fetch as undiciFetch } from 'undici';

/**
 * Largest response we will read from someone else's server.
 *
 * Deliberately small. This is a webhook acknowledgement, not a data feed: the
 * ceiling exists so that a hostile server streaming forever cannot exhaust
 * memory — a denial of service that needs no vulnerability at all, only a
 * webhook URL. 256 KiB is far more than any legitimate `{"ok":true}`.
 */
export const DEFAULT_MAX_OUTBOUND_RESPONSE_BYTES = 262_144; // 256 KiB
export const MAX_OUTBOUND_RESPONSE_BYTES = 5_242_880; // hard ceiling, 5 MiB

/** Default and ceiling for a delivery attempt. */
export const DEFAULT_OUTBOUND_TIMEOUT_MS = 8_000;
export const MAX_OUTBOUND_TIMEOUT_MS = 30_000;

/**
 * Ceiling for a single DNS resolution.
 *
 * This is separate from the fetch timeout on purpose: an abort signal cannot
 * interrupt a resolver that is hung, because by then control is inside undici's
 * connect. A `lookup` that never calls back wedges the delivery and holds a
 * connection slot until the socket is reaped, and nothing records a failure.
 */
export const OUTBOUND_DNS_TIMEOUT_MS = 5_000;

/**
 * Every address family and range that is not publicly routable.
 *
 * Grouped by why they are excluded, because the grouping is the documentation.
 * A range reachable from inside a container that is not "private" in the RFC1918
 * sense — carrier-grade NAT, link-local, benchmarking, documentation — is just as
 * useful to an attacker probing for an internal service.
 */
const NON_PUBLIC_RANGES: ReadonlyArray<{
  address: string;
  prefix: number;
  family: 'ipv4' | 'ipv6';
  why: string;
}> = [
  // ── IPv4 ──────────────────────────────────────────────────────────────────
  { address: '0.0.0.0', prefix: 8, family: 'ipv4', why: '"this network"' },
  { address: '10.0.0.0', prefix: 8, family: 'ipv4', why: 'private' },
  { address: '100.64.0.0', prefix: 10, family: 'ipv4', why: 'carrier-grade NAT' },
  { address: '127.0.0.0', prefix: 8, family: 'ipv4', why: 'loopback' },
  { address: '169.254.0.0', prefix: 16, family: 'ipv4', why: 'link-local — cloud metadata' },
  { address: '172.16.0.0', prefix: 12, family: 'ipv4', why: 'private' },
  { address: '192.0.0.0', prefix: 24, family: 'ipv4', why: 'IETF protocol assignments' },
  { address: '192.0.2.0', prefix: 24, family: 'ipv4', why: 'TEST-NET-1' },
  { address: '192.88.99.0', prefix: 24, family: 'ipv4', why: '6to4 relay anycast' },
  { address: '192.168.0.0', prefix: 16, family: 'ipv4', why: 'private' },
  { address: '198.18.0.0', prefix: 15, family: 'ipv4', why: 'benchmarking' },
  { address: '198.51.100.0', prefix: 24, family: 'ipv4', why: 'TEST-NET-2' },
  { address: '203.0.113.0', prefix: 24, family: 'ipv4', why: 'TEST-NET-3' },
  { address: '224.0.0.0', prefix: 4, family: 'ipv4', why: 'multicast' },
  { address: '240.0.0.0', prefix: 4, family: 'ipv4', why: 'reserved (incl. broadcast)' },

  // ── IPv6 ──────────────────────────────────────────────────────────────────
  // `::/96` covers unspecified, loopback and the IPv4-compatible forms. IPv4-
  // *mapped* addresses (::ffff:0:0/96) are handled by BlockList itself, which
  // matches them against the IPv4 rules above — that normalisation is precisely
  // what the hand-written version got wrong.
  { address: '::', prefix: 96, family: 'ipv6', why: 'unspecified / loopback / v4-compatible' },
  { address: '64:ff9b::', prefix: 96, family: 'ipv6', why: 'NAT64 — reaches IPv4' },
  { address: '64:ff9b:1::', prefix: 48, family: 'ipv6', why: 'local-use NAT64' },
  { address: '100::', prefix: 64, family: 'ipv6', why: 'discard-only' },
  { address: '2001::', prefix: 32, family: 'ipv6', why: 'Teredo' },
  { address: '2001:db8::', prefix: 32, family: 'ipv6', why: 'documentation' },
  { address: '2002::', prefix: 16, family: 'ipv6', why: '6to4 — embeds an arbitrary IPv4' },
  { address: 'fc00::', prefix: 7, family: 'ipv6', why: 'unique local' },
  { address: 'fe80::', prefix: 10, family: 'ipv6', why: 'link-local' },
  { address: 'fec0::', prefix: 10, family: 'ipv6', why: 'site-local (deprecated, still routable)' },
  { address: 'ff00::', prefix: 8, family: 'ipv6', why: 'multicast' },
];

let blockList: BlockList | null = null;

function getBlockList(): BlockList {
  if (blockList) return blockList;
  const list = new BlockList();
  for (const { address, prefix, family } of NON_PUBLIC_RANGES) {
    list.addSubnet(address, prefix, family);
  }
  blockList = list;
  return list;
}

/** Why an address was refused, for the delivery log and for debugging. */
export function classifyAddress(address: string): 'public' | 'non-public' | 'invalid' {
  const family = isIP(address);
  if (family === 0) return 'invalid';
  const blocked = getBlockList().check(address, family === 4 ? 'ipv4' : 'ipv6');
  return blocked ? 'non-public' : 'public';
}

/**
 * If this is an IPv4-mapped IPv6 address, the IPv4 address it embeds.
 *
 * `BlockList.check` matches v4-mapped forms against the IPv4 rules by itself —
 * which is exactly why the address check needs no help from us. But the *reason*
 * lookup below walks the declared table, and no declared IPv6 range covers
 * `::ffff:7f00:1`, so without this the answer to "why was that blocked" would be
 * "reserved range": a true statement that tells an operator nothing.
 *
 * Both wire encodings are handled: dotted (`::ffff:127.0.0.1`) and hextet
 * (`::ffff:7f00:1`, `0:0:0:0:0:ffff:7f00:1`).
 */
export function embeddedIpv4(address: string): string | null {
  if (isIP(address) !== 6) return null;
  const addr = address.toLowerCase().split('%')[0];

  // Dotted tail: everything after the last colon is already the IPv4.
  const dotted = /^(?:0*:)*:?(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
  if (dotted) return dotted[1];

  if (!addr.includes(':')) return null;
  // Expand the shorthand into eight hextets.
  const [head, tail] = addr.includes('::') ? addr.split('::') : [addr, null];
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const groups =
    tail === null
      ? headGroups
      : [...headGroups, ...Array(8 - headGroups.length - tailGroups.length).fill('0'), ...tailGroups];
  if (groups.length !== 8) return null;
  // ::ffff:0:0/96 — five zero groups, then ffff.
  const mapped = groups.slice(0, 5).every((group) => group === '0' || group === '0000');
  if (!mapped || groups[5] !== 'ffff') return null;
  const high = parseInt(groups[6], 16);
  const low = parseInt(groups[7], 16);
  if (!Number.isFinite(high) || !Number.isFinite(low)) return null;
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/**
 * The range that blocked this address, or null.
 *
 * Exists so an operator can be told *why* without reading the table. A check
 * that only says "no" is a check somebody will eventually try to route around.
 */
export function blockedRangeFor(address: string): string | null {
  const family = isIP(address);
  if (family === 0) return null;
  if (!getBlockList().check(address, family === 4 ? 'ipv4' : 'ipv6')) return null;

  // Judge the embedded IPv4 of a v4-mapped address by the IPv4 rules, so the
  // reason names loopback or link-local rather than "reserved range".
  const embedded = embeddedIpv4(address);
  if (embedded) {
    const why = blockedRangeFor(embedded);
    return why ? `IPv4-mapped (${embedded}): ${why}` : 'IPv4-mapped address';
  }

  return (
    NON_PUBLIC_RANGES.find((range) => {
      if (range.family !== (family === 4 ? 'ipv4' : 'ipv6')) return false;
      const single = new BlockList();
      single.addSubnet(range.address, range.prefix, range.family);
      try {
        return single.check(address, range.family);
      } catch {
        return false;
      }
    })?.why ?? 'reserved range'
  );
}

/** Is this address publicly routable? IPv4 and IPv6, in every encoding. */
export function isPublicAddress(address: string): boolean {
  return classifyAddress(address) === 'public';
}

/**
 * A hostname that could plausibly be public infrastructure.
 *
 * This does NOT prove the host is public — only DNS does that. It rejects the
 * shapes that are never legitimate here: IP literals in any encoding (the URL
 * parser normalises `0x7f000001`, `2130706433`, `017700000001` and `127.1` all
 * to `127.0.0.1` before this sees them, and `isIP` catches the bracketed IPv6
 * forms), single labels that resolve inside a container network (`postgres`,
 * `redis`, `metadata`), and internal-use TLDs.
 */
export function isPlausiblePublicHostname(hostname: string): boolean {
  const normalized = String(hostname ?? '')
    .toLowerCase()
    .replace(/\.$/, ''); // trailing dot: fully-qualified form
  if (!normalized || normalized.length > 253) return false;
  // `isIP` on the bare form; the URL parser keeps IPv6 literals bracketed.
  if (isIP(normalized) || isIP(normalized.replace(/^\[|\]$/g, ''))) return false;
  if (normalized.includes('[') || normalized.includes(']')) return false;

  const labels = normalized.split('.');
  // A single-label name is a container/compose service name, not a public host.
  if (labels.length < 2) return false;
  if (!labels.every((label) => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    return false;
  }
  // Reserved and internal-use names. `internal` also catches the GCP metadata
  // name `metadata.google.internal`; `home.arpa` is RFC 8375.
  if (/(^|\.)(localhost|local|internal|localdomain|home\.arpa|test|example|invalid)$/.test(normalized)) {
    return false;
  }
  return true;
}

export interface SafeUrlOptions {
  /**
   * Permit a non-public destination.
   *
   * Only for the dispatcher's own `lookup`, which sees the *resolved* address
   * after this function has already approved the name. Without it, a developer
   * running the stack against a local webhook receiver would have every delivery
   * refused, and the escape hatch they would reach for instead is disabling the
   * guard — which then ships. Narrow, named, and never used at a call site that
   * takes input from a tenant.
   */
  allowPrivate?: boolean;
  /** Default port accepted for the scheme. */
  defaultPort?: string;
}

/**
 * Validate a tenant-supplied URL. Throws `BadRequestException` with a reason a
 * tenant can act on.
 *
 * Synchronous and offline: it does not resolve anything. Resolution happens in
 * the dispatcher, where the answer is binding.
 */
export function assertSafeOutboundUrl(
  value: unknown,
  label = 'URL',
  options: SafeUrlOptions = {},
): URL {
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
  const defaultPort = options.defaultPort ?? '443';
  if (url.port && url.port !== defaultPort) {
    // An explicit port is how an attacker reaches 6379/5432/2375 through a
    // hostname that passes the name check.
    throw new BadRequestException(`${label} must use the default https port`);
  }
  if (!isPlausiblePublicHostname(url.hostname)) {
    throw new BadRequestException(
      `${label} must be a public hostname — IP addresses and internal names are not allowed`,
    );
  }
  if (!options.allowPrivate && isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new BadRequestException(`${label} must not be an IP address`);
  }
  return url;
}

/**
 * Resolve a hostname and require EVERY answer to be public.
 *
 * Not "at least one public": a hostname resolving to one public and one private
 * address is a rebinding attempt, and `fetch` may pick either.
 *
 * This is a check-then-use primitive and therefore racy by construction; it is
 * useful for a clear early error, not as the enforcement point. The dispatcher's
 * `lookup` is the enforcement point.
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
  const offending = records.find((record) => !isPublicAddress(record.address));
  if (offending) {
    throw new BadRequestException(
      `${label} must not resolve to a private or reserved address (${offending.address})`,
    );
  }
}

/**
 * The validating DNS lookup used by every outbound dispatcher.
 *
 * Exported separately from the dispatcher because it — not the Agent — is the
 * thing that enforces the rule, and a control that cannot be called directly is
 * a control that cannot be tested. (The previous version buried it inside an
 * `Agent` constructor, where no test could reach it without opening a socket.)
 *
 * Bounded independently of the fetch timeout: an abort signal cannot interrupt a
 * resolver that is hung, because by then control is inside undici's connect.
 */
export function createValidatingLookup(options: { dnsTimeoutMs?: number } = {}) {
  const dnsTimeoutMs = options.dnsTimeoutMs ?? OUTBOUND_DNS_TIMEOUT_MS;

  return (hostname: string, opts: any, callback?: any): void => {
    const done = typeof opts === 'function' ? opts : callback;
    const lookupOptions = typeof opts === 'function' ? {} : opts ?? {};

    let settled = false;
    const finish = (...args: any[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(...(args as [any]));
    };

    const timer = setTimeout(
      () => finish(new Error('Outbound hostname resolution timed out')),
      dnsTimeoutMs,
    );
    if (typeof timer.unref === 'function') timer.unref();

    // An IP literal must never reach here (assertSafeOutboundUrl rejects them),
    // but a caller that skips that check must not get a free pass.
    if (isIP(hostname)) {
      return finish(new Error('Outbound requests must use a public DNS hostname'));
    }

    dnsLookupCallback(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) return finish(error);
      const list = (addresses ?? []) as Array<{ address: string; family: number }>;
      if (!list.length) return finish(new Error('Hostname did not resolve'));
      const offending = list.find((entry) => !isPublicAddress(entry.address));
      if (offending) {
        const why = blockedRangeFor(offending.address);
        return finish(
          new Error(
            `Hostname resolved to a non-public address (${offending.address}${why ? ` — ${why}` : ''})`,
          ),
        );
      }
      if (lookupOptions.all) return finish(null, list);
      return finish(null, list[0].address, list[0].family);
    });
  };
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
export function createOutboundDispatcher(
  options: { connections?: number; dnsTimeoutMs?: number } = {},
): Agent {
  return new Agent({
    connections: options.connections ?? 4,
    pipelining: 1,
    connect: { lookup: createValidatingLookup({ dnsTimeoutMs: options.dnsTimeoutMs }) },
  });
}

/**
 * An error whose message is safe to show a tenant.
 *
 * `safeOutboundFetch` throws these; the delivery path records `message` verbatim,
 * so anything thrown from here is by definition tenant-facing. `reason` is the
 * part the tenant can act on ("your endpoint redirected"), `detail` the part for
 * the operator.
 */
export class OutboundRequestError extends Error {
  constructor(
    message: string,
    readonly reason: 'redirected' | 'too_large' | 'blocked' | 'unreachable' | 'timeout',
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'OutboundRequestError';
  }
}

/**
 * Reduce an arbitrary error to the most useful single sentence.
 *
 * undici wraps everything: a blocked lookup, a refused connection and a TLS
 * failure all surface as `TypeError: fetch failed` with the real explanation in
 * `cause`, sometimes several levels deep. Writing `err.message` to the delivery
 * log therefore produces `fetch failed` — a string that helps nobody, repeated
 * on every retry, while the one message that named the problem is discarded.
 */
export function describeOutboundError(error: unknown): string {
  if (error instanceof OutboundRequestError) return error.message;

  const seen = new Set<unknown>();
  let current: any = error;
  let best = '';
  let depth = 0;
  while (current && depth < 5 && !seen.has(current)) {
    seen.add(current);
    const message = typeof current?.message === 'string' ? current.message : '';
    // Prefer the deepest message that says something specific; "fetch failed"
    // is a wrapper, not an explanation.
    if (message && message !== 'fetch failed' && !/^fetch failed$/i.test(message)) {
      best = message;
    }
    current = current.cause;
    depth += 1;
  }
  if (best) return best;

  const fallback = typeof (error as any)?.message === 'string' ? (error as any).message : '';
  return fallback || 'Outbound request failed';
}

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Caller-supplied abort signal, composed with the timeout. */
  signal?: AbortSignal;
  dispatcher: Agent;
}

export interface SafeFetchResult {
  status: number;
  ok: boolean;
  text: string;
  /** True when the body was truncated at the ceiling rather than fully read. */
  truncated: boolean;
}

/**
 * `fetch` for a tenant-supplied destination.
 *
 * Refuses redirects (a 3xx is an attempt to move the request somewhere the URL
 * check never saw), bounds the timeout, and truncates a body that exceeds the
 * ceiling — truncating rather than throwing, because a 4xx that comes with a
 * long HTML error page is still a delivery result the tenant needs to see.
 */
export async function safeOutboundFetch(
  url: string | URL,
  options: SafeFetchOptions,
): Promise<SafeFetchResult> {
  const timeoutMs = Math.min(
    options.timeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS,
    MAX_OUTBOUND_TIMEOUT_MS,
  );
  const ceiling = Math.min(
    options.maxResponseBytes ?? DEFAULT_MAX_OUTBOUND_RESPONSE_BYTES,
    MAX_OUTBOUND_RESPONSE_BYTES,
  );

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  // Compose with the caller's signal so a shutdown or a parent abort interrupts
  // the request instead of leaving it to run out the clock.
  const signal = options.signal
    ? (AbortSignal as any).any
      ? (AbortSignal as any).any([options.signal, timeoutController.signal])
      : timeoutController.signal
    : timeoutController.signal;

  try {
    const response = await undiciFetch(url as any, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      dispatcher: options.dispatcher,
      redirect: 'manual',
      signal,
    } as any);

    // Refuse to follow. The body must still be drained, or the socket is left
    // holding the connection. (Verified against a real 302: with
    // `redirect: 'manual'` undici does not re-issue the request, so the signed
    // body and the signature header never reach the redirect target.)
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new OutboundRequestError(
        `Endpoint responded with a redirect (${response.status}); redirects are not followed`,
        'redirected',
      );
    }

    const declared = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(declared) && declared > ceiling) {
      await response.body?.cancel();
      throw new OutboundRequestError(
        `Endpoint response exceeded the ${Math.floor(ceiling / 1024)} KiB limit`,
        'too_large',
      );
    }

    // Read with a ceiling. A missing or lying Content-Length is exactly how a
    // hostile server streams forever.
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    if (response.body) {
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        if (total + chunk.byteLength > ceiling) {
          chunks.push(chunk.subarray(0, ceiling - total));
          total = ceiling;
          truncated = true;
          // Stop reading, do not throw: the status is still a real result.
          await (response.body as any).cancel?.();
          break;
        }
        total += chunk.byteLength;
        chunks.push(chunk);
      }
    }

    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      text: Buffer.concat(chunks).toString('utf8'),
      truncated,
    };
  } catch (error) {
    // Normalise everything through one type so the caller can record a reason
    // a tenant can act on instead of "fetch failed".
    if (error instanceof OutboundRequestError) throw error;
    if (timeoutController.signal.aborted) {
      throw new OutboundRequestError(
        `Endpoint did not respond within ${Math.round(timeoutMs / 1000)}s`,
        'timeout',
        describeOutboundError(error),
      );
    }
    const detail = describeOutboundError(error);
    const blocked = /non-public address|must use a public DNS hostname|did not resolve/i.test(detail);
    throw new OutboundRequestError(
      blocked ? detail : `Endpoint could not be reached: ${detail}`,
      blocked ? 'blocked' : 'unreachable',
      detail,
    );
  } finally {
    clearTimeout(timer);
  }
}
