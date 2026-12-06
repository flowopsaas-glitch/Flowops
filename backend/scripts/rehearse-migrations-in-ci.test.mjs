import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  assertSafeAdminUrl,
  classifySeedResult,
  countApplicationRows,
  dropClone,
  quoteIdentifier,
  releasedBoundary,
  rehearsalUrl,
  inspectOutcome,
  resolveRevision,
} from './rehearse-migrations-in-ci.mjs';

describe('rehearsal database target is a distinct disposable database', () => {
  test('derives a separate rehearsal URL from a local disposable source', () => {
    const result = rehearsalUrl('postgresql://flowops_test:pw@localhost:5432/flowops_test');
    assert.equal(result.sourceDatabase, 'flowops_test');
    assert.equal(result.rehearsalDatabase, 'flowops_test_rehearsal');
    assert.equal(new URL(result.url).pathname, '/flowops_test_rehearsal');
    assert.notEqual(result.url, result.adminUrl);
  });

  test('refuses a source that is already the destructive target', () => {
    assert.throws(
      () => rehearsalUrl('postgresql://flowops_test:pw@localhost:5432/flowops_test_rehearsal'),
      /both source and disposable target/,
    );
  });

  test('refuses production-looking names and hosts before any database connection', () => {
    assert.throws(
      () => rehearsalUrl('postgresql://u:p@localhost:5432/flowops_prod_test'),
      /contains "prod"/,
    );
    assert.throws(
      () => rehearsalUrl('postgresql://u:p@prod-db.example.com:5432/flowops_test', { allowRemote: true }),
      /contains "prod"/,
    );
  });

  test('remote disposable sources require an explicit acknowledgement', () => {
    const url = 'postgresql://u:p@staging-db.example.com:5432/flowops_test';
    assert.throws(() => assertSafeAdminUrl(url), /--i-have-a-clone/);
    assert.equal(assertSafeAdminUrl(url, { allowRemote: true }).sourceDatabase, 'flowops_test');
  });

  test('only explicitly disposable source database suffixes are accepted', () => {
    assert.throws(
      () => rehearsalUrl('postgresql://u:p@localhost:5432/flowops'),
      /use a disposable database/,
    );
  });

  test('rejects names that would exceed PostgreSQL identifier length after suffixing', () => {
    const longName = `${'x'.repeat(53)}_test`;
    assert.throws(
      () => rehearsalUrl(`postgresql://u:p@localhost:5432/${longName}`),
      /rehearsal database name exceeds/,
    );
  });

  test('quotes SQL identifiers rather than interpolating executable syntax', () => {
    assert.equal(quoteIdentifier('a"b'), '"a""b"');
  });

  test('cleanup drops the rehearsal database and never recreates it', async () => {
    const queries = [];
    await dropClone(
      { query: async (sql) => queries.push(sql) },
      'flowops_test_rehearsal',
    );
    assert.deepEqual(queries, [
      'DROP DATABASE IF EXISTS "flowops_test_rehearsal" WITH (FORCE)',
    ]);
    assert.ok(queries.every((sql) => !/^CREATE DATABASE/i.test(sql)));
  });
});

describe('the released migration boundary is explicit and validated', () => {
  test('the first migration after the released baseline is under review', () => {
    assert.equal(
      releasedBoundary(['001_init', '002_release', '003_pending'], {
        lastReleasedMigration: '002_release',
      }),
      2,
    );
  });

  test('a missing or stale baseline fails closed', () => {
    assert.throws(() => releasedBoundary(['001_init'], null), /missing or has no/);
    assert.throws(
      () => releasedBoundary(['001_init'], { lastReleasedMigration: '002_release' }),
      /not in prisma\/migrations/,
    );
  });
});

