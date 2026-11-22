import 'reflect-metadata';
import { Global, Inject, Injectable, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { BillingService } from '../billing/billing.service';
import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { DataDockedProvider } from './datadocked.provider';
import { PortIntelController } from './port-intel.controller';
import { PortIntelModule } from './port-intel.module';
import { PortIntelPoller } from './port-intel.poller';
import { PortIntelService } from './port-intel.service';

/**
 * The module graph must RESOLVE, not merely typecheck.
 *
 * HOW THIS WAS FOUND
 * ------------------
 * Adding `@UseGuards(FeatureGuard)` to the controller quietly made `FeatureGuard`
 * a dependency of this module, and `FeatureGuard` injects `BillingService`. All
 * 104 unit tests passed, `tsc` passed, `eslint` passed — and the process would
 * have died at boot with "Nest can't resolve dependencies of the FeatureGuard".
 * Every existing test constructed its subject with `new`, so not one of them ever
 * asked the container whether the module can be built.
 *
 * Same failure class as a green test suite shipping a dead deployment: a verdict
 * standing in for a cause. This file is the countermeasure, and it is the only
 * test here that would have caught that bug.
 *
 * WHY THE COLLABORATORS ARE A FAKE *GLOBAL* MODULE
 * -----------------------------------------------
 * `BillingService` and `CronLockService` are provided by `@Global()` modules in
 * production, which is why `PortIntelModule` imports neither. Reproducing that
 * shape — rather than importing `BillingModule`/`CronLockModule` — is what makes
 * this test both fast and faithful:
 *
 *   - importing the real modules drags in Prisma and ioredis, which connect on
 *     construction (this suite hung for 15 minutes before that was understood);
 *   - stubbing the services with `overrideProvider` does NOT work, because Nest
 *     resolves `FeatureGuard`'s dependency against the module that *exports* it —
 *     an override with no provider behind it just moves the error.
 *
 * A `@Global()` test module is the real provider path, minus the sockets.
 */
/**
 * Stands in for `ForwardingModule`: a consumer that reaches the service ONLY
 * through `PortIntelModule`'s export list. `mod.get(X, { strict: false })`
 * searches the whole container and therefore resolves even when the provider was
 * never exported — a mutation test proved exactly that (dropping
 * `PortIntelService` from `exports` left every assertion green). A module that
 * INJECTS the service is the only way to test the export boundary.
 */
@Injectable()
class ForwardingLikeConsumer {
  constructor(@Inject(PortIntelService) readonly intel: PortIntelService) {}
}

@Module({ imports: [PortIntelModule], providers: [ForwardingLikeConsumer] })
class ConsumerModule {}

const features = { freightForwarding: true };
const fakeLock = { run: jest.fn(async (_n: string, _t: number, fn: () => Promise<unknown>) => fn()) };

@Global()
@Module({
  providers: [
    { provide: BillingService, useValue: { isFeatureEnabled: async (f: string) => features[f as keyof typeof features] ?? false } },
    { provide: CronLockService, useValue: fakeLock },
  ],
  exports: [BillingService, CronLockService],
})
class GlobalCollaborators {}

describe('PortIntelModule — it boots', () => {
  const boot = () =>
    Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), GlobalCollaborators, PortIntelModule],
    }).compile();

  afterEach(() => jest.clearAllMocks());

  it('resolves every provider and the controller', async () => {
    const mod = await boot();
    try {
      expect(mod.get(PortIntelService, { strict: false })).toBeInstanceOf(PortIntelService);
      expect(mod.get(DataDockedProvider, { strict: false })).toBeInstanceOf(DataDockedProvider);
      expect(mod.get(PortIntelController, { strict: false })).toBeInstanceOf(PortIntelController);
      // The poller is the provider that injects `CronLockService`, the @Global
      // dependency no other unit test in this directory ever asks for.
      expect(mod.get(PortIntelPoller, { strict: false })).toBeInstanceOf(PortIntelPoller);
    } finally {
      await mod.close();
    }
  });

  it('exports the service the forwarding module injects', async () => {
    // `ForwardingModule` imports this module and injects `PortIntelService` into
    // `VesselTrackingService`. Deleting the export breaks a DIFFERENT module from
    // the one that changed — the failure mode this assertion exists to catch.
    const mod = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), GlobalCollaborators, ConsumerModule],
    }).compile();
    try {
      const svc = mod.get(ForwardingLikeConsumer).intel;
      expect(svc).toBeInstanceOf(PortIntelService);
      expect(typeof svc.congestionForAll).toBe('function');
      expect(typeof svc.readCached).toBe('function');
    } finally {
      await mod.close();
    }
  });

  it('hands the controller the same singleton the rest of the app sees', async () => {
    // A controller that resolves but is wired to a SECOND instance of the service
    // would double the provider budget and split the cache — invisible to every
    // behavioural test, because each one constructs its own subject. Identity is
    // the only assertion that catches it.
    const mod = await boot();
    try {
      const exported = mod.get(PortIntelService);
      const controller = mod.get<{ svc: PortIntelService }>(PortIntelController, { strict: false });
      expect(controller.svc).toBe(exported);
    } finally {
      await mod.close();
    }
  });
});
