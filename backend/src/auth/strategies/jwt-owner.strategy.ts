import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { PlatformPrismaService } from '../../prisma/platform-prisma.service';
import { OwnerJwtPayload } from '../types/jwt-payload';
import { requireJwtSecret } from './jwt-secret.util';
import { ownerJwtFromRequest } from '../cookies/jwt-extractors';

/** Validates bearer tokens on owner-only routes. */
@Injectable()
export class JwtOwnerStrategy extends PassportStrategy(Strategy, 'jwt-owner') {
  constructor(
    config: ConfigService,
    private platform: PlatformPrismaService,
  ) {
    super({
      // Header first, then the `flowops_owner_at` cookie. A separate cookie
      // name on purpose: sharing one between tenant and owner would let a tenant
      // login silently overwrite an owner session in the same browser.
      jwtFromRequest: (req: any) => ownerJwtFromRequest(req),
      ignoreExpiration: false,
      secretOrKey: requireJwtSecret(config),
    });
  }

  async validate(payload: OwnerJwtPayload) {
    if (payload.type !== 'owner') throw new UnauthorizedException();

    // Owner accounts are read on the platform connection, not the tenant-scoped
    // app role. Keeping them off the app role means a tenant-scoped connection
    // cannot read password hashes, and the app role needs no grant on owner_users.
    const owner = await this.platform.ownerUser.findUnique({
      where: { id: payload.sub },
    });

    if (!owner) throw new UnauthorizedException('Owner account not found');
    // The owner console's `req.user` must not carry the account's password
    // hash: any handler - or any error reporter that dumps the request - would
    // serve it. Owner login verifies the password against a row it reads from
    // Prisma itself, so nothing downstream needs the hash here.
    const { passwordHash, ...safeOwner } = owner;
    return safeOwner;
  }
}
