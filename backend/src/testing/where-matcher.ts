/**
 * Helpers for hand-written Prisma doubles.
 *
 * A double that compares fields with `===` silently matches nothing when a
 * service sends an operator it does not understand, such as `status: { in: [...] }`.
 * A test then passes for the wrong reason. These helpers evaluate the subset of
 * `where`, `orderBy` and nested `select` that the fakes need, and THROW on any
 * operator they do not know, so an unsupported filter fails loudly.
 */

export type Row = Record<string, any>;

const OPERATORS = new Set(['in', 'not', 'some']);

function isOperatorObject(cond: unknown): cond is Row {
  return (
    !!cond &&
    typeof cond === 'object' &&
    !(cond instanceof Date) &&
    !Array.isArray(cond) &&
    Object.keys(cond as Row).some((k) => OPERATORS.has(k))
  );
}

/** True when `row` satisfies a Prisma-style `where`. */
export function matchesWhere(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue; // Prisma ignores undefined filters
    if (key === 'OR') {
      if (!(cond as Row[]).some((c) => matchesWhere(row, c))) return false;
      continue;
    }
    if (isOperatorObject(cond)) {
      for (const op of Object.keys(cond)) {
        if (op === 'some') {
          const list: Row[] = row[key] ?? [];
          if (!list.some((item) => matchesWhere(item, cond.some))) return false;
        } else if (op === 'in') {
          if (!(cond.in as unknown[]).includes(row[key])) return false;
        } else if (op === 'not') {
          if (row[key] === cond.not) return false;
        } else {
          throw new Error(`matchesWhere: unsupported operator "${op}" on "${key}"`);
        }
      }
    } else if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      // Nested relation filter, e.g. { manifest: { driverId } }.
      if (!matchesWhere(row[key] ?? {}, cond)) return false;
    } else if (row[key] !== cond) {
      return false;
    }
  }
  return true;
}

type OrderBy = Row | Row[] | undefined;

/** Applies a Prisma-style `orderBy` (one key per object; 'asc' or 'desc'). */
export function applyOrderBy<T extends Row>(rows: T[], orderBy: OrderBy): T[] {
  if (!orderBy) return [...rows];
  const keys = (Array.isArray(orderBy) ? orderBy : [orderBy]).flatMap((o) =>
    Object.entries(o).map(([field, dir]) => ({ field, dir: String(dir) })),
  );
  return [...rows].sort((a, b) => {
    for (const { field, dir } of keys) {
      const av = a[field] instanceof Date ? a[field].getTime() : a[field];
      const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
      if (av === bv) continue;
      const cmp = av < bv ? -1 : 1;
      return dir === 'desc' ? -cmp : cmp;
    }
    return 0;
  });
}

/**
 * Applies a nested `select` to a row. For a relation given with where, orderBy
 * or take, the relation's list is filtered, ordered and cut the same way the
 * database would. Other fields are returned as they are.
 */
export function applySelect<T extends Row>(row: T, select: Row | undefined): T {
  if (!select) return row;
  const out: Row = { ...row };
  for (const [key, spec] of Object.entries(select)) {
    if (!spec || typeof spec !== 'object' || !('where' in spec || 'orderBy' in spec || 'take' in spec)) continue;
    let list: Row[] = (row[key] ?? []).filter((item: Row) => matchesWhere(item, spec.where));
    list = applyOrderBy(list, spec.orderBy);
    if (typeof spec.take === 'number') list = list.slice(0, spec.take);
    out[key] = list;
  }
  return out as T;
}

/**
 * A fake for `tx.$queryRaw` that answers ONLY the waybill row lock the service
 * uses (`SELECT "id" FROM "waybills" ... FOR UPDATE`). It applies the same
 * tenant predicate as the real query, so a missing or foreign waybill returns
 * no rows. Any other SQL throws, so a new raw query cannot pass unnoticed.
 */
export function fakeWaybillLock(waybills: () => Row[], sink?: string[]) {
  return jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
    const sql = strings.join('?');
    if (!/FOR UPDATE/i.test(sql) || !/"waybills"/.test(sql)) {
      throw new Error(`fakeWaybillLock: unsupported SQL: ${sql.trim()}`);
    }
    sink?.push('waybill.lock');
    const [id, companyId] = values;
    return waybills()
      .filter((w) => w.id === id && w.companyId === companyId)
      .map((w) => ({ id: w.id }));
  });
}