describe('seed evidence excludes Prisma bookkeeping and rejects partial failures', () => {
  test('only application tables contribute to the measured row total', async () => {
    const queries = [];
    const client = {
      async query(sql) {
        queries.push(sql);
        if (sql.includes('information_schema.tables')) {
          return { rows: [{ table_name: 'users' }, { table_name: 'odd"table' }] };
        }
        if (sql.includes('public."users"')) return { rows: [{ n: '3' }] };
        if (sql.includes('public."odd""table"')) return { rows: [{ n: '2' }] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };

    assert.equal(await countApplicationRows(client), 5n);
    assert.match(queries[0], /table_name <> '_prisma_migrations'/);
    assert.deepEqual(queries.slice(1), [
      'SELECT count(*)::text AS n FROM public."users"',
      'SELECT count(*)::text AS n FROM public."odd""table"',
    ]);
    assert.ok(!queries.some((sql) => sql.includes('public."_prisma_migrations"')));
  });

  test('a successful seed needs at least one measured application row', () => {
    assert.equal(classifySeedResult({ seedSucceeded: true, rows: 9n }), 'seeded');
    assert.equal(classifySeedResult({ seedSucceeded: true, rows: 0n }), 'empty');
  });

  test('partial rows left by a failed seed are never accepted as evidence', () => {
    assert.equal(classifySeedResult({ seedSucceeded: false, rows: 9n }), 'seed-failed');
    assert.equal(classifySeedResult({ seedSucceeded: false, rows: 0n }), 'seed-failed');
  });

  test('an unmeasured count is distinct from an empty or successful seed', () => {
    assert.equal(classifySeedResult({ seedSucceeded: true, rows: null, measured: false }), 'unmeasured');
  });
});

test('the inspector is called with the URL in the environment, never on the command line, and every required flag', async () => {
  const { inspectArgs } = await import('./rehearse-migrations-in-ci.mjs');
  const { parseOptions } = await import('./migrate-rehearsal.mjs');
  const url = 'postgresql://inspector:synthetic-pw@localhost:5432/flowops_clone_rehearsal';
  const args = inspectArgs({
    url,
    rehearsalDatabase: 'flowops_clone_rehearsal',
    pendingFile: '/repo/backend/prisma/migrations/20261203120000_x/migration.sql',
    pendingSha256: 'a'.repeat(64),
    migrationsDir: '/repo/backend/prisma/migrations',
    baselinePath: '/repo/backend/prisma/rehearsal-baseline.json',
    reportPath: '/tmp/report.md.123.tmp',
    revision: 'b'.repeat(40),
  });

  assert.ok(!args.includes('--url'));
  assert.equal(args[args.indexOf('--baseline') + 1], '/repo/backend/prisma/rehearsal-baseline.json');
  assert.ok(!JSON.stringify(args).includes('synthetic-pw'));
  assert.equal(args[args.indexOf('--migrations-dir') + 1], '/repo/backend/prisma/migrations');
  assert.equal(args[args.indexOf('--expected-role') + 1], 'inspector');
  assert.equal(args[args.indexOf('--expected-host') + 1], 'localhost');

  // The real parser accepts exactly what the harness passes, given the same environment.
  const parsed = parseOptions(args.slice(1), { REHEARSAL_DATABASE_URL: url });
  assert.equal(parsed.mode, 'inspect');
  assert.equal(parsed.migrationsDir, '/repo/backend/prisma/migrations');
  assert.equal(parsed.target.database, 'flowops_clone_rehearsal');
});

describe('the revision under test (PR head, not the merge commit)', () => {
  const HEAD = 'a'.repeat(40);
  const MERGE = 'b'.repeat(40);
  const local = () => HEAD;

  test('REHEARSAL_REVISION wins, on a pull request and elsewhere', () => {
    assert.equal(resolveRevision({ REHEARSAL_REVISION: HEAD, GITHUB_SHA: MERGE, GITHUB_EVENT_NAME: 'pull_request' }, local), HEAD);
    assert.equal(resolveRevision({ REHEARSAL_REVISION: HEAD.toUpperCase() }, local), HEAD);
  });

  test('on a pull request, GITHUB_SHA (the merge commit) is refused, never used', () => {
    assert.throws(
      () => resolveRevision({ GITHUB_SHA: MERGE, GITHUB_EVENT_NAME: 'pull_request' }, local),
      /merge commit, not the reviewed head/,
    );
  });

  test('on a push, GITHUB_SHA is the pushed commit and is used', () => {
    assert.equal(resolveRevision({ GITHUB_SHA: MERGE, GITHUB_EVENT_NAME: 'push' }, local), MERGE);
  });

  test('locally, HEAD is used', () => {
    assert.equal(resolveRevision({}, local), HEAD);
  });

  test('a malformed value is an error, never a silent fallback', () => {
    assert.throws(() => resolveRevision({ REHEARSAL_REVISION: 'not-a-sha' }, local), /40-character/);
    assert.throws(() => resolveRevision({ GITHUB_SHA: 'short', GITHUB_EVENT_NAME: 'push' }, local), /40-character/);
    assert.throws(() => resolveRevision({}, () => ''), /full SHA/);
  });
});

describe('the gate on the inspector result', () => {
  const clean = { exitCode: 0, verdict: 'drift', findingCount: 0, valid: true };

  test('a drift report with no findings and a zero exit passes', () => {
    assert.deepEqual(inspectOutcome(clean), { exitCode: 0, messages: [] });
  });

  test('unknown is refused even with zero findings and a zero exit', () => {
    const outcome = inspectOutcome({ ...clean, verdict: 'unknown' });
    assert.equal(outcome.exitCode, 1);
    assert.equal(outcome.messages.length, 1);
    assert.match(outcome.messages[0], /could not verify this history/);
  });

  test('unknown keeps a non-zero inspector exit code', () => {
    assert.equal(inspectOutcome({ ...clean, exitCode: 2, verdict: 'unknown' }).exitCode, 2);
  });

  test('findings with a zero exit are a contradiction, and fail', () => {
    const outcome = inspectOutcome({ ...clean, findingCount: 2 });
    assert.equal(outcome.exitCode, 1);
    assert.match(outcome.messages[0], /2 blocking or unverifiable finding\(s\) but exited 0/);
  });

  test('an invalid report fails even with a zero exit', () => {
    const outcome = inspectOutcome({ ...clean, valid: false });
    assert.equal(outcome.exitCode, 1);
    assert.match(outcome.messages[0], /incomplete or unrecognized/);
  });

  test('a non-zero inspector exit is never turned into a pass', () => {
    assert.equal(inspectOutcome({ ...clean, exitCode: 3 }).exitCode, 3);
    assert.equal(inspectOutcome({ ...clean, exitCode: 1, findingCount: 1 }).exitCode, 1);
  });
});
