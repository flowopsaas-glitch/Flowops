/**
 * `withTenant` / `scoped` for a hand-written Prisma double.
 *
 * Most suites that need a bespoke Prisma object write a literal:
 *
 *     const prisma = { shipmentFile: { findFirst: jest.fn() } };
 *
 * That literal is a faithful double right up to the moment the service under
 * test enters a tenant context. Then it fails with
 * `this.prisma.withTenant is not a function` — and the failure says nothing
 * about the behaviour the test was written to pin, which is the worst place
 * for a double to break: it looks like a bug in the service.
 *
 * Worse, where the call sits in a try/catch that swallows by design (the
 * process-control audit trail does exactly this), the failure is INVISIBLE.
 * The test simply observes the effect never happening and reports it as a
 * domain bug. Two process-control tests did precisely that.
 *
 * So the two primitives are provided here rather than re-typed per suite, and
 * they keep the one behaviour that matters:
 *
 *   - an empty companyId throws, exactly as `PrismaService` and `FakePrisma`
 *     do. A double that accepted it would let a service that forgot the tenant
 *     pass. That guard is the reason this helper exists instead of a bare
 *     `fn(double)` arrow.
 *   - `scoped` reuses a caller's transaction when one is passed and opens one
 *     when it is not. Queuing a nested call behind a second transaction would
 *     make it serialise against itself and deadlock where the real client
 *     does not.
 *
 * The double is mutated and returned, so `jest.fn()` mocks installed on it are
 * the same objects the service ends up calling — a spy placed before this call
 * still records afterwards.
 *
 * Pass `tx` when the suite models the transaction as a separate object (the
 * usual shape when a test asserts on what happened *inside* the transaction);
 * the callback then receives that object instead of the double itself.
 */
export type TenantDouble = {
  withTenant: <T>(companyId: string, fn: (db: any) => Promise<T>) => Promise<T>;
  scoped: <T>(companyId: string, tx: any | undefined, fn: (db: any) => Promise<T>) => Promise<T>;
};

export function tenantAware<T extends object>(double: T, tx?: any): T & TenantDouble {
  const db = double as T & TenantDouble;

  db.withTenant = async <R>(companyId: string, fn: (d: any) => Promise<R>): Promise<R> => {
    if (typeof companyId !== 'string' || companyId.trim() === '') {
      throw new Error('withTenant requires a non-empty companyId');
    }
    return fn(tx ?? db);
  };

  db.scoped = async <R>(
    companyId: string,
    tx: any | undefined,
    fn: (d: any) => Promise<R>,
  ): Promise<R> => (tx ? fn(tx) : db.withTenant(companyId, fn));

  return db;
}
