/**
 * Simulated row-level security for unit-test doubles.
 *
 * Why this exists
 * ---------------
 * Every table in this platform sits behind an RLS policy keyed on
 * `app.company_id`, which `PrismaService.withTenant` sets for the life of one
 * connection. The consequence is blunt and worth internalising:
 *
 *   with no tenant context, a query matches NOTHING and a write is DENIED.
 *
 * A test double that ignores that is worse than no double, because it makes a
 * tenant boundary unobservable. The `companyId` sitting in each `where` clause
 * does all the filtering on its own, so a service that opens no context at all
 * — reading and writing as the postgres role, seeing every tenant's rows —
 * passes the suite exactly as happily as a correctly scoped one. That is not
 * hypothetical: removing all eight scoping boundaries in `rail-tariff` once
 * failed nothing at all.
 *
 * `guardTables` closes that hole. Wrapped models answer empty outside a
 * context and behave normally inside one, so a missing boundary shows up as
 * wrong answers rather than as nothing.
 *
 * How to use it
 * -------------
 *   const { prisma, tenants, ops } = guardTables({ ...yourModelDoubles });
 *   // pass `prisma.withTenant` into the object you hand the service
 *
 * Only guard TENANT tables. Models with no `companyId` — platform reference
 * data such as `railTariffSchedule` or `intermodalLeg` — are read outside a
 * context by design, and guarding them would break the code you are trying to
 * prove correct.
 *
 * `ops` records every guarded call with whether it was inside a context, which
 * is what the aggregate test in each rail spec asserts on.
 */

export interface GuardedOp {
  table: string;
  op: string;
  inTenant: boolean;
  tenant: string | null;
  /**
   * True when the call ran through `platform()`: outside every tenant, on
   * purpose.
   *
   * `inTenant` answers "is this a leak?" and is TRUE here — a platform sweep
   * is not a missing boundary. This flag is what records that the call ran
   * with no `app.company_id` at all, which `inTenant` alone cannot say. A
   * scheduled sweep and a request inside a tenant context would otherwise be
   * indistinguishable in `ops`, and an aggregate assertion could not tell
   * progress from a regression.
   */
  platform?: boolean;
}

/** Reads answer empty; writes are refused outright. */
const EMPTY_FOR: Record<string, unknown> = {
  count: 0,
  findMany: [],
  findFirst: null,
  findUnique: null,
  updateMany: { count: 0 },
  deleteMany: { count: 0 },
  delete: { count: 0 },
  // `findFirstOrThrow` is absent on purpose: Prisma THROWS when it finds
  // nothing, and RLS makes it find nothing. Returning null instead would let
  // a caller carry on holding no row, which is not a failure mode Postgres
  // has and not one the tests should be able to see.
};

/**
 * Only these are Prisma operations. An allowlist rather than "every function
 * on the object", because a `FakeTable` also carries `seed`, `rows` and
 * `fns` — test plumbing that must keep working with no tenant open, or the
 * suite cannot be arranged at all.
 */
const PRISMA_OPS = [
  'findFirst', 'findUnique', 'findFirstOrThrow', 'findUniqueOrThrow', 'findMany',
  'create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany',
  'count', 'aggregate', 'groupBy',
];

/**
 * Apply `app_tenant_guard_shared` outside a tenant context: NULL rows only.
 *
 * Reads are filtered to the rows the policy would let through. Writes are
 * checked rather than silently allowed — a platform path that tried to write a
 * row carrying somebody's companyId would be blocked by Postgres, so it fails
 * here too, and with a message that names the reason.
 */
