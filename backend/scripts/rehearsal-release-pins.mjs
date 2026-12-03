#!/usr/bin/env node
/**
 * Keeps `releasedDataSha256` in prisma/rehearsal-baseline.json in step with the
 * migrations. A pin is required for every live migration whose data statements the
 * rehearsal records (see releasedDataNames in migrate-rehearsal.mjs). The engine that
 * decides "records" is the same one the inspector uses, so the two cannot disagree.
 *
 * Usage:
 *   node scripts/rehearsal-release-pins.mjs          check (default); exit 1 on any problem
 *   node scripts/rehearsal-release-pins.mjs --write  add missing pins only
 *
 * `--write` never re-pins a changed file, and never removes a pin. Those cases need a
 * reviewed edit to the baseline file, so they are reported and refused.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseHistory, readBaseline } from './migrate-rehearsal.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(HERE, '..');
export const MIGRATIONS_DIR = path.join(BACKEND_ROOT, 'prisma', 'migrations');
export const BASELINE_FILE = path.join(BACKEND_ROOT, 'prisma', 'rehearsal-baseline.json');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The migration folders under `dir`, oldest first, with their bytes. */
export function readHistory(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(dir, entry.name, 'migration.sql')))
    .map((entry) => entry.name)
    .sort()
    .map((name) => ({ name, bytes: readFileSync(path.join(dir, name, 'migration.sql')) }));
}

/**
 * What the baseline's pins should be, and how they differ from the pins on disk.
 * `pins` is the complete required map. The other lists are problems for the operator.
 */
export function planReleasedPins(history, baseline) {
  const releasedThrough = baseline.lastReleasedMigration;
  if (!history.some((entry) => entry.name === releasedThrough)) {
    throw new Error(`The baseline names "${releasedThrough}", which is not in the history.`);
  }
  const pendingName = history[history.length - 1].name;
  const released = new Set(
    history.filter((entry) => entry.name !== pendingName && entry.name <= releasedThrough).map((entry) => entry.name),
  );
  const parsed = parseHistory(
    history.map((entry) => ({ name: entry.name, sql: entry.bytes.toString('utf8') })),
    { recordData: released, pendingName },
  );
  const required = [...new Set(parsed.recordedData.map((item) => item.migration))].sort();
  const actual = new Map(history.map((entry) => [entry.name, sha256(entry.bytes)]));
  const pinned = baseline.releasedDataSha256 ?? {};

  return {
    pins: Object.fromEntries(required.map((name) => [name, actual.get(name)])),
    required,
    missing: required.filter((name) => !(name in pinned)),
    mismatched: required.filter((name) => name in pinned && String(pinned[name]).toLowerCase() !== actual.get(name)),
    stale: Object.keys(pinned).filter((name) => released.has(name) && !required.includes(name)),
    beyondBoundary: Object.keys(pinned).filter((name) => !released.has(name)),
  };
}

function report(plan, lastReleasedMigration) {
  const lines = [
    `Released through ${lastReleasedMigration}: ${plan.required.length} live migration(s) have recorded data statements.`,
  ];
  const section = (title, names) => {
    if (names.length) lines.push(`${title}:`, ...names.map((name) => `  - ${name}`));
  };
  section('Missing a pin (add with --write)', plan.missing);
  section('Pin does not match the file (review, then edit by hand)', plan.mismatched);
  section('Pinned, but no longer records data (review, then remove by hand)', plan.stale);
  section('Pinned, but after the released boundary (remove by hand)', plan.beyondBoundary);
  if (lines.length === 1) lines.push('All pins are present and match the files.');
  return lines.join('\n');
}

export function main(argv, { migrationsDir = MIGRATIONS_DIR, baselineFile = BASELINE_FILE } = {}) {
  const write = argv.includes('--write');
  const unknown = argv.filter((arg) => arg !== '--write');
  if (unknown.length) {
    console.error(`Unknown argument(s): ${unknown.join(' ')}. Usage: rehearsal-release-pins.mjs [--write]`);
    return 2;
  }
  const baseline = readBaseline(baselineFile);
  const plan = planReleasedPins(readHistory(migrationsDir), baseline);
  console.log(report(plan, baseline.lastReleasedMigration));

  if (!write) {
    const clean = !plan.missing.length && !plan.mismatched.length && !plan.stale.length && !plan.beyondBoundary.length;
    return clean ? 0 : 1;
  }
  if (plan.mismatched.length || plan.stale.length || plan.beyondBoundary.length) {
    console.error('Refusing to write: a pin needs a reviewed edit by hand. Nothing was changed.');
    return 1;
  }
  if (!plan.missing.length) {
    console.log('Nothing to add.');
    return 0;
  }
  const merged = { ...(baseline.releasedDataSha256 ?? {}) };
  for (const name of plan.missing) merged[name] = plan.pins[name];
  const sorted = Object.fromEntries(Object.keys(merged).sort().map((name) => [name, merged[name]]));
  const raw = JSON.parse(readFileSync(baselineFile, 'utf8'));
  writeFileSync(baselineFile, `${JSON.stringify({ ...raw, releasedDataSha256: sorted }, null, 2)}\n`);
  console.log(`Added ${plan.missing.length} pin(s) to ${path.relative(BACKEND_ROOT, baselineFile)}.`);
  return 0;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exit(main(process.argv.slice(2)));
}
