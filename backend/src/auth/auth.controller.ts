import {
  Controller, Post, Get, Body, Req, Res, HttpCode, HttpStatus, Query,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { RefreshDto } from './dto/refresh.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { AnyAuthenticated } from '../common/decorators/any-authenticated.decorator';
import { ConfigService } from '@nestjs/config';
import { Logger, UnauthorizedException } from '@nestjs/common';
import {
  bodyTokensEnabled,
  clearSessionCookies,
  cookieEnvironment,
  cookiesEnabled,
  resolveCookieMode,
  setOwnerSessionCookies,
  setSessionCookies,
} from './cookies/auth-cookie.policy';
import { ensureCsrfCookie, rotateCsrfCookie } from './cookies/csrf.util';
import { refreshTokenFromRequest, ownerRefreshTokenFromRequest } from './cookies/jwt-extractors';
import { accessTokenTtlMs, resolveAccessTokenTtl } from './access-token-ttl';

/**
 * Resolve the real client IP behind our proxy chain (Cloudflare -> nginx ->
 * Docker). Cloudflare's CF-Connecting-IP is the most reliable; then the first
 * entry of X-Forwarded-For; then Express's req.ip (trust-proxy resolved).
 */
function clientIp(req: any): string | undefined {
  const cf = req?.headers?.['cf-connecting-ip'];
  if (cf) return String(Array.isArray(cf) ? cf[0] : cf).trim();
  const xff = req?.headers?.['x-forwarded-for'];
  if (xff) return String(Array.isArray(xff) ? xff[0] : xff).split(',')[0].trim();
  return req?.ip;
}

/** Refresh tokens are issued with a 7-day life (auth.service.ts); match it. */
const REFRESH_COOKIE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Used only when the configured lifetime cannot be converted (finding 8).
 * Matches `DEFAULT_ACCESS_TOKEN_TTL`, so the fallback is the documented default
 * rather than a magic number.
 */
const FALLBACK_ACCESS_COOKIE_MS = 15 * 60 * 1000;

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly authService: AuthService,
    private readonly config: ConfigService,
  ) {}

  // ── Cookie plumbing ────────────────────────────────────────────────────
  //
  // Every token-issuing endpoint runs through `issueTenantSession` /
  // `issueOwnerSession` so the mode logic exists in exactly one place. Three
  // copies of "should I also set a cookie" is three chances for one of them to
  // forget — and the one that forgets still returns a perfectly good token, so
  // nothing looks broken until a browser tries to use it.

  private env() {
    return cookieEnvironment(this.config.get<string>('NODE_ENV'));
  }

  private mode() {
    return resolveCookieMode(this.config.get<string>('AUTH_COOKIE_MODE'));
  }

  /**
   * Cookie TTLs, derived from the token lifetimes they mirror.
   *
   * `accessTokenTtlMs` returns `null` rather than guessing. When it does, the
   * JWT's own lifetime is unknown, so the cookie is given an explicit, safe
   * value and the divergence is logged once — because a cookie that expires
   * before its token (or long after it) produces 401s that point nowhere near
   * the config.
   */
  private ttl() {
    const configured = resolveAccessTokenTtl(this.config.get<string>('JWT_EXPIRES_IN'));
    const accessMs = accessTokenTtlMs(configured);
    if (accessMs === null) {
      this.logger.warn(
        `AUTH_COOKIE_MODE is on but JWT_EXPIRES_IN="${configured}" has no computable ` +
          `millisecond equivalent; the access cookie will use ${FALLBACK_ACCESS_COOKIE_MS}ms.`,
      );
    }
    return {
      accessMs: accessMs ?? FALLBACK_ACCESS_COOKIE_MS,
      refreshMs: REFRESH_COOKIE_TTL_MS,
    };
  }

  /**
   * Return a tenant session, putting the tokens where the mode says.
   *
   * In `on` mode the body carries no token at all. That is the whole point: if
   * the body still carried it, the client could store it and the httpOnly
   * cookie would be decoration.
   */
  private issueTenantSession<T extends { access_token?: string; refresh_token?: string }>(
    res: any,
    req: any,
    payload: T,
  ): Omit<T, 'access_token' | 'refresh_token'> & { access_token?: string; refresh_token?: string; csrf_token?: string } {
    const mode = this.mode();
    if (!cookiesEnabled(mode)) return payload;

    const ttl = this.ttl();
    setSessionCookies(
      res,
      this.env(),
      { accessToken: payload.access_token as string, refreshToken: payload.refresh_token },
      ttl,
    );
    // The client needs something to echo in `X-CSRF-Token`. In `on` mode this is
    // the only token-shaped value in the response, and it is not a credential.
    //
    // A LOGIN always issues a fresh value: it is a new session, so it must not
    // inherit a CSRF token from whatever session this browser held before. An
    // ordinary response reuses the existing value instead, because rotating per
    // response races a second tab mid-request.
    const csrf = rotateCsrfCookie(res, this.env());

    if (bodyTokensEnabled(mode)) {
      return { ...payload, csrf_token: csrf };
    }
    const { access_token: _a, refresh_token: _r, ...rest } = payload;
    return { ...rest, csrf_token: csrf };
  }

  /** As above, for the platform-owner cookies. */
  private issueOwnerSession<T extends { access_token?: string; refresh_token?: string }>(
    res: any,
    req: any,
    payload: T,
  ): Omit<T, 'access_token' | 'refresh_token'> & { access_token?: string; refresh_token?: string; csrf_token?: string } {
    const mode = this.mode();
    if (!cookiesEnabled(mode)) return payload;

    const ttl = this.ttl();
    setOwnerSessionCookies(
      res,
      this.env(),
      { accessToken: payload.access_token as string, refreshToken: payload.refresh_token },
      ttl,
    );
    const csrf = ensureCsrfCookie(req, res, this.env());
    if (bodyTokensEnabled(mode)) {
      return { ...payload, csrf_token: csrf };
    }
    const { access_token: _a, refresh_token: _r, ...rest } = payload;
    return { ...rest, csrf_token: csrf };
  }

  /** POST /api/v1/auth/login  — tenant user login */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Tenant login' })
  async login(@Body() dto: LoginDto, @Req() req: any, @Res({ passthrough: true }) res: any) {
    const session = await this.authService.login(dto, {
      ip: clientIp(req),
      userAgent: req?.headers?.['user-agent'],
    });
    return this.issueTenantSession(res, req, session);
  }

  /** POST /api/v1/auth/register  — request a new tenant workspace */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('register')
  @ApiOperation({ summary: 'Request tenant workspace (creates ApprovalRequest)' })
  register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  /** GET /api/v1/auth/me  — get current user profile */
  @ApiBearerAuth()
  @AnyAuthenticated()
  @Get('me')
  @ApiOperation({ summary: 'Get current authenticated user' })
  me(@CurrentUser() user: any) {
    return this.authService.me(user.id, user.companyId);
  }

  /** POST /api/v1/auth/refresh  — rotate access + refresh tokens */
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate token pair using refresh token' })
  async refresh(
    @Body() dto: RefreshDto,
    @Req() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    // The refresh token may arrive in the body (existing clients) or in the
    // `flowops_rt` cookie (browsers, where it is httpOnly and path-scoped).
    const token = refreshTokenFromRequest(req, dto?.refreshToken);
    // No token in either place is an authentication failure, not a validation
    // failure: 401 says "present a credential", 400 would say "your request is
    // malformed" and send a client looking in the wrong place.
    if (!token) {
      throw new UnauthorizedException('Refresh token missing. Sign in again.');
    }
    const session = await this.authService.refresh({ ...dto, refreshToken: token });
    return this.issueTenantSession(res, req, session);
  }

  /** POST /api/v1/auth/logout */
  @ApiBearerAuth()
  @AnyAuthenticated()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Logout (revoke refresh tokens)' })
  async logout(
    @CurrentUser() user: any,
    @Body() body: { refreshToken?: string },
    @Req() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    const token = refreshTokenFromRequest(req, body?.refreshToken);
    const result = await this.authService.logout(user.id, token ?? undefined);
    // Clear unconditionally, even in `off` mode: a browser may still be holding
    // cookies from a previous deployment that ran with the flag on. Leaving them
    // behind would be a credential the user cannot see or remove.
    clearSessionCookies(res, this.env());
    return result;
  }

  /**
   * POST /api/v1/auth/driver-portal/login
   * Alias used by the compiled driver portal JS (was built against api.flowop.work).
   * After patching the bundle's base URL to localhost:3000 this path is called.
   */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('driver-portal/login')
  async driverPortalLogin(
    @Body() body: { phone: string; pin: string },
    @Req() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    const session = await this.authService.driverLogin(body.phone, body.pin, {
      ip: clientIp(req),
      userAgent: req?.headers?.['user-agent'],
    });
    return this.issueTenantSession(res, req, session);
  }

  /**
   * POST /api/v1/auth/driver-login  — driver portal login (phone + PIN).
   */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('driver-login')
  async driverLogin(
    @Body() dto: { phone: string; pin: string },
    @Req() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    const session = await this.authService.driverLogin(dto.phone, dto.pin, {
      ip: clientIp(req),
      userAgent: req?.headers?.['user-agent'],
    });
    return this.issueTenantSession(res, req, session);
  }

  /**
   * POST /api/v1/auth/owner-login  — platform owner login.
   * Response shape (same as tenant login):
   *   { access_token, refresh_token, user }
   * The TransformInterceptor wraps this in { data: ..., statusCode, message }
   * so the frontend reads: apiResponse.data.access_token
   */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('owner-login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Platform owner login' })
  async ownerLogin(@Body() dto: LoginDto, @Req() req: any, @Res({ passthrough: true }) res: any) {
    const session = await this.authService.ownerLogin(dto);
    return this.issueOwnerSession(res, req, session);
  }

  /** POST /api/v1/auth/owner-refresh */
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('owner-refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate owner token pair' })
  async ownerRefresh(
    @Body() dto: RefreshDto,
    @Req() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    const token = ownerRefreshTokenFromRequest(req, dto?.refreshToken);
    if (!token) {
      throw new UnauthorizedException('Owner refresh token missing. Sign in again.');
    }
    const session = await this.authService.ownerRefresh({
      ...dto,
      refreshToken: token,
    });
    return this.issueOwnerSession(res, req, session);
  }

  // ── Email verification ────────────────────────────────────────────────

  /**
   * GET /api/v1/auth/verify-email?token=xxx
   * Called by the link in the verification email.
   */
  @Public()
  @Get('verify-email')
  @ApiOperation({ summary: 'Verify email address via token link' })
  verifyEmail(@Query('token') token: string) {
    return this.authService.verifyEmail(token);
  }

  /**
   * POST /api/v1/auth/resend-verification
   * Resends the verification email to the authenticated user.
   */
  @ApiBearerAuth()
  @AnyAuthenticated()
  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resend email verification link' })
  resendVerification(@CurrentUser() user: any) {
    return this.authService.resendVerification(user.id, user.companyId);
  }

  // ── Password reset ────────────────────────────────────────────────────

  /**
   * POST /api/v1/auth/forgot-password
   * Sends a password-reset email. Always returns 200 (no user enumeration).
   */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request a password reset email' })
  forgotPassword(@Body() body: { email: string }) {
    return this.authService.forgotPassword(body.email);
  }

  /**
   * POST /api/v1/auth/reset-password
   * Resets the password using the token from the email.
   */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset password using token from email' })
  resetPassword(@Body() body: ResetPasswordDto) {
    return this.authService.resetPassword(body?.token, body?.password);
  }
}