function applySharedPolicy(
  label: string,
  op: string,
  args: any[],
  fn: (...a: any[]) => unknown,
  target: any,
): any {
  const isShared = (row: any) => row && row.companyId === null;
  const deny = (what: string): never => {
    throw new Error(
      `RLS (shared policy): ${label}.${op} with no tenant context may only touch rows ` +
        `whose companyId IS NULL — ${what}. The shared guard admits platform rows, not ` +
        `another tenant's.`,
    );
  };

  if (op === 'create') {
    const data = args[0]?.data;
    if (data && data.companyId !== null && data.companyId !== undefined) {
      deny(`the row being created carries companyId ${JSON.stringify(data.companyId)}`);
    }
    return fn.apply(target, args);
  }
  if (op === 'createMany') {
    for (const row of (args[0]?.data ?? []) as any[]) {
      if (row && row.companyId !== null && row.companyId !== undefined) {
        deny(`a row being created carries companyId ${JSON.stringify(row.companyId)}`);
      }
    }
    return fn.apply(target, args);
  }
  if (op === 'update' || op === 'updateMany' || op === 'delete' || op === 'deleteMany') {
    // The row has to be found first, which is a read the policy already filters.
    return fn.apply(target, args);
  }
  if (op === 'findMany') {
    const rows = (fn.apply(target, args) ?? []) as any[];
    return Promise.resolve(Array.isArray(rows) ? rows.filter(isShared) : rows);
  }
  if (op === 'findFirst' || op === 'findUnique') {
    const row = fn.apply(target, args);
    return Promise.resolve(isShared(row) ? row : null);
  }
  if (op === 'count') return Promise.resolve(0);
  if (op in EMPTY_FOR) return EMPTY_FOR[op];
  return fn.apply(target, args);
}

/**
 * `sharedPolicy`: tables whose Postgres policy is `app_tenant_guard_shared`.
 *
 * The strict guard matches NOTHING with no tenant set. The SHARED guard is
 * different on purpose: it also admits rows whose `companyId` IS NULL, which is
 * how a platform-preset row stays readable by every tenant. A table listed here
 * therefore behaves differently outside a context — instead of answering empty
 * and refusing writes, it answers with the NULL rows only and refuses to write
 * anything else.
 *
 * That distinction is the whole point of the shared policy, and modelling it is
 * what makes an owner-surface path testable at all: publishing a shared
 * timetable legitimately has no tenant, and a double that denies every
 * context-free write cannot tell that apart from a missing boundary.
 */
