import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { checkLedger, listMigrations, parseLedger, runCheck } from './check-ledger-checksums.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const LF = 'CREATE TABLE "W" ("id" TEXT NOT NULL);\n';
const CRLF = LF.replace(/\n/g, '\r\n');
const row = (name, checksum, extra = {}) => ({ name, checksum, finished: true, rolledBack: false, ...extra });
const m = (name, text) => ({ name, bytes: Buffer.from(text) });

test('parseLedger reads tab-separated rows and rejects a malformed line', () => {
  assert.deepEqual(parseLedger('a\tabc\tt\tf\nb\tdef\tf\tt\n'), [
    { name: 'a', checksum: 'abc', finished: true, rolledBack: false },
    { name: 'b', checksum: 'def', finished: false, rolledBack: true },
  ]);
  assert.throws(() => parseLedger('only-two\tcolumns\n'), /expected 4 tab-separated columns/);
});

test('every migration recorded with its checksum is MATCH and passes', () => {
  const migrations = [m('20260101000000_a', LF)];
  const rows = [row('20260101000000_a', sha(LF))];
  const results = checkLedger({ migrations, rows });
  assert.deepEqual(results.map((r) => r.status), ['MATCH']);
});

test('a row recorded with the CRLF form of an LF file is MATCH (Prisma line-ending rule)', () => {
  const results = checkLedger({ migrations: [m('20260101000000_a', LF)], rows: [row('20260101000000_a', sha(CRLF))] });
  assert.equal(results[0].status, 'MATCH');
});

test('a legacy unpadded checksum is MATCH (format_checksum_old, prisma-engines#1887)', () => {
  const digest = createHash('sha256').update(Buffer.from('SELECT 2;')).digest();
  assert.ok([...digest].some((byte) => byte < 16));
  const legacy = [...digest].map((byte) => byte.toString(16)).join('');
  const results = checkLedger({ migrations: [m('20260101000000_a', 'SELECT 2;')], rows: [row('20260101000000_a', legacy)] });
  assert.equal(results[0].status, 'MATCH');
});

test('a file that changed after it was applied is CHANGED', () => {
  const results = checkLedger({ migrations: [m('20260101000000_a', LF)], rows: [row('20260101000000_a', sha('SELECT 9;'))] });
  assert.equal(results[0].status, 'CHANGED');
  assert.match(results[0].detail, /changed after it was applied/);
});

test('a released migration with no row is MISSING; the pending one is PENDING, not a problem', () => {
  const migrations = [m('20260101000000_a', LF), m('20260102000000_pending', 'SELECT 3;')];
  const results = checkLedger({ migrations, rows: [], pending: '20260102000000_pending' });
  assert.deepEqual(results.map((r) => [r.name, r.status]), [
    ['20260101000000_a', 'MISSING'],
    ['20260102000000_pending', 'PENDING'],
  ]);
});

test('the latest record decides: a rolled-back record is UNFINISHED, a later success is MATCH', () => {
  const name = '20260101000000_a';
  const failed = checkLedger({
    migrations: [m(name, LF)],
    rows: [row(name, sha(LF), { finished: false })],
  });
  assert.equal(failed[0].status, 'UNFINISHED');
  const rolledBack = checkLedger({
    migrations: [m(name, LF)],
    rows: [row(name, sha(LF), { rolledBack: true })],
  });
  assert.equal(rolledBack[0].status, 'UNFINISHED');
  const retried = checkLedger({
    migrations: [m(name, LF)],
    rows: [row(name, sha(LF), { rolledBack: true }), row(name, sha(LF))],
  });
  assert.equal(retried[0].status, 'MATCH');
});

test('two completed records for one migration are DUPLICATE', () => {
  const name = '20260101000000_a';
  const results = checkLedger({ migrations: [m(name, LF)], rows: [row(name, sha(LF)), row(name, sha(LF))] });
  assert.equal(results[0].status, 'DUPLICATE');
});

test('a ledger row with no migration file is NOT IN REPO', () => {
  const results = checkLedger({
    migrations: [m('20260101000000_a', LF)],
    rows: [row('20260101000000_a', sha(LF)), row('20990101000000_gone', sha('x'))],
  });
  assert.deepEqual(results.map((r) => [r.name, r.status]), [
    ['20260101000000_a', 'MATCH'],
    ['20990101000000_gone', 'NOT IN REPO'],
  ]);
});

