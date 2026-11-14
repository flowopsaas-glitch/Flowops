import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Guard the local Prisma stub's typed query arguments.
 *
 * For a long time every query argument was `any`, which left `tsc --noEmit`
 * blind locally to the most common way this codebase breaks: a Prisma call
 * naming a column that does not exist. Two shipped defects came from that. A
 * live-tracking link wrote a `liveTrackingToken` column that had no schema and
 * no migration — a public endpoint that had never once worked — and an
 * email-to-waybill promotion spread nonexistent field names into
 * `create({ data })` and had never once succeeded.
 *
 * The stub now emits per-model input types with real field names, so those
 * mistakes are type errors locally instead of production incidents.
 *
 * CI runs `npx prisma generate` and gets the real client, whose types are
 * better than anything here. These assertions therefore only apply to the
 * stub; they skip when a genuine client is installed.
 */

const backend = join(dirname(fileURLToPath(import.meta.url)), '..');
const dtsPath = join(backend, 'node_modules', '.prisma', 'client', 'default.d.ts');

const dts = existsSync(dtsPath) ? readFileSync(dtsPath, 'utf8') : '';
const isStub = dts.includes('GENERATED LOCALLY by scripts/local-prisma-stub.mjs');

/** Pull an `interface Name { ... }` block out of the generated declarations. */
const iface = (name) => {
  const start = dts.indexOf(`interface ${name} {`);
  if (start === -1) return null;
  return dts.slice(start, dts.indexOf('\n}', start));
};

test('local Prisma stub: query arguments are typed, not any', { skip: !isStub }, () => {
  // The regression this guards against: `findMany(args?: any)`, which type-checks
  // against a column that does not exist.
  assert.ok(!/findMany\(args\?: any\)/.test(dts),
    'the stub went back to untyped query arguments — every query is unchecked again');
  assert.match(dts, /create\(args: \{ data: CreateData/,
    'create must require a typed data argument');
  assert.match(dts, /update\(args: \{ data: UpdateData/,
    'update must require a typed data argument');
  assert.match(dts, /where\?: Where/,
    'where must be the model’s own WhereInput');
});

test('local Prisma stub: input types carry the model’s real field names', { skip: !isStub }, () => {
  const create = iface('WaybillCreateInputType');
  assert.ok(create, 'WaybillCreateInputType is missing');

  // A column that exists, and one that does not. The second is the whole point.
  assert.match(create, /\btrackingNumber: string;/,
    'a required column with no default must be required in a create');
  assert.ok(!/\bliveTrackingTokn\b/.test(create),
    'a nonexistent column must not appear in the create input');

  // Nullable columns are optional and keep their null.
  assert.match(create, /\bcustomerRating\?: number \| null \| undefined;/);

  // liveTrackingToken is nullable, so it is optional — but it must exist at all,
  // or the live-tracking write stops compiling for the wrong reason.
  assert.match(create, /\bliveTrackingToken\?:/);
});

test('local Prisma stub: compound unique keys are emitted', { skip: !isStub }, () => {
  // `@@unique([companyId, period])` becomes a single input key `companyId_period`,
  // which appears as no field. Without this every upsert on a compound key is a
  // type error.
  assert.match(dts, /companyId_period\?: any;/);
});

test('local Prisma stub: update inputs are all optional', { skip: !isStub }, () => {
  const update = iface('WaybillUpdateInputType');
  assert.ok(update, 'WaybillUpdateInputType is missing');
  // Prisma's UpdateManyMutationInput has no required members.
  assert.ok(!/^\s+\w+: (?!any)/m.test(update.split('\n').slice(1).join('\n').replace(/^\s+\w+\?:\s/m, '')),
    'an update input must not require any column');
});
