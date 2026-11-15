import { CronLockService } from '../common/cron-lock/cron-lock.service';

/**
 * A `CronLockService` that never blocks — the job body runs immediately.
 *
 * Every service with a `@Cron` now takes `CronLockService` in its constructor,
 * so every spec that builds one by hand has to supply something. The obvious
 * shortcut is `{} as any`, which fails at the first cron that fires with
 * "this.cronLock.run is not a function" — a confusing error inside a test
 * that was not testing locking at all.
 *
 * Use this instead. It is deliberately not a mock: specs that care about
 * locking should assert on `run` being called, and specs that do not should
 * get the real behaviour, which is "run the job".
 */
export function cronLockStub(): CronLockService {
  return {
    run: async <T>(_name: string, _ttlMs: number, fn: () => Promise<T>): Promise<T | undefined> =>
      fn(),
  } as unknown as CronLockService;
}

/**
 * A `CronLockService` that never acquires — for asserting a job was skipped.
 */
export function cronLockAlwaysHeld(): CronLockService {
  return {
    run: async (): Promise<undefined> => undefined,
  } as unknown as CronLockService;
}
