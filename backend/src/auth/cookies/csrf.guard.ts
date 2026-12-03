import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { verifyCsrf } from './csrf.util';
import { cookiesEnabled, resolveCookieMode } from './auth-cookie.policy';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';

/**
 * Rejects cookie-authenticated state-changing requests that do not carry a
 * matching `X-CSRF-Token`.
 *
 * WHY A GUARD AND NOT MIDDLEWARE
 * -----------------------------
 * Middleware runs before Nest has resolved the route, so it cannot see `@Public()`
 * and would have to re-implement the exemption list in a second place. A guard
 * can read the metadata the decorators already set, so the exemptions stay in
 * one list (csrf.util.ts) and cannot drift from the routes.
 *
 * WHY IT NO-OPS IN `off` MODE
 * --------------------------
 * With no cookies issued, no request is cookie-authenticated, so there is nothing
 * to protect — and enforcing it would break every existing header-based client
 * the moment the flag is added to an env file. The check activates with the
 * feature, not before it.
 *
 * Public routes are skipped for the same reason: login and the webhook endpoints
 * run before a session exists.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly logger = new Logger('CsrfGuard');

  constructor(
    private readonly reflector: Reflector,
    private readonly config: ConfigService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const mode = resolveCookieMode(this.config.get<string>('AUTH_COOKIE_MODE'));
    if (!cookiesEnabled(mode)) return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest();
    const verdict = verifyCsrf(req);
    if (verdict.ok) return true;
    const reason = (verdict as { reason?: string }).reason ?? 'invalid';

    // Log the reason, return a single message. The reason would tell a remote
    // caller which half of the check they failed, which is a hint worth nothing
    // to an attacker but noise in a bug report — so it goes to the log only.
    this.logger.warn(`CSRF rejected ${req?.method} ${req?.path}: ${reason}`);
    throw new ForbiddenException(
      'Request blocked: missing or invalid CSRF token. Reload the page and try again.',
    );
  }
}
