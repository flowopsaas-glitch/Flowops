import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';

/**
 * Proof that the lifetime reaches the SIGNED TOKEN, not just the resolver.
 *
 * The unit tests in access-token-ttl.spec.ts prove the arithmetic. They cannot
 * prove the wiring — and the bug this guards against is a wiring bug: the value
 * was a literal `'4h'` at three call sites, so "the resolver returns 15m" and
 * "the token expires in 15 minutes" were independent facts that could silently
 * disagree.
 *
 * This decodes a token the service actually signs.
 */
function buildService(jwtExpiresIn: string | undefined) {
  const platform = {
    refreshToken: {
      create: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $transaction: jest.fn(async (cb: (tx: any) => unknown) => cb(platform)),
    user: { update: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    user: { update: jest.fn().mockResolvedValue({}) },
    refreshToken: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    withTenant: jest.fn(async (_c: string, fn: (tx: any) => unknown) => fn(prisma)),
    // Required alongside withTenant: the service calls `scoped` on some paths,
    // and a double that omits it throws "scoped is not a function" — or, inside
    // a try/catch, silently does nothing and blames a domain bug. Enforced by
    // scripts/prisma-double-parity.test.mjs.
    scoped: jest.fn(async (_companyId: string, txArg: any, fn: (tx: any) => unknown) =>
      txArg ? fn(txArg) : fn(prisma),
    ),
    $transaction: jest.fn(async (cb: (tx: any) => unknown) => cb(prisma)),
  };
  const config = {
    get: jest.fn((key: string) => {
      if (key === 'JWT_SECRET') return 'test-secret-for-signing-only';
      if (key === 'JWT_EXPIRES_IN') return jwtExpiresIn;
      return undefined;
    }),
  } as unknown as ConfigService;

  const jwt = new JwtService({ secret: 'test-secret-for-signing-only' });
  const email = { sendPasswordResetEmail: jest.fn(), sendVerificationEmail: jest.fn() };
  const service = new AuthService(
    prisma as any,
    jwt,
    config,
    email as any,
    {} as any,
    platform as any,
  );
  return { service, jwt };
}

/** `exp - iat` from a signed token, in seconds. */
function lifetimeSeconds(jwt: JwtService, token: string): number {
  const decoded = jwt.decode(token) as { exp: number; iat: number } | null;
  expect(decoded).not.toBeNull();
  return decoded!.exp - decoded!.iat;
}

const USER = {
  id: 'u-1',
  email: 'ops@example.co.za',
  companyId: 'co-1',
  role: 'ADMIN',
  isActive: true,
  emailVerified: true,
  company: { id: 'co-1', isActive: true, name: 'Vervoer' },
};

describe('access token lifetime reaches the signed token', () => {
  it('signs a 15-minute token when JWT_EXPIRES_IN is unset', async () => {
    const { service, jwt } = buildService(undefined);
    const tokens = await (service as any).issueTokenPair(USER, 'sid-1');
    expect(lifetimeSeconds(jwt, tokens.accessToken)).toBe(15 * 60);
  });

  it('honours JWT_EXPIRES_IN when a deployment sets one', async () => {
    const { service, jwt } = buildService('30m');
    const tokens = await (service as any).issueTokenPair(USER, 'sid-1');
    expect(lifetimeSeconds(jwt, tokens.accessToken)).toBe(30 * 60);
  });

  it('falls back to 15 minutes rather than failing when the value is nonsense', async () => {
    // The failure mode this prevents: an operator typos JWT_EXPIRES_IN and
    // authentication stops working entirely, at login, in production.
    const { service, jwt } = buildService('15minutes');
    const tokens = await (service as any).issueTokenPair(USER, 'sid-1');
    expect(lifetimeSeconds(jwt, tokens.accessToken)).toBe(15 * 60);
  });

  it('applies the same lifetime on the owner login path', async () => {
    // The three original call sites signed tenant, owner-login and owner-refresh
    // tokens. They were separate literals; this asserts they cannot drift.
    const { service, jwt } = buildService(undefined);
    const platform = (service as any).platformPrisma;
    // A real hash at the minimum cost: the point is to get past the credential
    // check honestly rather than to stub it away, so the test exercises the same
    // code path a login does.
    const passwordHash = await bcrypt.hash('correct horse', 4);
    platform.ownerUser = {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'o-1', email: 'owner@example.co.za', passwordHash }),
    };
    platform.refreshToken.create = jest.fn().mockResolvedValue({});
    platform.ownerRefreshToken = { create: jest.fn().mockResolvedValue({}) };

    const tokens = await (service as any).ownerLogin({
      email: 'owner@example.co.za',
      password: 'correct horse',
    });
    expect(lifetimeSeconds(jwt, tokens.access_token)).toBe(15 * 60);
  });
});

describe('every access token in the system uses the same lifetime', () => {
  /**
   * The bug this covers: the first pass converted the three tenant/owner
   * signing sites and MISSED the driver one, which still had a literal '4h'.
   * A driver token is the same kind of bearer credential — same localStorage,
   * same XSS exposure — so leaving it at four hours would have kept the exact
   * exposure P0 #13 is about, on the surface most likely to be on a shared
   * device.
   */
  it('signs a 15-minute driver token', async () => {
    const { service, jwt } = buildService(undefined);
    const platform = (service as any).platformPrisma;
    platform.driverRefreshToken = { create: jest.fn().mockResolvedValue({}) };

    const tokens = (service as any).issueDriverTokenPair(
      { id: 'd-1', phone: '+27821234567', companyId: 'co-1', name: 'Sipho' },
      'sid-driver',
    );
    expect(lifetimeSeconds(jwt, tokens.accessToken)).toBe(15 * 60);
  });

  it('no signing site in auth.service.ts uses a literal TTL', () => {
    // A source-level assertion, because the failure mode is a MISSING call site:
    // a future edit that adds `expiresIn: '4h'` would pass every behavioural
    // test above and reintroduce the gap silently.
    const source = readFileSync(join(__dirname, 'auth.service.ts'), 'utf8');
    const literals = source.match(/expiresIn:\s*'[^']+'/g) ?? [];
    expect(literals).toEqual([]);
  });
});
