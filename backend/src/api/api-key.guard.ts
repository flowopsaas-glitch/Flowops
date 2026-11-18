import { CanActivate, ExecutionContext, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import * as crypto from 'crypto';

/**
 * Authenticates public-API requests via the `X-API-Key` header. The plaintext
 * key is never stored — we hash and look up. On success the resolved tenant is
 * attached to the request as `apiCompanyId`.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const raw = (req.headers['x-api-key'] || req.headers['authorization']?.replace(/^Bearer\s+/i, '')) as string;
    if (!raw) throw new UnauthorizedException('Missing API key');

    // RESOLVING THE TENANT — deliberately unscoped, and recorded as an
    // exemption in tenant-scope-policy.mjs. This is the credential lookup: the
    // presented key is hashed and matched, and no companyId exists until that
    // row is in hand. It is the same shape as auth.service.ts resolving a user
    // at login, and it cannot be scoped for the same reason. Note the scanner
    // cannot even see this file's write (a chained `.update(` on its own line
    // is invisible to it), so the exemption is asserted by a test instead.
    const keyHash = crypto.createHash('sha256').update(raw).digest('hex');
    const key = await this.platform.apiKey.findUnique({ where: { keyHash } });
    if (!key || key.revokedAt) throw new UnauthorizedException('Invalid or revoked API key');

    // Everything AFTER the credential resolves IS scoped — we know the tenant
    // now. Best-effort last-used stamp.
    void this.prisma
      .withTenant(key.companyId, (tx) =>
        tx.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }),
      )
      .catch(() => undefined);

    req.apiCompanyId = key.companyId;
    return true;
  }
}
