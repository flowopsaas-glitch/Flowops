/**
 * Where passport looks for the access token.
 *
 * WHY NOT JUST `ExtractJwt.fromExtractors([cookie, header])`
 * ---------------------------------------------------------
 * Because "try one, then the other" has no rule for the case where both are
 * present and disagree, and that case is the interesting one:
 *
 *  - A browser holding a stale cookie after the owner impersonates a tenant, or
 *    after a logout in another tab, would send cookie A and header B. Which one
 *    wins decides whether the caller acts as the owner or the tenant.
 *  - Worse, a caller who *controls* the header could choose to be identified by
 *    whichever credential is more privileged.
 *
 * The rule here is explicit and testable: **the Authorization header wins when
 * it is present.** That preserves the behaviour every existing consumer already
 * relies on (API clients, the driver bundle, E2E, curl) and means adding cookies
 * cannot change what an existing request resolves to. The cookie is the fallback
 * for browsers that have one and send no header.
 *
 * WHY THE HEADER MAY NOT SIMPLY BE DELETED LATER
 * ---------------------------------------------
 * The documented plan is for the browser to stop sending the header in `dual`/
 * `on` mode. Until that ships and is verified, the header must keep working —
 * and even afterwards, non-browser clients have no cookie jar. The header path
 * is not legacy to be removed; it is the API path.
 */

import type { Request } from 'express';
import {
  ACCESS_COOKIE,
  OWNER_ACCESS_COOKIE,
  OWNER_REFRESH_COOKIE,
  REFRESH_COOKIE,
} from './auth-cookie.policy';

/** Strip the `Bearer ` prefix, case-insensitively, as passport-jwt does. */
function bearerFromHeader(req: Request): string | null {
  const header = req?.headers?.authorization;
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return null;
  const match = /^Bearer\s+(.+)$/i.exec(String(raw).trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

function cookieValue(req: Request, name: string): string | null {
  const value = (req as any)?.cookies?.[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * Tenant access token: header first, then `flowops_at`.
 *
 * Returns `null` rather than throwing when neither is present, so passport
 * produces its normal 401 instead of a 500.
 */
export function tenantJwtFromRequest(req: Request): string | null {
  const fromHeader = bearerFromHeader(req);
  if (fromHeader) return fromHeader;
  return cookieValue(req, ACCESS_COOKIE);
}

/**
 * Platform-owner access token: header first, then `flowops_owner_at`.
 *
 * The owner cookie is deliberately a different name. If the two shared one,
 * a tenant login would silently replace an owner session in the same browser,
 * and an owner could end up acting as whatever tenant they last impersonated —
 * with no error to show for it.
 */
export function ownerJwtFromRequest(req: Request): string | null {
  const fromHeader = bearerFromHeader(req);
  if (fromHeader) return fromHeader;
  return cookieValue(req, OWNER_ACCESS_COOKIE);
}

/**
 * The refresh token: body first, then the cookie.
 *
 * Body first, for the same reason as the access token — an existing client that
 * posts `{ refreshToken }` must get exactly the answer it gets today. The cookie
 * is the fallback for browsers, whose refresh token is `Path=/api/v1/auth` and
 * `HttpOnly` and therefore never visible to JavaScript.
 */
export function refreshTokenFromRequest(
  req: Request,
  bodyToken?: string | null,
): string | null {
  const fromBody = typeof bodyToken === 'string' && bodyToken.trim() !== '' ? bodyToken.trim() : null;
  if (fromBody) return fromBody;
  return cookieValue(req, REFRESH_COOKIE);
}

/** The platform-owner refresh token: body first, then the owner cookie. */
export function ownerRefreshTokenFromRequest(
  req: Request,
  bodyToken?: string | null,
): string | null {
  const fromBody = typeof bodyToken === 'string' && bodyToken.trim() !== '' ? bodyToken.trim() : null;
  if (fromBody) return fromBody;
  return cookieValue(req, OWNER_REFRESH_COOKIE);
}

/** Read a specific cookie without throwing on a missing cookie parser. */
export function readCookie(req: Request, name: string): string | null {
  return cookieValue(req, name);
}