test('listMigrations keeps only directories with a migration.sql, in name order', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ledger-list-'));
  try {
    mkdirSync(path.join(dir, '20260102000000_b'));
    writeFileSync(path.join(dir, '20260102000000_b', 'migration.sql'), 'SELECT 1;');
    mkdirSync(path.join(dir, '20260101000000_a'));
    writeFileSync(path.join(dir, '20260101000000_a', 'migration.sql'), 'SELECT 1;');
    mkdirSync(path.join(dir, 'no_file'));
    writeFileSync(path.join(dir, 'migration_lock.toml'), 'x');
    assert.deepEqual(listMigrations(dir), ['20260101000000_a', '20260102000000_b']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCheck end to end: all recorded exits 0; a changed file exits 1 and names it', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ledger-run-'));
  try {
    const name = '20260101000000_a';
    mkdirSync(path.join(dir, name));
    writeFileSync(path.join(dir, name, 'migration.sql'), LF);
    const ledger = path.join(dir, 'ledger.tsv');
    const lines = [];
    writeFileSync(ledger, `${name}\t${sha(LF)}\tt\tf\n`);
    assert.equal(runCheck(['--migrations-dir', dir, '--ledger', ledger], (l) => lines.push(l)), 0);
    assert.match(lines.join('\n'), /Result: every migration is recorded/);

    writeFileSync(ledger, `${name}\t${sha('SELECT 9;')}\tt\tf\n`);
    const changed = [];
    assert.equal(runCheck(['--migrations-dir', dir, '--ledger', ledger], (l) => changed.push(l)), 1);
    assert.match(changed.join('\n'), /CHANGED\s+20260101000000_a/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCheck: bad arguments and missing inputs exit 2 and never read a database', () => {
  const out = [];
  assert.equal(runCheck([], (l) => out.push(l)), 2);
  assert.equal(runCheck(['--migrations-dir'], (l) => out.push(l)), 2);
  assert.equal(runCheck(['--bogus', 'x', '--ledger', 'y'], (l) => out.push(l)), 2);
  assert.equal(runCheck(['--migrations-dir', '/no/such/dir', '--ledger', 'x'], (l) => out.push(l)), 2);
  assert.match(out.join('\n'), /not found/);
});

test('runCheck: an empty export is reported as such and every migration is MISSING', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ledger-empty-'));
  try {
    mkdirSync(path.join(dir, '20260101000000_a'));
    writeFileSync(path.join(dir, '20260101000000_a', 'migration.sql'), LF);
    const ledger = path.join(dir, 'ledger.tsv');
    writeFileSync(ledger, '');
    const out = [];
    assert.equal(runCheck(['--migrations-dir', dir, '--ledger', ledger], (l) => out.push(l)), 1);
    assert.match(out.join('\n'), /holds no ledger rows/);
    assert.match(out.join('\n'), /MISSING\s+20260101000000_a/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--pending cannot hide a skipped migration: a later recorded row makes the named one MISSING', () => {
  // The init row is missing while the later migrations are recorded. Naming init as pending
  // must not exempt it: it was skipped, not waiting to be deployed.
  const migrations = [m('20260101000000_init', LF), m('20260102000000_later', 'SELECT 3;')];
  const rows = [row('20260102000000_later', sha('SELECT 3;'))];
  const results = checkLedger({ migrations, rows, pending: '20260101000000_init' });
  assert.deepEqual(results.map((r) => [r.name, r.status]), [
    ['20260101000000_init', 'MISSING'],
    ['20260102000000_later', 'MATCH'],
  ]);
});

test('runCheck: --pending that names no migration in the repository exits 2', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ledger-pending-'));
  try {
    mkdirSync(path.join(dir, '20260101000000_a'));
    writeFileSync(path.join(dir, '20260101000000_a', 'migration.sql'), LF);
    const ledger = path.join(dir, 'ledger.tsv');
    writeFileSync(ledger, `20260101000000_a\t${sha(LF)}\tt\tf\n`);
    const out = [];
    assert.equal(runCheck(['--migrations-dir', dir, '--ledger', ledger, '--pending', '20269999000000_typo'], (l) => out.push(l)), 2);
    assert.match(out.join('\n'), /names no migration in/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCheck: a released migration named as --pending is not exempt, so the run exits 1', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ledger-wrongpending-'));
  try {
    mkdirSync(path.join(dir, '20260101000000_init'));
    mkdirSync(path.join(dir, '20260102000000_later'));
    writeFileSync(path.join(dir, '20260101000000_init', 'migration.sql'), LF);
    writeFileSync(path.join(dir, '20260102000000_later', 'migration.sql'), 'SELECT 3;');
    const ledger = path.join(dir, 'ledger.tsv');
    writeFileSync(ledger, `20260102000000_later\t${sha('SELECT 3;')}\tt\tf\n`);
    const out = [];
    assert.equal(runCheck(['--migrations-dir', dir, '--ledger', ledger, '--pending', '20260101000000_init'], (l) => out.push(l)), 1);
    assert.match(out.join('\n'), /MISSING\s+20260101000000_init/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
