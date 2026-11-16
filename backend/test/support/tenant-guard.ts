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
 * passes the suite exactly as happily as a correctly scoped one. That is not a
 hypothetical: removing all eight scoping boundaries in `rail-tariff` once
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
}

/** Reads answer empty; writes are refused outright. */
const EMPTY_FOR: Record<string, unknown> = {
  count: 0,
  findMany: [],
  findFirst: null,
  findUnique: null,
  findFirstOrThrow: null,
  updateMany: { count: 0 },
  deleteMany: { count: 0 },
  delete: { count: 0 },
};

export function guardTables(
  models: Record<string, Record<string, any>>,
  only?: string[],
) {
  const ops: GuardedOp[] = [];
  const tenants: string[] = [];
  let activeTenant: string | null = null;

  const guarded: Record<string, Record<string, any>> = { ...models };
  for (const label of only ?? Object.keys(models)) {
    const model = models[label];
    if (!model) continue;
    const wrapped: Record<string, any> = { ...model };
    for (const [op, fn] of Object.entries(model)) {
      if (typeof fn !== 'function') continue;
      wrapped[op] = jest.fn(async (...args: any[]) => {
        const open = activeTenant !== null;
        ops.push({ table: label, op, inTenant: open, tenant: activeTenant });
        if (!open) {
          if (op in EMPTY_FOR) return EMPTY_FOR[op];
          throw new Error(
            `RLS: ${label}.${op} with no tenant context — app.company_id is unset, ` +
              `so the policy matches nothing. This is a missing withTenant boundary.`,
          );
        }
        return (fn as (...a: any[]) => unknown)(...args);
      });
    }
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

  return { prisma: { ...guarded, withTenant }, guarded, withTenant, tenants, ops, openTenant };
}
