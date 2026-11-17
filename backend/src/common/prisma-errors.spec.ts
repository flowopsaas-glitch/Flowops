import { isUniqueViolationOn } from './prisma-errors';

/**
 * Identifying WHICH unique constraint fired.
 *
 * The rest of the codebase identifies a unique violation by `code === 'P2002'`
 * alone, which is fine where a table has a single unique constraint worth
 * naming. It stops being fine on a table carrying a partial unique index: the
 * violation is then ambiguous, and calling a primary-key collision a
 * "duplicate" tells a caller that an operation succeeded when it did not.
 */
describe('isUniqueViolationOn', () => {
  /** Prisma hands over `meta.target` in more than one shape, by version and connector. */
  const shapes = {
    constraintName: 'order_sync_logs_integrationId_externalOrderId_success_key',
    fieldArray: ['integrationId', 'externalOrderId'],
    snakeColumns: ['integration_id', 'external_order_id'],
  };

  it('recognises the constraint-name shape', () => {
    const error = { code: 'P2002', meta: { target: shapes.constraintName } };
    expect(isUniqueViolationOn(error, ['integrationId', 'externalOrderId'])).toBe(true);
  });

  it('recognises the field-array shape', () => {
    const error = { code: 'P2002', meta: { target: shapes.fieldArray } };
    expect(isUniqueViolationOn(error, ['integrationId', 'externalOrderId'])).toBe(true);
  });

  it('recognises snake_case columns, because @map renames the field', () => {
    const error = { code: 'P2002', meta: { target: shapes.snakeColumns } };
    expect(isUniqueViolationOn(error, ['integrationId', 'externalOrderId'])).toBe(true);
  });

  it('says no when the violation is a different constraint', () => {
    // A primary-key collision on the same table. Reporting this as "duplicate
    // ingestion" would tell a webhook the order shipped when nothing was
    // written.
    const error = { code: 'P2002', meta: { target: 'order_sync_logs_pkey' } };
    expect(isUniqueViolationOn(error, ['integrationId', 'externalOrderId'])).toBe(false);
  });

  it('says no when only some of the fields are named', () => {
    // A hypothetical single-column constraint: not the composite one we asked
    // about, even though one of its columns matches.
    const error = { code: 'P2002', meta: { target: 'order_sync_logs_externalOrderId_idx' } };
    expect(isUniqueViolationOn(error, ['integrationId', 'externalOrderId'])).toBe(false);
  });

  it('says no when there is no target to read', () => {
    // Unknown shape: fall through to treating it as a failure, which is the
    // safe direction — a failure is visible, a phantom duplicate is not.
    expect(isUniqueViolationOn({ code: 'P2002' }, ['companyId'])).toBe(false);
    expect(isUniqueViolationOn({ code: 'P2002', meta: {} }, ['companyId'])).toBe(false);
  });

  it('says no for anything that is not a unique violation', () => {
    expect(isUniqueViolationOn(new Error('connection reset'), ['companyId'])).toBe(false);
    expect(isUniqueViolationOn(undefined, ['companyId'])).toBe(false);
    expect(isUniqueViolationOn({ code: 'P2003' }, ['companyId'])).toBe(false);
  });

  it('matches a single-column constraint too', () => {
    const error = { code: 'P2002', meta: { target: 'plan_upgrade_requests_companyId_pending_key' } };
    expect(isUniqueViolationOn(error, ['companyId'])).toBe(true);
  });
});
