/**
 * The seam between the boot guard in `main.ts` and the seeder in `auth.service.ts`.
 *
 * `main.ts` refuses a weak or published `OWNER_SEED_PASSWORD` by calling
 * `config.set('OWNER_SEED_PASSWORD', '')`. That only works if the seeder reads
 * the ConfigService — the same object the guard wrote to — rather than
 * `process.env`, which the guard deliberately does not mutate.
 *
 * This matters more here than a normal "does it read config" test: if the seeder
 * ever switched to `process.env`, the guard would still log an error, the
 * operator would still believe the account was refused, and the platform owner
 * would still be created with `a`. The failure would be silent and the log line
 * would be a lie. So the assertion below is deliberately written with the weak
 * value present in `process.env` AND cleared in config: config must win.
 *
 * bcrypt is mocked because this sandbox has no native build (see
 * scripts/local-prisma-stub.mjs for the same constraint); the unhashed value is
 * irrelevant to what is being proven here.
 */
jest.mock('bcrypt', () => ({
  hash: jest.fn().mockResolvedValue('$2b$14$mocked-hash'),
  compare: jest.fn(),
  genSalt: jest.fn(),
}));

import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';

type Env = Record<string, string | undefined>;

function makeService(env: Env) {
  // Built without the constructor: this suite exercises `seedOwnerIfNeeded`
  // only, and dragging fourteen collaborators into a test about which object a
  // value is read from would obscure it. Only the fields that method touches
  // are populated.
  const service = Object.create(AuthService.prototype) as any;
  service.config = {
    get: (key: string, fallback?: unknown) => (key in env ? env[key] : fallback),
  };
  // `platform` is a getter over `platformPrisma ?? prisma` (see auth.service.ts),
  // so the fake is installed on the field the getter reads, not on `platform`.
  const platform = {
    ownerUser: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'owner-1' }),
    },
  };
  Object.defineProperty(service, 'platformPrisma', {
    value: platform,
    writable: true,
    configurable: true,
  });
  service.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { service, platform };
}

describe('seedOwnerIfNeeded — reads the config the boot guard writes', () => {
  const ORIGINAL_PW = process.env.OWNER_SEED_PASSWORD;
  const ORIGINAL_EMAIL = process.env.OWNER_SEED_EMAIL;

  afterEach(() => {
    if (ORIGINAL_PW === undefined) delete process.env.OWNER_SEED_PASSWORD;
    else process.env.OWNER_SEED_PASSWORD = ORIGINAL_PW;
    if (ORIGINAL_EMAIL === undefined) delete process.env.OWNER_SEED_EMAIL;
    else process.env.OWNER_SEED_EMAIL = ORIGINAL_EMAIL;
    jest.clearAllMocks();
  });

  it('seeds when config holds a real password', async () => {
    const { service, platform } = makeService({
      OWNER_SEED_EMAIL: 'owner@example.com',
      OWNER_SEED_PASSWORD: 'a-real-owner-password',
    });

    await service.seedOwnerIfNeeded();

    expect(bcrypt.hash).toHaveBeenCalledWith('a-real-owner-password', expect.any(Number));
    expect(platform.ownerUser.create).toHaveBeenCalledWith({
      data: {
        email: 'owner@example.com',
        passwordHash: '$2b$14$mocked-hash',
        name: 'Platform Owner',
      },
    });
  });

  /**
   * The load-bearing one. `main.ts` clears config and leaves `process.env`
   * untouched; if the seeder fell back to the environment it would create the
   * account anyway.
   */
  it('seeds nothing when the guard cleared config, even though process.env still holds a weak value', async () => {
    // BOTH variables are set in the environment on purpose. An earlier version
    // of this test set only the password, so a seeder that read `process.env`
    // still returned early on the undefined EMAIL and the test passed against
    // the exact bug it was written to catch. Mutation testing found that; the
    // email below is what forces the password branch to be the deciding one.
    process.env.OWNER_SEED_EMAIL = 'owner@example.com';
    process.env.OWNER_SEED_PASSWORD = 'a';
    const { service, platform } = makeService({
      OWNER_SEED_EMAIL: 'owner@example.com',
      OWNER_SEED_PASSWORD: '',
    });

    await service.seedOwnerIfNeeded();

    expect(platform.ownerUser.create).not.toHaveBeenCalled();
    expect(bcrypt.hash).not.toHaveBeenCalled();
  });

  it('treats a missing email or password as "do not seed", not as an error', async () => {
    for (const env of [
      { OWNER_SEED_EMAIL: '', OWNER_SEED_PASSWORD: 'a-real-owner-password' },
      { OWNER_SEED_EMAIL: 'owner@example.com', OWNER_SEED_PASSWORD: '' },
      {},
    ]) {
      const { service, platform } = makeService(env as Env);
      await service.seedOwnerIfNeeded();
      expect(platform.ownerUser.create).not.toHaveBeenCalled();
    }
  });

  it('never rewrites an existing owner — which is why a weak seed must be refused, not warned', async () => {
    // The account is created once and never updated. An operator who seeds with
    // a weak password and then fixes the variable gets no new account and no
    // error; this early return is exactly that silent path.
    const { service, platform } = makeService({
      OWNER_SEED_EMAIL: 'owner@example.com',
      OWNER_SEED_PASSWORD: 'a-real-owner-password',
    });
    platform.ownerUser.findUnique.mockResolvedValue({ id: 'existing', email: 'owner@example.com' });

    await service.seedOwnerIfNeeded();

    expect(platform.ownerUser.create).not.toHaveBeenCalled();
  });

  it('looks the owner up by the configured email', async () => {
    const { service, platform } = makeService({
      OWNER_SEED_EMAIL: 'owner@example.com',
      OWNER_SEED_PASSWORD: 'a-real-owner-password',
    });
    await service.seedOwnerIfNeeded();
    expect(platform.ownerUser.findUnique).toHaveBeenCalledWith({
      where: { email: 'owner@example.com' },
    });
  });
});
