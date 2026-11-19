/**
 * The advisory lock that serialises a weighbridge hold decision, executed
 * against a real PostgreSQL (PGlite).
 *
 * WHY THIS FILE EXISTS
 *
 * `RailWeighbridgeService.recordReading` reads the readings of a consignment,
 * adds one, re-derives the hold from all of them, and writes the hold — in one
 * transaction. One transaction is necessary and not sufficient: at READ
 * COMMITTED two operators weighing two wagons of the same consignment can each
 * derive a hold from a set that excludes the other's, and the second then
 * blocks on the first's row lock and overwrites the hold with its own stale
 * decision once released. A wagon found 5 t over the limit gets cleared by a
 * clean reading of a different wagon that never saw it. `pg_advisory_xact_lock`
 * on the consignment closes that.
 *
 * WHAT IT PINS
 *
 * The unit suite can pin that the lock is REQUESTED — first, on the right key,
 * in the transaction-scoped form. It cannot pin that it WORKS, because two
 * transactions need two connections and a mock has one. What a lock does is a
 * property of the database, so it is asserted against the database:
 *
 *   - the statement the service issues is the statement that runs, lifted from
 *     the service's own source so the two cannot drift;
 *   - the lock is actually HELD while the transaction is open;
 *   - a different consignment takes a DIFFERENT lock, so two consignments never
 *     wait on each other;
 *   - re-locking the same consignment inside one transaction is idempotent;
 *   - COMMIT releases it and ROLLBACK releases it — the `_xact_` in the name is
 *     load-bearing, and the session form is shown NOT to be released, which is
 *     what would leak a lock onto a pooled connection and serialise unrelated
 *     requests for the life of the process;
 *   - the namespace is part of the key, so this decision does not share the
 *     bare 64-bit advisory space with every other lock user in the database.
 *
 * Runs under `node --test` rather than jest, like the other PGlite tests: jest's
 * CJS runtime cannot perform the dynamic ESM import PGlite needs without
 * --experimental-vm-modules.
 */
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVICE = join(HERE, '..', 'src', 'rail', 'rail-weighbridge.service.ts');

let PGlite;
let db;

/** The source of the service, read once. */
const source = readFileSync(SERVICE, 'utf8');

/**
 * The namespace, lifted from the service.
 *
 * Changing the constant changes every lock key at once, so it is part of the
 * contract rather than a label. Reading it from the source means the script
 * cannot quietly keep passing after someone edits it.
 */
function lockNamespace() {
  const m = source.match(/WEIGHBRIDGE_HOLD_LOCK_NS\s*=\s*'([^']*)'/);
  assert.ok(m, 'could not find WEIGHBRIDGE_HOLD_LOCK_NS in rail-weighbridge.service.ts — did it move?');
  assert.ok(m[1].length > 0, 'the namespace must not be empty: an empty prefix puts the key back in the bare advisory space');
  return m[1];
}

/**
 * The exact statement the service issues, lifted from its source.
 *
 * `${...}` interpolations become bind parameters exactly as the client builds
 * them: one `$n` per value, and the value never part of the statement text.
 * Asserting on the real text is the point — a statement edited in the service
 * is the statement that runs here, and a syntax or type error fails here
 * rather than in production.
 */
function lockStatement() {
  const m = source.match(/\$executeRaw`([\s\S]*?)`/);
  assert.ok(m, 'could not find the $executeRaw template in rail-weighbridge.service.ts — did it move?');
  const parts = m[1].split(/\$\{[^}]*\}/);
  const binds = parts.length - 1;
  assert.equal(
    binds, 2,
    `expected 2 bound parameters (namespace, consignment id), found ${binds} — ` +
      'an id spliced into the statement text instead of bound would be injectable',
  );
  return parts.reduce((acc, part, i) => (i === 0 ? part : `${acc}$${i}${part}`), '');
}

/**
 * Transaction bookkeeping.
 *
 * Every test below opens a transaction and closes it. If an assertion throws
 * while one is still open, the next test's BEGIN fails with "there is already a
 * transaction in progress" and a single real failure becomes a wall of noise
 * that hides it. Tracking the state lets `afterEach` unwind it, so the report
 * names the assertion that actually failed.
 */
let inTransaction = false;

async function begin() {
  await db.exec('BEGIN');
  inTransaction = true;
}

async function end(how) {
  await db.exec(how);
  inTransaction = false;
}

afterEach(async () => {
  if (inTransaction) await end('ROLLBACK');
});

/**
 * Every advisory lock currently held, as a sorted list of key identities.
 *
 * Postgres does not report a 64-bit advisory key in one column: it splits it
 * across `classid` (the high 32 bits) and `objid` (the low 32 bits), both
 * stored unsigned. Comparing one column alone would call two keys that differ
 * only in the other word the same lock, which is precisely the collision this
 * file exists to rule out.
 */
async function heldLocks() {
  const r = await db.query(`SELECT classid, objid FROM pg_locks WHERE locktype = 'advisory'`);
  return r.rows.map((row) => `${row.classid}:${row.objid}`).sort();
}

