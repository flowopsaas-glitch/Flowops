import { PlatformPrismaService } from './platform-prisma.service';

function harness(
  queryImpl: (sql: string) => Promise<unknown>,
  opts: { usingFallbackUrl?: boolean } = {},
) {
  const messages: Array<{ level: string; text: string }> = [];
  const service = Object.create(PlatformPrismaService.prototype) as PlatformPrismaService;
  Object.defineProperty(service, 'logger', {
    value: {
      log: (t: string) => messages.push({ level: 'log', text: t }),
      warn: (t: string) => messages.push({ level: 'warn', text: t }),
      error: (t: string) => messages.push({ level: 'error', text: t }),
    },
  });
  Object.defineProperty(service, 'usingFallbackUrl', {
    value: opts.usingFallbackUrl ?? false,
  });
  Object.defineProperty(service, '$connect', { value: async () => undefined });
  Object.defineProperty(service, '$queryRawUnsafe', { value: queryImpl });
  return { service, messages };
}

const ROW = (
  over: Partial<{
    role: string;
    is_superuser: string;
    has_bypassrls: string;
    rls_strict: string;
  }> = {},
) => [
  {
    role: 'flowops_platform',
    is_superuser: 'off',
    has_bypassrls: 'false',
    rls_strict: 'off',
    ...over,
  },
];

describe('PlatformPrismaService', () => {
  it('logs cleanly with zero warnings for a strict=off, NOSUPERUSER, NOBYPASSRLS role', async () => {
    const { service, messages } = harness(async () => ROW(), { usingFallbackUrl: false });
    await service.onModuleInit();

    expect(messages.filter((m) => m.level === 'warn' || m.level === 'error')).toEqual([]);
    const log = messages.find((m) => m.level === 'log');
    expect(log).toBeDefined();
    expect(log!.text).toContain('flowops_platform');
    expect(log!.text).toContain('rls_strict=off');
  });

  it('refuses to boot if PLATFORM_DATABASE_URL is unset while DATABASE_URL runs with app.rls_strict=on', async () => {
    const { service, messages } = harness(
      async () => ROW({ role: 'flowops_app', rls_strict: 'on' }),
      { usingFallbackUrl: true },
    );

    await expect(service.onModuleInit()).rejects.toThrow(/PLATFORM_DATABASE_URL is unset.*app\.rls_strict="on"/);
    expect(messages.some((m) => m.level === 'error')).toBe(true);
  });

  it('refuses to boot if PLATFORM_DATABASE_URL points to a role with app.rls_strict=on', async () => {
    const { service, messages } = harness(
      async () => ROW({ role: 'flowops_app', rls_strict: 'on' }),
      { usingFallbackUrl: false },
    );

    await expect(service.onModuleInit()).rejects.toThrow(/expected "off" for flowops_platform/);
    expect(messages.some((m) => m.level === 'error')).toBe(true);
  });

  it('warns (without failing boot) when PLATFORM_DATABASE_URL is unset under non-strict Phase 1', async () => {
    const { service, messages } = harness(
      async () => ROW({ role: 'smoke_app', rls_strict: 'off' }),
      { usingFallbackUrl: true },
    );

    await expect(service.onModuleInit()).resolves.toBeUndefined();
    const warn = messages.find((m) => m.level === 'warn');
    expect(warn).toBeDefined();
    expect(warn!.text).toContain('PLATFORM_DATABASE_URL is not set');
  });

  it('warns when PLATFORM_DATABASE_URL uses a SUPERUSER or BYPASSRLS role', async () => {
    const { service, messages } = harness(
      async () => ROW({ role: 'postgres', is_superuser: 'on', has_bypassrls: 'true' }),
      { usingFallbackUrl: false },
    );

    await expect(service.onModuleInit()).resolves.toBeUndefined();
    const warn = messages.find((m) => m.level === 'warn');
    expect(warn).toBeDefined();
    expect(warn!.text).toContain('NOSUPERUSER NOBYPASSRLS');
  });

  it('does not crash startup if pg_roles probe cannot execute', async () => {
    const { service, messages } = harness(
      async () => {
        throw new Error('permission denied');
      },
      { usingFallbackUrl: true },
    );

    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(messages.filter((m) => m.level === 'warn').length).toBe(2);
  });

  it('warns without failing when pg_roles returns unexpected or empty rows', async () => {
    for (const rows of [[], ROW({ is_superuser: 'invalid' }), ROW({ has_bypassrls: 'invalid' })]) {
      const { service, messages } = harness(async () => rows, { usingFallbackUrl: false });
      await expect(service.onModuleInit()).resolves.toBeUndefined();
      expect(messages.some((m) => m.level === 'warn' && m.text.includes('unexpected pg_roles result'))).toBe(true);
    }
  });

  it.each(['ON', 'true', '1'])('rejects %s as an enabled app.rls_strict value', async (val) => {
    const { service } = harness(async () => ROW({ rls_strict: val }), { usingFallbackUrl: false });
    await expect(service.onModuleInit()).rejects.toThrow(/expected "off" for flowops_platform/);
  });

  it('warns specifically about BYPASSRLS vs SUPERUSER depending on which flag is set', async () => {
    const { service: s1, messages: m1 } = harness(
      async () => ROW({ role: 'custom_admin', is_superuser: 'off', has_bypassrls: 'true' }),
      { usingFallbackUrl: false },
    );
    await s1.onModuleInit();
    expect(m1.find((m) => m.level === 'warn')?.text).toContain('BYPASSRLS');

    const { service: s2, messages: m2 } = harness(
      async () => ROW({ role: 'postgres', is_superuser: 'on', has_bypassrls: 'false' }),
      { usingFallbackUrl: false },
    );
    await s2.onModuleInit();
    expect(m2.find((m) => m.level === 'warn')?.text).toContain('SUPERUSER');
  });

  it('tracks usingFallbackUrl from trimmed PLATFORM_DATABASE_URL and disconnects on destroy', async () => {
    const prevPlatform = process.env.PLATFORM_DATABASE_URL;
    const prevDb = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = 'postgresql://flowops:pw@localhost:5432/flowops';
      process.env.PLATFORM_DATABASE_URL = '   ';
      const fallbackSvc = new PlatformPrismaService();
      expect((fallbackSvc as any).usingFallbackUrl).toBe(true);

      process.env.PLATFORM_DATABASE_URL = '  postgresql://flowops_platform:pw@localhost:5432/flowops  ';
      const dedicatedSvc = new PlatformPrismaService();
      expect((dedicatedSvc as any).usingFallbackUrl).toBe(false);

      const disconnectSpy = jest.spyOn(dedicatedSvc, '$disconnect').mockResolvedValueOnce(undefined);
      await dedicatedSvc.onModuleDestroy();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (prevPlatform === undefined) delete process.env.PLATFORM_DATABASE_URL;
      else process.env.PLATFORM_DATABASE_URL = prevPlatform;
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
    }
  });

  it('does not expose withTenant or scoped (compiler + runtime boundary)', () => {
    const proto = PlatformPrismaService.prototype as unknown as Record<string, unknown>;
    expect(proto.withTenant).toBeUndefined();
    expect(proto.scoped).toBeUndefined();
  });
});
