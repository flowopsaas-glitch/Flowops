import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/**
 * Platform-scoped database connection (`PLATFORM_DATABASE_URL` → `flowops_platform`).
 *
 * WHY TWO ROLES EXIST
 *
 * `PrismaService` (`DATABASE_URL`) is intended for the strict application role
 * (`flowops_app`, `NOSUPERUSER NOBYPASSRLS`, `app.rls_strict = 'on'`). Under that
 * role, any query against a tenant-scoped table without `withTenant(companyId, ...)`
 * fails closed at the PostgreSQL policy layer.
 *
 * A bounded set of legitimate operations cannot open `withTenant` first because no
 * tenant is known yet or the job explicitly operates across tenants:
 *   - Pre-tenant identity resolution (login, API keys, SSO discovery, tracking/rating/
 *     invoice/booking/return tokens, device tokens, Paystack webhooks/callbacks)
 *   - Platform owner administration (`OwnerService`, `ObservabilityService`, `AlertingService`)
 *   - Cross-tenant queue/sweep discovery reads (outbox drain, rail slot/possession sweeps),
 *     which resolve candidate company IDs here and re-enter `PrismaService.withTenant`
 *     for every tenant write.
 *
 * `PlatformPrismaService` intentionally DOES NOT expose `withTenant` or `scoped`, so
 * TypeScript and static scanners keep the boundary unambiguous, and its usage outside
 * approved policy entries (`PLATFORM_SCOPE`, `METHOD_SCOPE`, `IDENTITY_FIELDS`) is
 * blocked by CI (`tenant-context:check`).
 *
 * `flowops_platform` carries neither `SUPERUSER` nor `BYPASSRLS`; its only difference
 * from `flowops_app` is `ALTER ROLE flowops_platform SET app.rls_strict = 'off'`, so
 * even on this connection, any transaction that sets `app.company_id` is still
 * isolated by PostgreSQL RLS.
 */
@Injectable()
export class PlatformPrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PlatformPrismaService.name);
  private readonly usingFallbackUrl: boolean;

  constructor() {
    const platformUrl = process.env.PLATFORM_DATABASE_URL?.trim();
    super({
      ...(platformUrl ? { datasourceUrl: platformUrl } : {}),
      log: [
        { emit: 'event', level: 'query' },
        { emit: 'stdout', level: 'error' },
        { emit: 'stdout', level: 'warn' },
      ],
    });
    this.usingFallbackUrl = !platformUrl;
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
    await this.verifyRolePosture();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /**
   * Verify that the platform connection does not accidentally inherit
   * `app.rls_strict = 'on'`. A silent strict-on platform connection would
   * cause login, outbox drain, payment callbacks, and public tracking links
   * to fail closed across the entire platform.
   */
  private async verifyRolePosture(): Promise<void> {
    let row:
      | {
          role?: string | null;
          is_superuser?: string | null;
          has_bypassrls?: string | null;
          rls_strict?: string | null;
        }
      | undefined;

    try {
      const rows = await this.$queryRawUnsafe<
        Array<{
          role?: string | null;
          is_superuser?: string | null;
          has_bypassrls?: string | null;
          rls_strict?: string | null;
        }>
      >(
        `SELECT current_user::text AS role,
                current_setting('is_superuser') AS is_superuser,
                (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user)::text AS has_bypassrls,
                COALESCE(NULLIF(current_setting('app.rls_strict', true), ''), 'off') AS rls_strict`,
      );
      row = rows?.[0];
    } catch (e) {
      this.logger.warn(
        `Could not determine platform DB role posture (${(e as Error)?.message ?? e}); ` +
          'continuing without failing startup.',
      );
      if (this.usingFallbackUrl) {
        this.logger.warn(
          'PLATFORM_DATABASE_URL is not set — PlatformPrismaService is sharing DATABASE_URL. ' +
            'Configure PLATFORM_DATABASE_URL=flowops_platform before enforcing app.rls_strict=on on DATABASE_URL.',
        );
      }
      return;
    }

    if (
      !row ||
      !['on', 'off'].includes(String(row.is_superuser)) ||
      !['true', 'false'].includes(String(row.has_bypassrls))
    ) {
      this.logger.warn(
        'Could not determine platform DB role posture (unexpected pg_roles result). ' +
          'See docs/RLS-PHASE2-READINESS-2026-11-12.md.',
      );
      return;
    }

    const rlsStrict = String(row.rls_strict ?? 'off').toLowerCase();
    const strictOn = ['on', 'true', '1'].includes(rlsStrict);
    const bypasses = row.is_superuser === 'on' || row.has_bypassrls === 'true';

    if (strictOn) {
      const role = row.role || '<unknown>';
      const msg = this.usingFallbackUrl
        ? `PLATFORM_DATABASE_URL is unset while DATABASE_URL runs as role "${role}" with app.rls_strict="${rlsStrict}". ` +
          'Pre-tenant login, webhooks, outbox drain, and public links will fail closed until ' +
          'PLATFORM_DATABASE_URL points at flowops_platform (app.rls_strict = off).'
        : `PLATFORM_DATABASE_URL role "${role}" has app.rls_strict="${rlsStrict}" — expected "off" for flowops_platform. ` +
          'Run backend/scripts/rls-roles.sql so flowops_platform keeps app.rls_strict = off.';
      this.logger.error(msg);
      throw new Error(msg);
    }

    if (this.usingFallbackUrl) {
      this.logger.warn(
        'PLATFORM_DATABASE_URL is not set — PlatformPrismaService is sharing DATABASE_URL. ' +
          'Configure PLATFORM_DATABASE_URL=flowops_platform (app.rls_strict = off) before enforcing ' +
          'app.rls_strict = on on DATABASE_URL.',
      );
      return;
    }

    if (bypasses) {
      this.logger.warn(
        `Platform DB role "${row.role ?? 'unknown'}" holds ${row.is_superuser === 'on' ? 'SUPERUSER' : 'BYPASSRLS'}. ` +
          'Use flowops_platform (NOSUPERUSER NOBYPASSRLS, app.rls_strict = off) from backend/scripts/rls-roles.sql.',
      );
      return;
    }

    this.logger.log(
      `Platform database connected (role="${row.role ?? 'flowops_platform'}", rls_strict=${rlsStrict}, no bypass)`,
    );
  }
}
