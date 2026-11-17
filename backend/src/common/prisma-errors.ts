/**
 * Reading Prisma's unique-violation errors.
 *
 * Everywhere else in this codebase a P2002 is identified by its code alone:
 *
 *     if (error?.code === 'P2002') { ... }
 *
 * That is fine when the table has exactly one unique constraint worth naming,
 * because any violation must be that one. It stops being fine the moment a
 * table carries a PARTIAL unique index alongside its primary key: a violation
 * is then ambiguous, and reporting "duplicate" for a primary-key collision
 * tells the caller that an operation succeeded when it did not.
 *
 * WHY THIS MATCHES ON THE TEXT OF `meta.target`
 *
 * Prisma does not promise one shape for `meta.target`. Depending on version
 * and connector it arrives as the constraint name
 * (`"order_sync_logs_integrationId_externalOrderId_success_key"`), as an array
 * of Prisma field names (`["integrationId", "externalOrderId"]`), or as
 * snake_case columns. So this does not parse it. It renders whatever it is to
 * a string and asks whether the fields we care about are named in it — which
 * holds for both common shapes and for either casing convention.
 *
 * WHEN IT CANNOT TELL, IT SAYS NO
 *
 * An unknown or missing target returns false, and the caller falls through to
 * treating the error as a failure. That is the safe direction: reporting a
 * duplicate that did not happen is worse than reporting a failure that did,
 * because the first loses the operation silently and the second is visible.
 */

/** True when `error` is a Prisma unique violation on a constraint naming every one of `fields`. */
export function isUniqueViolationOn(error: unknown, fields: readonly string[]): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code !== 'P2002') return false;

  const meta = (error as { meta?: unknown } | null)?.meta;
  const target = (meta as { target?: unknown } | null)?.target;
  if (target === undefined || target === null) return false;

  // Arrays give the fields directly; strings are constraint names. Both are
  // reduced to the same searchable text, and casing is folded so that
  // `externalOrderId` and `external_order_id` are treated alike.
  const haystack = Array.isArray(target)
    ? target.join(' ')
    : typeof target === 'string'
      ? target
      : JSON.stringify(target);
  const folded = haystack.toLowerCase();

  return fields.every((field) => {
    // Fold from the ORIGINAL spelling: lower-casing first would leave no
    // capital for the snake_case split to find, so `externalOrderId` would
    // only ever be searched for as `externalorderid`.
    const snake = field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
    const camel = field.toLowerCase();
    return folded.includes(camel) || folded.includes(snake);
  });
}
