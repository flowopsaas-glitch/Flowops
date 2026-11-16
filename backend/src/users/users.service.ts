import { Injectable, NotFoundException, ConflictException, ForbiddenException, BadRequestException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { v4 as uuid } from 'uuid';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BillingService } from '../billing/billing.service';

/** Minimal shape of the acting (authenticated) user passed from the controller. */
interface Actor { id?: string; role?: string }

/** All valid roles, for validating client-supplied role values. */
const VALID_ROLES: string[] = Object.values(UserRole);

@Injectable()
export class UsersService {
  constructor(private prisma: PrismaService, private billing: BillingService) {}

  /** Validate a client-supplied role string against the enum. */
  private assertValidRole(role: unknown): UserRole {
    const r = String(role).toUpperCase();
    if (!VALID_ROLES.includes(r)) {
      throw new BadRequestException(`Invalid role: ${role}`);
    }
    return r as UserRole;
  }

  async findByCompany(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.user.findMany({
        where: { companyId, isActive: true },
        select: {
          id: true, email: true, name: true, phone: true, role: true,
          permissions: true, isActive: true, emailVerified: true, createdAt: true,
        },
        orderBy: { name: 'asc' },
      }),
    );
  }

  async findOne(id: string, companyId: string) {
    const user = await this.prisma.withTenant(companyId, (tx) =>
      tx.user.findFirst({
        where: { id, companyId },
        include: { notificationPreference: true },
      }),
    );
    if (!user) throw new NotFoundException('User not found');
    // Strip every credential the row carries, not only the password hash:
    // `resetToken` is a working password-reset credential, `verifyToken` an
    // email-verification one, and `activeSessionId` names the live session.
    // AuthService.safeUser() - which shapes the /auth/me response - already
    // removed all four; this endpoint removed one.
    const { passwordHash, verifyToken, resetToken, activeSessionId, ...safe } = user;
    return safe;
  }

  async create(companyId: string, dto: any, _actor?: Actor) {
    await this.billing.assertCanCreate(companyId, 'user');
    if (!dto?.email) throw new BadRequestException('Email is required');
    // Validate the requested role (defaults to USER). Only ADMIN/COMPANY_ADMIN
    // reach this method (controller @Roles), so they may assign any valid role.
    const role = dto.role !== undefined ? this.assertValidRole(dto.role) : UserRole.USER;
    const passwordHash = await bcrypt.hash(dto.password ?? uuid(), 12);
    let user;
    try {
      user = await this.prisma.withTenant(companyId, (tx) =>
        tx.user.create({
          data: {
            email: String(dto.email).toLowerCase(),
            name: dto.name ?? String(dto.email).split('@')[0],
            phone: dto.phone ?? null,
            role,
            permissions: dto.permissions ?? undefined,
            passwordHash,
            companyId,
          },
        }),
      );
    } catch (e: any) {
      if (e?.code === 'P2002') {
        throw new ConflictException('A user with this email already exists in your company.');
      }
      throw e;
    }
    const { passwordHash: _, ...safe } = user;
    return safe;
  }

  async update(id: string, companyId: string, dto: any, actor?: Actor) {
    // TENANT SAFETY: the target user MUST belong to the caller's company.
    // Previously this updated by id ONLY, so a user in company A could edit
    // (and privilege-escalate) users in company B.
    // The ownership read and the write share ONE transaction.
    //
    // This is the endpoint the comment above describes as having been
    // cross-tenant writable, so it is worth being precise about what the
    // transaction buys. Two things: the read that proves the target is ours and
    // the write that changes it are one atomic step rather than two; and the
    // write runs with app.company_id set, so Postgres refuses it if the tenant
    // is ever wrong. The first stops a race, the second stops a class of bug
    // that no amount of careful reading guarantees against — which is the
    // whole argument for this layer.
    //
    // The payload is built BEFORE the transaction opens, not inside it.
    //
    // bcrypt at cost 12 is a few hundred milliseconds of synchronous CPU.
    // Doing that inside an open transaction would hold a pooled connection and
    // the row lock for the whole hash — starving every other tenant's request
    // of a connection for work that has nothing to do with the database. The
    // cost of hoisting it is that a request naming a user who does not exist
    // now pays for a hash it will throw away; that is one request's CPU versus
    // a shared connection held, so hoisting is the cheaper mistake. An earlier
    // version of this comment called the payload build free because it makes
    // no network calls, which was true and missed the point.
    //
    // Nothing below reads `target`, so hoisting it changes no behaviour.
    const data: any = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.phone !== undefined) data.phone = dto.phone;
    if (dto.permissions !== undefined) data.permissions = dto.permissions;
    if (dto.isActive !== undefined) data.isActive = Boolean(dto.isActive);
    if (dto.password) data.passwordHash = await bcrypt.hash(dto.password, 12);

    if (dto.role !== undefined) {
      const newRole = this.assertValidRole(dto.role);
      // Prevent self-lockout: an admin can't demote themselves out of an
      // admin role (which would strip their ability to manage users) in one
      // step.
      if (actor?.id && actor.id === id &&
          (actor.role === UserRole.ADMIN || actor.role === UserRole.COMPANY_ADMIN) &&
          newRole !== UserRole.ADMIN && newRole !== UserRole.COMPANY_ADMIN) {
        throw new ForbiddenException('You cannot remove your own administrator role.');
      }
      data.role = newRole;
    }

    return this.prisma.withTenant(companyId, async (tx) => {
      const target = await tx.user.findFirst({
        where: { id, companyId },
        select: { id: true },
      });
      if (!target) throw new NotFoundException('User not found');

      const user = await tx.user.update({ where: { id }, data });
      const { passwordHash: __, ...safe } = user;
      return safe;
    });
  }

  async remove(id: string, companyId: string, actor?: Actor) {
    // Prevent deactivating yourself (would lock the admin out of their own account).
    if (actor?.id && actor.id === id) {
      throw new ForbiddenException('You cannot deactivate your own account.');
    }
    // TENANT SAFETY: only deactivate a user within the caller's company
    // (was update by id only → cross-tenant deactivation).
    const result = await this.prisma.withTenant(companyId, (tx) =>
      tx.user.updateMany({
        where: { id, companyId },
        data: { isActive: false },
      }),
    );
    if (result.count === 0) throw new NotFoundException('User not found');
    return { message: 'User deactivated' };
  }
}
