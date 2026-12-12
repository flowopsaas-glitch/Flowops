import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import { BadRequestException, HttpException } from '@nestjs/common';
import {
  INVOICE_CODE_TTL_MS,
  INVOICE_MAX_CODE_REQUESTS,
  INVOICE_SESSION_TTL_MS,
  INVOICE_WINDOW_MS,
  InvoiceAccessService,
} from '../../src/customer-portal/invoice-access.service';

/**
 * The Lua scripts in InvoiceAccessService run inside Redis. The unit spec uses an
 * in-memory double, which cannot execute Lua, so this suite exercises the real
 * scripts: single use, the attempt lock, resend not resetting it, real TTLs and
 * tenant isolation. It needs a live Redis. CI's backend job sets REDIS_HOST, and the
 * suite is skipped when that is unset.
 */
const REDIS_HOST = process.env.REDIS_HOST;
const describeWithRedis = REDIS_HOST ? describe : describe.skip;

describeWithRedis('InvoiceAccessService against a real Redis (Lua executed by Redis)', () => {
  let redis: Redis;
  let service: InvoiceAccessService;
  let mailed: Array<{ to: string; text: string }>;
  let invoices: Array<{ companyId: string; clientEmail: string }>;
  let mailer: { send: jest.Mock; isConfigured: boolean };

  beforeAll(() => {
    redis = new Redis({
      host: REDIS_HOST,
      port: Number(process.env.REDIS_PORT ?? 6379),
      maxRetriesPerRequest: 1,
      lazyConnect: false,
    });
    mailed = [];
    invoices = [];
    const email = {
      send: jest.fn(async (params: { to: string; text: string }) => {
        mailed.push(params);
        return true;
      }),
      isConfigured: true,
    };
    mailer = email;
    const db: any = {
      invoice: {
        findMany: async ({ where, take }: any) =>
          invoices
            .filter(
              (inv) =>
                inv.companyId === where.companyId &&
                inv.clientEmail.toLowerCase() === String(where.clientEmail.equals).toLowerCase(),
            )
            .slice(0, take ?? undefined)
            .map((inv) => ({ clientEmail: inv.clientEmail })),
      },
    };
    const prisma: any = {
      withTenant: async (_companyId: string, fn: (tx: any) => Promise<any>) => fn(db),
      scoped: async (_companyId: string, _tx: unknown, fn: (tx: any) => Promise<any>) => fn(db),
    };
    const config: any = { get: (key: string) => (key === 'OTP_HMAC_SECRET' ? 'k'.repeat(40) : undefined) };
    service = new InvoiceAccessService(config, email as any, prisma, redis);
  });

  afterAll(async () => {
    await redis.quit();
  });

  /** A fresh tenant and email, with one invoice on file. Each test gets its own keys. */
  function account(companyId = `co-${randomUUID()}`, email = `client-${randomUUID().slice(0, 8)}@example.com`) {
    invoices.push({ companyId, clientEmail: email });
    return { companyId, email };
  }

  /** The most recently mailed code. The send is not awaited, so yield once first. */
  async function lastCode(): Promise<string> {
    await new Promise((resolve) => setImmediate(resolve));
    const match = mailed[mailed.length - 1].text.match(/is: (\d{6})\n/);
    if (!match) throw new Error('no code mailed');
    return match[1];
  }

  /** The Redis keys the service uses for this (tenant, email). */
  function keysFor(companyId: string, email: string) {
    return (service as any).keys(companyId, email) as { code: string; fails: string; sends: string };
  }

  /** Polls until a condition holds. Used where Redis round trips, not microtasks, set the timing. */
  async function until(condition: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('condition not met in time');
  }

  it('a correct code is accepted once, then refused', async () => {
    const { companyId, email } = account();

    await service.requestCode(companyId, email);
    const code = await lastCode();

    await expect(service.verifyCode(companyId, email, code)).resolves.toMatchObject({ verified: true });
    await expect(service.verifyCode(companyId, email, code)).rejects.toThrow(BadRequestException);
  });

  it('five wrong guesses lock the account, and a fresh code does not reset the lock', async () => {
    const { companyId, email } = account();

    await service.requestCode(companyId, email);
    const real = await lastCode();
    const wrong = real === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) {
      await service.verifyCode(companyId, email, wrong).catch(() => undefined);
    }

    await service.requestCode(companyId, email);
    const fresh = await lastCode();
    await expect(service.verifyCode(companyId, email, fresh)).rejects.toBeInstanceOf(HttpException);
    await expect(service.verifyCode(companyId, email, fresh)).rejects.toMatchObject({ status: 429 });
    expect(await redis.get(keysFor(companyId, email).fails)).toBe('5');
  });

  it('the code is stored as a hash with a ten-minute TTL, and the session is stored hashed with fifteen minutes', async () => {
    const { companyId, email } = account();

    await service.requestCode(companyId, email);
    const code = await lastCode();
    const { code: codeKey } = keysFor(companyId, email);

    const stored = await redis.get(codeKey);
    expect(stored).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{32}$/);
    expect(stored).not.toBe(code);
    const codeTtl = await redis.pttl(codeKey);
    expect(codeTtl).toBeGreaterThan(0);
    expect(codeTtl).toBeLessThanOrEqual(INVOICE_CODE_TTL_MS);

    const { sessionToken } = await service.verifyCode(companyId, email, code);
    const sessionKey = (service as any).sessionKey(sessionToken) as string;
    const sessionTtl = await redis.pttl(sessionKey);
    expect(sessionTtl).toBeGreaterThan(0);
    expect(sessionTtl).toBeLessThanOrEqual(INVOICE_SESSION_TTL_MS);
    expect(sessionKey).not.toContain(sessionToken);
    expect(await redis.get(sessionKey)).not.toContain(sessionToken);
  });

  it('a resend while a code is live keeps that code, sends nothing, and the code still works', async () => {
    const { companyId, email } = account();
    const { code: codeKey } = keysFor(companyId, email);

    await service.requestCode(companyId, email);
    const first = await lastCode();
    const storedBefore = await redis.get(codeKey);
    const sentBefore = mailed.length;

    await service.requestCode(companyId, email);
    await new Promise((resolve) => setImmediate(resolve));

    expect(mailed.length).toBe(sentBefore);
    expect(await redis.get(codeKey)).toBe(storedBefore);
    await expect(service.verifyCode(companyId, email, first)).resolves.toMatchObject({ verified: true });
  });

  it('a code that was never delivered is released, so the next request sends a fresh one', async () => {
    const { companyId, email } = account();
    const { code: codeKey } = keysFor(companyId, email);
    const original = mailed.length;
    const working = mailer.send;
    mailer.send = jest.fn(async () => {
      throw new Error('provider down');
    });

    try {
      await service.requestCode(companyId, email);
      // The release is two Redis round trips after the failed send, so wait for its outcome.
      await until(async () => (await redis.exists(codeKey)) === 0);
    } finally {
      mailer.send = working;
    }

    await service.requestCode(companyId, email);
    await until(() => mailed.length === original + 1);
  });

  it('a late release removes only the issuance it was given, in one atomic step', async () => {
    const { companyId, email } = account();
    const { code: codeKey } = keysFor(companyId, email);
    await service.requestCode(companyId, email);
    await until(async () => (await redis.get(codeKey)) !== null);
    const older = (await redis.get(codeKey)) as string;

    // A newer issuance takes the key before the older release runs.
    const newer = `${'a'.repeat(64)}.${'b'.repeat(32)}`;
    await redis.set(codeKey, newer, 'PX', INVOICE_CODE_TTL_MS);

    await (service as any).releaseUndelivered(codeKey, older);
    expect(await redis.get(codeKey)).toBe(newer);

    await (service as any).releaseUndelivered(codeKey, newer);
    expect(await redis.exists(codeKey)).toBe(0);
  });

  it('a guess with no live code is counted and answered as a wrong guess', async () => {
    const { companyId, email } = account();
    const { code: codeKey, fails: failsKey } = keysFor(companyId, email);
    await service.requestCode(companyId, email);
    await until(async () => (await redis.get(codeKey)) !== null);
    await redis.del(codeKey);

    await expect(service.verifyCode(companyId, email, '123456')).rejects.toThrow(
      'Incorrect or expired code. 4 attempts remaining.',
    );
    expect(await redis.get(failsKey)).toBe('1');
  });

  it('counts every request in the window, and only sends when no code is live', async () => {
    const { companyId, email } = account();
    const before = mailed.length;

    for (let i = 0; i < INVOICE_MAX_CODE_REQUESTS + 2; i += 1) {
      await service.requestCode(companyId, email);
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(mailed.length - before).toBe(1);

    const sends = keysFor(companyId, email).sends;
    expect(await redis.get(sends)).toBe(String(INVOICE_MAX_CODE_REQUESTS + 2));
    const ttl = await redis.pttl(sends);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(INVOICE_WINDOW_MS);
  });

  it('a code for one tenant does not open the same email at another tenant', async () => {
    const a = account();
    const b = account(`co-${randomUUID()}`, a.email);

    await service.requestCode(a.companyId, a.email);
    const code = await lastCode();

    await expect(service.verifyCode(b.companyId, b.email, code)).rejects.toThrow(BadRequestException);
    await expect(service.verifyCode(a.companyId, a.email, code)).resolves.toMatchObject({ verified: true });
  });
});
