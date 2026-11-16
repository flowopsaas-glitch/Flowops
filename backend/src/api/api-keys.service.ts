import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import * as crypto from 'crypto';

@Injectable()
export class ApiKeysService {
  constructor(private prisma: PrismaService) {}

  list(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.apiKey.findMany({
        where: { companyId },
        select: { id: true, name: true, prefix: true, lastUsedAt: true, revokedAt: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  /** Generates a key; the plaintext is returned ONCE and never stored. */
  async create(companyId: string, name: string) {
    const token = `fok_live_${crypto.randomBytes(24).toString('hex')}`;
    const keyHash = crypto.createHash('sha256').update(token).digest('hex');
    const prefix = token.slice(0, 16);
    // Scoped, not merely filtered. apiKey is a tenant table, and the row this
    // inserts is the credential that grants access to that tenant — a write
    // that missed the tenant context would be rejected outright by the
    // policy's WITH CHECK under Phase 2, which is the right answer to a
    // credential being created outside the tenant it belongs to.
    const record = await this.prisma.withTenant(companyId, (tx) =>
      tx.apiKey.create({
        data: { companyId, name: name || 'Default key', keyHash, prefix },
      }),
    );
    return { id: record.id, name: record.name, prefix, key: token };
  }

  async revoke(id: string, companyId: string) {
    // The ownership check and the revoke share ONE transaction, so the key
    // cannot be revoked by someone else after we have verified it is ours but
    // before we write. Read apart, the update is also unscoped — and it is the
    // one statement here that changes the credential's meaning.
    return this.prisma.withTenant(companyId, async (tx) => {
      const key = await tx.apiKey.findFirst({ where: { id, companyId } });
      if (!key) throw new NotFoundException('API key not found');
      await tx.apiKey.update({ where: { id }, data: { revokedAt: new Date() } });
      return { revoked: true };
    });
  }
}
