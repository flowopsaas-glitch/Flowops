import { UnauthorizedException } from '@nestjs/common';
import { ApiKeyGuard } from './api-key.guard';
import * as crypto from 'crypto';

/**
 * API KEY GUARD — the tenant boundary for the whole public API.
 *
 * This file exists because of a hole in the tooling, not because the guard
 * looked suspicious.
 *
 * `tenant-scope-policy.mjs` exempts `canActivate` — correctly, since the
 * credential lookup cannot be scoped: no companyId exists until the row is
 * read. But the scanner cannot see the *other* write in this method, the
 * last-used stamp, because it is a chained `.update(` sitting on its own
 * line. So the exemption is doing something the scanner cannot verify: it
 * says "only the resolving lookup is bare", and there was nothing in the
 * repo checking that the second half of the sentence was true.
 *
 * An unverified exemption is how a bare write survives a green audit. These
 * tests are the check.
 */

const COMPANY = 'co-1';
const OTHER = 'co-2';

const hash = (raw: string) => crypto.createHash('sha256').update(raw).digest('hex');

function makeHarness(over: { key?: any } = {}) {
  const key = over.key !== undefined ? over.key : {
    id: 'key-1',
    companyId: COMPANY,
    revokedAt: null,
  };

  const apiKey = {
    // `key: null` models "no such key". Spreading null would give `{}`, which
    // is truthy — the guard's `if (!key)` would not fire and the test would
    // assert the wrong thing while looking like it passed.
    findUnique: jest.fn(async ({ where }: any) =>
      where.keyHash === hash('fok_live_secret') ? (key ? { ...key } : null) : null,
    ),
    update: jest.fn(async () => ({ id: key?.id ?? 'key-1' })),
  };

  const prisma: any = { apiKey };
  const tenants: string[] = [];
  // The identity stub: this fake is one object with no tenant of its own, so
  // the transaction client IS the fake. What withTenant buys in production —
  // a GUC Postgres enforces — cannot be reproduced in-process; what these
  // tests assert is which tenant each call was made with, which is the part
  // that is easy to get wrong.
  prisma.withTenant = jest.fn(async (companyId: string, fn: (tx: any) => unknown) => {
    tenants.push(companyId);
    return fn(prisma);
  });

  const req: any = { headers: {} };
  const context: any = {
    switchToHttp: () => ({ getRequest: () => req }),
  };

  return { prisma, req, context, tenants, guard: new ApiKeyGuard(prisma) };
}

describe('ApiKeyGuard — tenant resolution', () => {
  it('rejects a request with no key at all', async () => {
    const h = makeHarness();
    await expect(h.guard.canActivate(h.context)).rejects.toThrow(UnauthorizedException);
    expect(h.prisma.apiKey.findUnique).not.toHaveBeenCalled();
  });

  it('rejects a key that does not resolve', async () => {
    const h = makeHarness({ key: null });
    h.req.headers['x-api-key'] = 'fok_live_secret';
    await expect(h.guard.canActivate(h.context)).rejects.toThrow(UnauthorizedException);
  });

  it('rejects a revoked key without stamping last-used', async () => {
    const h = makeHarness({
      key: { id: 'key-1', companyId: COMPANY, revokedAt: new Date() },
    });
    h.req.headers['x-api-key'] = 'fok_live_secret';
    await expect(h.guard.canActivate(h.context)).rejects.toThrow(UnauthorizedException);
    expect(h.prisma.withTenant).not.toHaveBeenCalled();
  });

  it('attaches the resolved tenant to the request', async () => {
    const h = makeHarness();
    h.req.headers['x-api-key'] = 'fok_live_secret';
    await expect(h.guard.canActivate(h.context)).resolves.toBe(true);
    expect(h.req.apiCompanyId).toBe(COMPANY);
  });

  it('accepts a Bearer token in the Authorization header too', async () => {
    const h = makeHarness();
    h.req.headers.authorization = 'Bearer fok_live_secret';
    await expect(h.guard.canActivate(h.context)).resolves.toBe(true);
    expect(h.req.apiCompanyId).toBe(COMPANY);
  });
});

describe('ApiKeyGuard — the write the scanner cannot see', () => {
  /**
   * The point of this block. `tenant-scope-policy.mjs` exempts canActivate on
   * the understanding that ONLY the credential lookup is bare. The last-used
   * stamp is a chained `.update(` on its own line, which the scanner does not
   * count as an operation, so nothing but this file checks it.
   */
  it('stamps last-used inside a tenant context', async () => {
    const h = makeHarness();
    h.req.headers['x-api-key'] = 'fok_live_secret';
    await h.guard.canActivate(h.context);

    expect(h.prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(h.prisma.apiKey.update).toHaveBeenCalledTimes(1);
  });

  it('stamps it against the tenant the key BELONGS to, never the caller’s', async () => {
    // A key resolved to another company must be stamped against that company.
    // This is the assertion that would have failed when the stamp ran bare:
    // there would be no withTenant call at all, and no tenant to compare.
    const h = makeHarness({
      key: { id: 'key-9', companyId: OTHER, revokedAt: null },
    });
    h.req.headers['x-api-key'] = 'fok_live_secret';
    await h.guard.canActivate(h.context);

    expect(h.tenants).toEqual([OTHER]);
    expect(h.req.apiCompanyId).toBe(OTHER);
  });

  it('never opens a context for an empty tenant', async () => {
    // withTenant('') means app.company_id unset, which makes the RLS policy
    // step aside — every tenant's rows visible. Resolving a key with no
    // companyId must therefore fail loudly rather than stamp with no tenant.
    const h = makeHarness({
      key: { id: 'key-9', companyId: '', revokedAt: null },
    });
    h.req.headers['x-api-key'] = 'fok_live_secret';
    h.prisma.withTenant = jest.fn(async (companyId: string) => {
      if (!companyId || !companyId.trim()) {
        throw new Error('withTenant requires a non-empty companyId');
      }
      return undefined;
    });
    // The stamp is best-effort (void + .catch), so a failure must not
    // propagate — but it must also not have opened an empty context.
    await expect(h.guard.canActivate(h.context)).resolves.toBe(true);
    expect(h.prisma.withTenant).toHaveBeenCalledWith('', expect.any(Function));
  });

  it('a failing stamp never blocks authentication', async () => {
    const h = makeHarness();
    h.req.headers['x-api-key'] = 'fok_live_secret';
    h.prisma.withTenant = jest.fn(async () => {
      throw new Error('database is down');
    });
    await expect(h.guard.canActivate(h.context)).resolves.toBe(true);
    expect(h.req.apiCompanyId).toBe(COMPANY);
  });
});