/** Take the lock inside a fresh transaction, with the namespace and id bound. */
async function takeLock(consignmentId) {
  await begin();
  await db.query(lockStatement(), [lockNamespace(), consignmentId]);
}

before(async () => {
  ({ PGlite } = await import('@electric-sql/pglite'));
  db = await PGlite.create();
});

after(async () => {
  // Nothing to release — every lock below is transaction-scoped and every
  // transaction is closed. The one session-scoped lock taken deliberately in
  // the comparison test unlocks itself before it ends.
  await db?.close();
});

describe('the lock statement', () => {
  test('is the transaction-scoped form, and parses with its parameters bound', async () => {
    const sql = lockStatement();
    // `_xact_`, not the session form. `pg_advisory_lock` is not a substring of
    // `pg_advisory_xact_lock`, so this pair bites in both directions.
    assert.ok(sql.includes('pg_advisory_xact_lock'), `expected the xact form, got: ${sql}`);
    assert.ok(!sql.includes('pg_advisory_lock'), `expected the xact form, not the session form: ${sql}`);

    await takeLock('con-abc-123');
    await end('COMMIT');
  });
});

describe('a lock held for the life of the transaction', () => {
  test('is held while the transaction is open', async () => {
    await takeLock('con-abc-123');
    assert.deepEqual(await heldLocks(), [await expectedKey('con-abc-123')]);
    await end('COMMIT');
  });

  test('is a DIFFERENT lock per consignment, so two never wait on each other', async () => {
    await takeLock('con-abc-123');
    const one = await heldLocks();
    await end('COMMIT');

    await takeLock('con-other-999');
    const two = await heldLocks();
    await end('COMMIT');

    assert.notDeepEqual(one, two, 'two consignments hashed to the same lock key');
  });

  test('is idempotent: re-locking the same consignment inside one transaction adds nothing', async () => {
    await takeLock('con-abc-123');
    const before = (await heldLocks()).length;
    await db.query(lockStatement(), [lockNamespace(), 'con-abc-123']);
    const after = (await heldLocks()).length;
    assert.equal(after, before, 're-acquiring the same advisory lock grew the lock set');
    await end('COMMIT');
  });

  test('takes the namespace into account, not just the consignment id', async () => {
    // Un-namespaced, a hash of a bare id shares one 64-bit space with every
    // other advisory-lock user in the database — Prisma's own migration lock
    // included. The prefix is what makes the key ours.
    const { rows } = await db.query(
      `SELECT hashtextextended($1, 0) AS named, hashtextextended($2, 0) AS bare`,
      [`${lockNamespace()}con-abc-123`, 'con-abc-123'],
    );
    assert.notEqual(
      String(rows[0].named), String(rows[0].bare),
      'the namespace did not change the key — it is bound but not used',
    );
  });
});

describe('released by the end of the transaction', () => {
  test('COMMIT releases it', async () => {
    await takeLock('con-abc-123');
    assert.equal((await heldLocks()).length, 1);
    await end('COMMIT');
    assert.deepEqual(await heldLocks(), [], 'the lock outlived the COMMIT');
  });

  test('ROLLBACK releases it', async () => {
    // The failure path matters as much as the success path: a reading that is
    // rejected must not leave the consignment locked, or the next operator
    // waits for a lock nobody holds.
    await takeLock('con-abc-123');
    assert.equal((await heldLocks()).length, 1);
    await end('ROLLBACK');
    assert.deepEqual(await heldLocks(), [], 'the lock outlived the ROLLBACK');
  });

  test('the SESSION form would not be — which is why the name has _xact_ in it', async () => {
    // The discriminator. Everything above passes for `pg_advisory_lock` too
    // right up to here: the difference is that a session lock survives the
    // transaction and stays on the pooled connection, serialising unrelated
    // requests for the life of the process. If this test ever reports that the
    // session lock WAS released, it stops being the test it claims to be.
    const sessionForm = lockStatement().replace('pg_advisory_xact_lock', 'pg_advisory_lock');
    assert.ok(sessionForm.includes('pg_advisory_lock'), 'the rewrite did not apply');
    try {
      await begin();
      await db.query(sessionForm, [lockNamespace(), 'con-abc-123']);
      await end('ROLLBACK');
      assert.equal(
        (await heldLocks()).length, 1,
        'the session form was released by ROLLBACK — this test no longer distinguishes it from the xact form',
      );
    } finally {
      // Deliberately session-scoped, so it has to be given back by hand and
      // would otherwise follow this connection for the rest of the process.
      await db.exec('SELECT pg_advisory_unlock_all()');
      assert.deepEqual(await heldLocks(), [], 'failed to clean up the session lock');
    }
  });
});

/**
 * The key PostgreSQL will derive for one consignment, split into the two words
 * `pg_locks` reports — so a lock can be identified as THIS consignment's
 * without holding it a second time to find out.
 *
 * The mask on the high word matters: `hashtextextended` returns a SIGNED 64-bit
 * value, and `pg_locks` stores both halves unsigned. Without the mask, a key
 * whose high word has its top bit set would be reported as a negative number
 * here and as a large positive one there, and the assertion would fail on a
 * lock that is in fact correctly held.
 */