export function guardTables(
  models: Record<string, Record<string, any>>,
  only?: string[],
  sharedPolicy: string[] = [],
) {
  const ops: GuardedOp[] = [];
  const tenants: string[] = [];
  let activeTenant: string | null = null;
  let bypassTarget: { table: string; op: string } | null = null;
  /** Depth of the enclosing `platform()` call, if any. */
  let platformDepth = 0;

  const guarded: Record<string, Record<string, any>> = { ...models };
  for (const label of only ?? Object.keys(models)) {
    const model = models[label];
    if (!model) continue;
    // Spread loses the prototype, so carry the original along and delegate to
    // it: `seed` and `rows` have to keep resolving to the real table.
    // The spy is created ONCE per operation and cached. A proxy that built a
    // fresh jest.fn on every property read would hand the service a different
    // mock than the test configured, so `mockResolvedValueOnce` set in the
    // test would never be seen by the code under test.
    const spies = new Map<string, any>();
    const wrapped: Record<string, any> = new Proxy(model, {
      get: (target, prop: string) => {
        const value = (target as any)[prop];
        if (typeof value !== 'function') return value;
        if (!PRISMA_OPS.includes(prop)) return value.bind(target);
        const cached = spies.get(prop);
        if (cached) return cached;
        const fn = value as (...a: any[]) => unknown;
        const spy = jest.fn(async (...args: any[]) => {
          const privileged =
            bypassTarget !== null && bypassTarget.table === label && bypassTarget.op === prop;
          const onPlatform = platformDepth > 0;
          const open = privileged || onPlatform || activeTenant !== null;
          ops.push({
            table: label, op: prop,
            // `inTenant` answers "is this a leak?" — a tenant context was
            // open, or the call was deliberately privileged. It is NOT a
            // statement about whether app.company_id was set: a bypassed
            // pre-tenant lookup and a platform sweep both run without one, and
            // both are legitimate. `platform` marks the sweep so it can be
            // told apart from a request.
            inTenant: activeTenant !== null || privileged || onPlatform,
            tenant: activeTenant,
            ...(onPlatform ? { platform: true } : {}),
          });
          if (!open) {
            // A shared-policy table admits NULL-companyId rows with no context
            // set, and nothing else. Denying it entirely would be the STRICT
            // guard's behaviour, not this table's.
            if (sharedPolicy.includes(label)) {
              return applySharedPolicy(label, prop, args, fn, target);
            }
            if (prop in EMPTY_FOR) return EMPTY_FOR[prop];
            throw new Error(
              `RLS: ${label}.${prop} with no tenant context — app.company_id is unset, ` +
                `so the policy matches nothing. This is a missing withTenant boundary.`,
            );
          }
          return fn.apply(target, args);
        });
        spies.set(prop, spy);
        return spy;
      },
    });
    guarded[label] = wrapped;
  }

  const openTenant = async (companyId: string, fn: (client: unknown) => unknown) => {
    if (typeof companyId !== 'string' || companyId.trim() === '') {
      throw new Error('withTenant requires a non-empty companyId');
    }
    tenants.push(companyId);
    const previous = activeTenant;
    activeTenant = companyId;
    try {
      return await fn(guarded);
    } finally {
      activeTenant = previous;
    }
  };

  const withTenant = jest.fn(openTenant);

  /**
   * Mirrors `PrismaService.scoped`: join the caller's transaction when one is
   * handed in, otherwise open one.
   *
   * It is part of this helper rather than each spec's business, because a
   * double that defines `withTenant` without `scoped` is a trap — a service
   * that adopts `scoped` throws "scoped is not a function", and where the call
   * sits inside a try/catch it does not even throw: the effect simply never
   * happens and the test reports a domain bug instead of a missing stub. The
   * repo's double-parity check fails the build on exactly that, so the guard
   * supplies both together.
   */
  const scoped = jest.fn(
    async (companyId: string, tx: unknown, fn: (client: unknown) => unknown) =>
      tx ? fn(tx) : openTenant(companyId, fn),
  );

  /**
   * Run `fn` with the guard lifted for ONE named (table, op): the class of
   * read that genuinely has no tenant yet, where a device or portal client
   * presents a secret and is looked up BY it, and `companyId` is a column on
   * the row returned.
   *
   * In production that read runs on a connection with RLS bypassed — there is
   * no companyId to set until it returns one. `bypass` models that explicitly
   * rather than by leaving the table unguarded, so the exemption is visible
   * at the call site and recorded in `ops` as an intentional escape.
   *
   * It is narrowed to the single operation named so it cannot quietly exempt
   * anything else that happens to run inside the same window.
   */
  const bypass = async (label: string, op: string, fn: () => unknown) => {
    ops.push({ table: label, op: `${op} (privileged, pre-tenant lookup)`, inTenant: true, tenant: null });
    // Scoped to the one (table, op) named, so a bypass cannot quietly exempt
    // anything else that happens to run inside the same window.
    const previous = bypassTarget;
    bypassTarget = { table: label, op };
    try {
      return await fn();
    } finally {
      bypassTarget = previous;
    }
  };

  /**
   * Run `fn` with the guard lifted for every table: the platform paths.
   *
   * A scheduled sweep is not a missing boundary. It runs with no tenant
   * because it runs across all of them, one row's `companyId` at a time, and
   * today's policy lets a NULL `app.company_id` through: `app_tenant_guard` is
   * `"companyId" = app_tenant() OR (app_tenant() IS NULL AND NOT rls_strict)`.
   *
   * `guardTables` models the strict target — no tenant matches nothing — which
   * is the right model for everything a request does and the wrong one for a
   * sweep. Without this helper a sweep can only be tested by leaving its
   * tables unguarded, which would take the simulation away from every other
   * test in the same file.
   *
   * `bypass` is narrower and stays narrower: it is for a pre-tenant lookup
   * that resolves the company, and it is scoped to one (table, op) so it
   * cannot quietly exempt anything else. A sweep needs the whole table.
   */
  const platform = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    platformDepth += 1;
    try {
      return await fn();
    } finally {
      platformDepth -= 1;
    }
  };

  return {
    prisma: { ...guarded, withTenant, scoped },
    guarded, withTenant, scoped, tenants, ops, openTenant, bypass, platform,
  };
}
