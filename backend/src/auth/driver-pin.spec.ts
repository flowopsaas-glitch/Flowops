import { UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';

/**
 * Driver PIN login. The PIN has four to six digits, so the lockout is the only thing between a
 * caller and the PIN. These tests run the real counter against a stateful driver row.
 */

jest.mock('bcrypt', () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

const compare = bcrypt.compare as unknown as jest.Mock;
const COMPANY = 'co-1';
const PHONE = '+27 84 213 7942';
const GENERIC = 'Invalid phone number or PIN. If you are locked out or have no PIN, contact dispatch.';

function makeHarness(driverOver: Record<string, unknown> = {}) {
  const driver: any = {
    id: 'drv-1',
    companyId: COMPANY,
    phone: PHONE,
    name: 'Thabo',
    isActive: true,
    driverPin: 'stored-pin-hash',
    failedPinAttempts: 0,
    pinLockedUntil: null,
    status: 'AVAILABLE',
    company: { name: 'Acme', currency: 'ZAR' },
    ...driverOver,
  };

  const update = jest.fn(async ({ where, data, select }: any) => {
    expect(where.id).toBe(driver.id);
    // A database write takes time. The increment is applied when it lands, not when it is sent.
    await new Promise((r) => setImmediate(r));
    if (data.failedPinAttempts && typeof data.failedPinAttempts === 'object' && 'increment' in data.failedPinAttempts) {
      // Atomic increment on the stored row, as Prisma runs it.
      driver.failedPinAttempts = (driver.failedPinAttempts ?? 0) + data.failedPinAttempts.increment;
    } else {
      Object.assign(driver, data);
    }
    if (select) return { ...driver };
    return { ...driver };
  });

  // Honours the counter predicate on the lock write, as the database does.
  const updateMany = jest.fn(async ({ where, data }: any) => {
    await new Promise((r) => setImmediate(r));
    if (where.id !== driver.id) return { count: 0 };
    const gte = where.failedPinAttempts?.gte;
    if (gte !== undefined && (driver.failedPinAttempts ?? 0) < gte) return { count: 0 };
    Object.assign(driver, data);
    return { count: 1 };
  });

  const prisma: any = {
    driver: { findMany: jest.fn(async () => [driver]), update, updateMany },
    refreshToken: { create: jest.fn(async () => ({})) },
    driverRefreshToken: { create: jest.fn(async () => ({})) },
    withTenant: jest.fn(async (_c: string, fn: (tx: any) => unknown) => fn(prisma)),
    scoped: jest.fn(async (_c: string, _tx: unknown, fn: (db: any) => unknown) => fn(prisma)),
  };
  const jwt: any = { sign: jest.fn(() => 'signed.jwt') };
  const config: any = { get: jest.fn(() => 'x'.repeat(40)) };
  const service = new AuthService(prisma, jwt, config, {} as any, {} as any);
  return { service, driver, update, prisma };
}

const login = (service: AuthService, pin: string, phone = PHONE) =>
  service.driverLogin(phone, pin, { ip: '203.0.113.9', userAgent: 'test' });

describe('driver PIN login', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    compare.mockReset();
  });

  it('answers a wrong PIN and an unknown phone with the same message', async () => {
    const { service } = makeHarness();
    compare.mockResolvedValue(false);
    await expect(login(service, '0000')).rejects.toThrow(GENERIC);
    await expect(login(service, '0000', '+27 11 000 0000')).rejects.toThrow(GENERIC);
  });

  it('rejects a non-string PIN with the generic 401, and never hands it to bcrypt', async () => {
    const { service } = makeHarness();
    compare.mockResolvedValue(false);
    const nonString: any[] = [12345, ['1234'], { pin: '1234' }, null, undefined];
    for (const pin of nonString) {
      await expect(login(service, pin as any)).rejects.toThrow(GENERIC);
    }
    for (const call of compare.mock.calls) {
      expect(typeof call[0]).toBe('string');
    }
  });

  it('never reveals that a PIN has not been set', async () => {
    const { service } = makeHarness({ driverPin: null });
    compare.mockResolvedValue(false);
    await expect(login(service, '1234')).rejects.toThrow(GENERIC);
  });

  it('runs a bcrypt compare for an unknown phone, so timing does not reveal the phone', async () => {
    const { service } = makeHarness();
    compare.mockResolvedValue(false);
    await expect(login(service, '1234', '+27 11 000 0000')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(compare).toHaveBeenCalledTimes(1);
    // The dummy hash is cost 12, the same as a real driver PIN.
    expect(compare.mock.calls[0][1]).toMatch(/^\$2b\$12\$/);
  });

  it('counts each wrong PIN with one atomic increment', async () => {
    const { service, update, driver } = makeHarness();
    compare.mockResolvedValue(false);
    await expect(login(service, '0000')).rejects.toThrow(GENERIC);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { failedPinAttempts: { increment: 1 } } }),
    );
    expect(driver.failedPinAttempts).toBe(1);
    expect(driver.pinLockedUntil).toBeNull();
  });

  it('locks after five wrong PINs and does not reset the counter', async () => {
    const { service, driver } = makeHarness();
    compare.mockResolvedValue(false);
    for (let i = 0; i < 5; i++) await expect(login(service, '0000')).rejects.toThrow(GENERIC);
    expect(driver.failedPinAttempts).toBe(5);
    expect(driver.pinLockedUntil).toBeInstanceOf(Date);
    expect(driver.pinLockedUntil.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
  });

  it('refuses even the right PIN while locked, and does not count the refused guess', async () => {
    const { service, driver } = makeHarness({
      failedPinAttempts: 5,
      pinLockedUntil: new Date(Date.now() + 10 * 60_000),
    });
    compare.mockResolvedValue(true);
    await expect(login(service, '1234')).rejects.toThrow(GENERIC);
    expect(driver.failedPinAttempts).toBe(5);
  });

  it('re-locks on the first wrong guess after the lock expires, so guessing costs a full lock each time', async () => {
    const { service, driver } = makeHarness({
      failedPinAttempts: 5,
      pinLockedUntil: new Date(Date.now() - 60_000),
    });
    compare.mockResolvedValue(false);
    await expect(login(service, '0000')).rejects.toThrow(GENERIC);
    expect(driver.failedPinAttempts).toBe(6);
    expect(driver.pinLockedUntil.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
  });

  it('keeps every parallel wrong guess: the increments are not lost to a stale read', async () => {
    const { service, driver } = makeHarness();
    compare.mockResolvedValue(false);
    await Promise.allSettled(Array.from({ length: 8 }, () => login(service, '0000')));
    expect(driver.failedPinAttempts).toBe(8);
    expect(driver.pinLockedUntil).toBeInstanceOf(Date);
  });

  it('a correct PIN that lands between the fifth wrong guess and its lock does not leave the driver locked out', async () => {
    const h = makeHarness({ failedPinAttempts: 4 });
    const realUpdate = h.update.getMockImplementation() as any;
    // The fifth wrong guess's increment lands, then a correct PIN resets the counter and lock before the lock write.
    h.update.mockImplementationOnce(async (args: any) => {
      const out = await realUpdate(args);
      h.driver.failedPinAttempts = 0;
      h.driver.pinLockedUntil = null;
      return out;
    });
    compare.mockResolvedValue(false);
    await expect(login(h.service, '0000')).rejects.toThrow(GENERIC);

    expect(h.driver.pinLockedUntil).toBeNull();
    compare.mockResolvedValue(true);
    await expect(login(h.service, '1234')).resolves.toBeDefined();
  });

  it('a correct PIN clears the counter and the lock, and issues a session', async () => {
    const { service, driver } = makeHarness({ failedPinAttempts: 3 });
    compare.mockResolvedValue(true);
    const session: any = await login(service, '1234');
    expect(session.access_token).toBe('signed.jwt');
    expect(driver.failedPinAttempts).toBe(0);
    expect(driver.pinLockedUntil).toBeNull();
    expect(driver.activeSessionId).toEqual(expect.any(String));
  });
});