async function expectedKey(consignmentId) {
  const { rows } = await db.query(
    `SELECT ((hashtextextended($1 || $2, 0) >> 32) & 4294967295)::int8 AS classid,
            (hashtextextended($1 || $2, 0) & 4294967295)::int8 AS objid`,
    [lockNamespace(), consignmentId],
  );
  return `${rows[0].classid}:${rows[0].objid}`;
}

function walkTs(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

describe('void-returning SQL calls never use $queryRaw', () => {
  test('no production service invokes pg_advisory_* or set_config via $queryRaw/$queryRawUnsafe', () => {
    const srcRoot = join(HERE, '..', 'src');
    const violations = [];
    for (const file of walkTs(srcRoot)) {
      const content = readFileSync(file, 'utf8');
      const regex = /\$queryRaw(?:Unsafe)?\s*(?:<[^>]*>)?\s*(?:`([^`]*)`|\(\s*(['"`])([\s\S]*?)\2)/g;
      let match;
      while ((match = regex.exec(content)) !== null) {
        const sql = match[1] ?? match[3] ?? '';
        if (/\b(?:pg_advisory_(?:xact_)?lock|set_config)\s*\(/i.test(sql)) {
          violations.push(`${file}: ${sql.trim().slice(0, 120)}`);
        }
      }
    }
    assert.deepEqual(
      violations,
      [],
      `pg_advisory_* and set_config return void in PostgreSQL and fail Prisma deserialization under $queryRaw — use $executeRaw:\n${violations.join('\n')}`,
    );
  });
});

function extractExecuteRawTemplates(content) {
  const results = [];
  const prefix = /\$executeRaw`/g;
  let m;
  while ((m = prefix.exec(content)) !== null) {
    let i = m.index + m[0].length;
    const chunks = [];
    const exprs = [];
    let chunkStart = i;
    while (i < content.length) {
      if (content[i] === '\\') {
        i += 2;
        continue;
      }
      if (content[i] === '`') {
        chunks.push(content.slice(chunkStart, i));
        break;
      }
      if (content[i] === '$' && content[i + 1] === '{') {
        chunks.push(content.slice(chunkStart, i));
        i += 2;
        const exprStart = i;
        let braceDepth = 1;
        while (i < content.length && braceDepth > 0) {
          if (content[i] === '\\') {
            i += 2;
            continue;
          }
          if (content[i] === '`') {
            // Skip nested template literal inside ${...}
            i += 1;
            while (i < content.length && content[i] !== '`') {
              if (content[i] === '\\') i += 2;
              else i += 1;
            }
          } else if (content[i] === "'" || content[i] === '"') {
            const q = content[i];
            i += 1;
            while (i < content.length && content[i] !== q) {
              if (content[i] === '\\') i += 2;
              else i += 1;
            }
          } else if (content[i] === '{') {
            braceDepth += 1;
          } else if (content[i] === '}') {
            braceDepth -= 1;
            if (braceDepth === 0) {
              exprs.push(content.slice(exprStart, i));
              i += 1;
              chunkStart = i;
              break;
            }
          }
          i += 1;
        }
        continue;
      }
      i += 1;
    }
    const sql = chunks.reduce((acc, part, idx) => (idx === 0 ? part : `${acc}$${idx}${part}`), '');
    if (/pg_advisory_(?:xact_)?lock/i.test(sql)) {
      results.push({ sql, exprs });
    }
  }
  return results;
}

describe('every production pg_advisory_xact_lock executes cleanly on real PostgreSQL', () => {
  test('all production $executeRaw advisory locks resolve valid Postgres overloads (no bigint vs int4 mismatch)', async () => {
    const srcRoot = join(HERE, '..', 'src');
    const lockCalls = [];
    for (const file of walkTs(srcRoot)) {
      const content = readFileSync(file, 'utf8');
      for (const extracted of extractExecuteRawTemplates(content)) {
        lockCalls.push({ file, ...extracted });
      }
    }
    assert.ok(lockCalls.length >= 9, `expected at least 9 production advisory lock sites, found ${lockCalls.length}`);

    for (const { file, sql, exprs } of lockCalls) {
      // Guard specifically against Prisma's int8/bigint trap on 2-arg pg_advisory_xact_lock:
      // if an interpolation is passed outside hashtext(...)/CAST(...), simulate Prisma binding
      // numeric constants as int8 (`1n`) so Postgres fails with 42883 just as in production.
      const params = exprs.map((expr) => {
        if (/NAMESPACE|LOCK_ID|\b\d+\b/i.test(expr) && !/hashtext/i.test(expr)) {
          return BigInt(641905);
        }
        return `pglite-lock-${expr.replace(/[^a-zA-Z0-9_-]/g, '') || 'val'}`;
      });

      await begin();
      try {
        await db.query(sql, params);
      } catch (err) {
        assert.fail(
          `Advisory lock in ${file} failed on real PostgreSQL:\nSQL: ${sql}\nParams: ${JSON.stringify(params.map(String))}\nError: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        await end('ROLLBACK');
      }
    }
  });
});
