#!/usr/bin/env node
/**
 * sandbox-guard — detect (and safely repair) the two ways this sandbox silently
 * loses work.
 *
 *   node scripts/sandbox-guard.mjs             # report only, never changes anything
 *   node scripts/sandbox-guard.mjs --repair    # safe repairs (see below)
 *   node scripts/sandbox-guard.mjs --json      # machine-readable report
 *
 * WHY THIS EXISTS
 *
 * The sandbox has twice reset the LOCAL git state underneath a session: the
 * branch ref was moved back to an older commit and the objects for the newer
 * commits were dropped, while the working tree kept its contents. The effect is
 * nasty and quiet:
 *
 *   - `git log` shows your commits "gone", so committed-looking work is not
 *     actually in the repository any more.
 *   - node_modules is emptied, so `tsc` and `jest` are simply absent. A test
 *     run then reports "Tests: 0 total" or a transform error, which reads like
 *     a code bug and is not one.
 *
 * Both cost real time to diagnose. This script turns them into one command.
 *
 * THE RULE IT ENFORCES
 *
 *   The remote is the only durable store. Commit and push as soon as work is
 *   verified; treat unpushed commits as unsaved.
 *
 * WHAT --repair WILL AND WILL NOT DO
 *
 *   It will:  git fetch; move the local branch FORWARD to the remote with a
 *             mixed `git reset`, which repoints the branch and the index but
 *             leaves every file on disk exactly as it is; reinstall
 *             dependencies in the order that actually works.
 *
 *             Mixed rather than soft, deliberately: `--soft` leaves the index
 *             at the old commit, so `git status` then reports commits you have
 *             already pushed as if they were new staged work. Mixed makes the
 *             status truthful - only your genuinely-uncommitted edits show up.
 *             Both are equally safe for the files themselves.
 *
 *   It will NOT: reset --hard, checkout files, discard anything, or touch the
 *             remote. There is deliberately no way to make it destructive; if
 *             a situation genuinely needs `--hard`, do it by hand.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = process.cwd();

/** Packages that, if missing, make a green test run impossible or meaningless. */
const HEALTH = {
  backend: {
    dir: 'backend',
    checks: [
      { what: 'typescript', path: 'backend/node_modules/typescript/bin/tsc' },
      { what: 'jest', path: 'backend/node_modules/.bin/jest' },
      { what: 'ts-jest (transform)', path: 'backend/node_modules/ts-jest' },
      { what: 'prisma client stub', path: 'backend/node_modules/.prisma/client/default.d.ts' },
      // Unfixable here: node-pre-gyp cannot reach its host from this sandbox,
      // so `npm rebuild` fails. Suites importing bcrypt will not LOAD locally;
      // CI builds it normally. Reported as a note, never as something a
      // reinstall would fix.
      {
        what: 'bcrypt native binding',
        path: 'backend/node_modules/bcrypt/lib/binding/napi-v3/bcrypt_lib.node',
        unfixableHere: true,
      },
    ],
  },
  frontend: {
    dir: 'frontend',
    checks: [{ what: 'vitest', path: 'frontend/node_modules/vitest' }],
  },
};

const sh = (cmd, args, opts = {}) => {
  try {
    return execFileSync(cmd, args, {
      cwd: REPO,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...opts,
    }).trim();
  } catch {
    return null;
  }
};

const problems = [];
const warnings = [];
const notes = [];

/* ── git ──────────────────────────────────────────────────────────────────── */

const branch = sh('git', ['branch', '--show-current']);
const head = sh('git', ['rev-parse', '--short', 'HEAD']);
const gitState = {
  branch,
  head,
  remoteRef: null,
  remoteSha: null,
  unpushed: 0,
  behind: 0,
  dirtyFiles: [],
  headIntact: false,
  objectsLost: false,
};

if (!branch) {
  problems.push('Not on a branch (detached HEAD) — git state cannot be trusted.');
} else {
  const remote = sh('git', ['config', '--get', `branch.${branch}.remote`]) ?? 'origin';
  gitState.remoteRef = `${remote}/${branch}`;

  if (sh('git', ['fetch', '--quiet', remote, branch]) === null) {
    // Distinguish "never pushed" from "could not reach": a fresh working branch
    // legitimately has no remote ref yet, and reporting that as a connectivity
    // problem is a false alarm that teaches you to ignore this tool.
    const onRemote = sh('git', ['ls-remote', '--heads', remote, branch]);
    if (onRemote === null) {
      warnings.push(`Could not reach ${remote} — drift check is against stale data.`);
    } else if (onRemote === '') {
      problems.push(
        `'${branch}' does not exist on ${remote} yet. Nothing is backed up: a ` +
          'sandbox reset right now would lose every commit on this branch.',
      );
    } else {
      warnings.push(`Could not fetch ${gitState.remoteRef} — drift check is against stale data.`);
    }
  }

  gitState.remoteSha = sh('git', ['rev-parse', '--short', gitState.remoteRef]);

  if (gitState.remoteSha) {
    gitState.unpushed = Number(
      sh('git', ['rev-list', '--count', `${gitState.remoteRef}..HEAD`]) ?? '0',
    );
    gitState.behind = Number(
      sh('git', ['rev-list', '--count', `HEAD..${gitState.remoteRef}`]) ?? '0',
    );
  }

  // Can git still read HEAD's own tree? A dropped object store makes this fail
  // while `git log` may still print the hash.
  gitState.headIntact = sh('git', ['rev-parse', '--verify', 'HEAD^{tree}']) !== null;

  const porcelain = sh('git', ['status', '--porcelain']);
  gitState.dirtyFiles = porcelain ? porcelain.split('\n').filter(Boolean) : [];

  // The failure mode we actually hit: local ref sits on an OLD commit and the
  // newer commits no longer resolve locally.
  const remoteFull = sh('git', ['rev-parse', gitState.remoteRef]);
  if (remoteFull) {
    const ancestors = sh('git', ['rev-list', '--count', remoteFull]);
    gitState.objectsLost = ancestors === null;
  }

  if (gitState.unpushed > 0) {
    problems.push(
      `${gitState.unpushed} commit(s) on '${branch}' are NOT pushed. ` +
        'A sandbox reset will drop them and the objects behind them. Push now.',
    );
  }
  if (gitState.behind > 0 && gitState.dirtyFiles.length > 0) {
    warnings.push(
      `Local branch is ${gitState.behind} commit(s) behind ${gitState.remoteRef} ` +
        `and you have ${gitState.dirtyFiles.length} modified file(s). ` +
        'This is the reset signature: the ref went backwards, your edits survived. ' +
        'Repair with --repair (uses a mixed reset, which keeps every file).',
    );
  } else if (gitState.behind > 0) {
    warnings.push(`Local branch is ${gitState.behind} commit(s) behind ${gitState.remoteRef}.`);
  }
  if (!gitState.headIntact) {
    problems.push('HEAD does not resolve to a tree — the local object store is damaged.');
  }
  if (gitState.objectsLost) {
    problems.push(
      `Objects for ${gitState.remoteRef} are missing locally. The branch ref was ` +
        'moved but the objects were not fetched. Run --repair.',
    );
  }
}

/* ── dependencies ─────────────────────────────────────────────────────────── */

const deps = {};
for (const [name, cfg] of Object.entries(HEALTH)) {
  if (!existsSync(join(REPO, cfg.dir))) continue;
  deps[name] = cfg.checks.map((c) => ({
    what: c.what,
    present: existsSync(join(REPO, c.path)),
    unfixableHere: Boolean(c.unfixableHere),
  }));

  // Only things a reinstall could actually fix count as warnings. Chasing an
  // unfixable one would make every --repair do a full reinstall for nothing.
  const missing = deps[name].filter((d) => !d.present);
  const fixable = missing.filter((d) => !d.unfixableHere);
  const unfixable = missing.filter((d) => d.unfixableHere);

  if (fixable.length === cfg.checks.length) {
    warnings.push(`${name}: node_modules is not installed at all.`);
  } else if (fixable.length) {
    warnings.push(`${name}: missing ${fixable.map((d) => d.what).join(', ')}.`);
  }
  for (const u of unfixable) {
    notes.push(
      `${name}: ${u.what} is absent and cannot be built in this sandbox. ` +
        'Suites importing it will not load here; CI builds it normally.',
    );
  }

  // A stale tsbuildinfo makes `tsc --noEmit` report thousands of phantom errors.
  const info = join(REPO, cfg.dir, 'dist', '*.tsbuildinfo');
  if (cfg.dir === 'backend' && existsSync(join(REPO, 'backend', 'dist'))) {
    const stale = sh('bash', ['-c', `ls ${info} 2>/dev/null | wc -l`]);
    if (stale && Number(stale) > 0) {
      notes.push('backend: dist/*.tsbuildinfo present — delete it before trusting tsc output.');
    }
  }
}

/* ── report ───────────────────────────────────────────────────────────────── */

const report = { ok: problems.length === 0, problems, warnings, notes, git: gitState, deps };

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(problems.length ? 1 : 0);
}

const line = (s) => process.stdout.write(s + '\n');
line('');
line('sandbox-guard');
line('─'.repeat(64));
line(`  branch        ${gitState.branch ?? '(detached)'} @ ${gitState.head ?? '?'}`);
line(`  remote        ${gitState.remoteRef ?? '?'} @ ${gitState.remoteSha ?? '(unreachable)'}`);
line(`  unpushed      ${gitState.unpushed}`);
line(`  behind        ${gitState.behind}`);
line(`  modified      ${gitState.dirtyFiles.length} file(s)`);
for (const [name, arr] of Object.entries(deps)) {
  const ok = arr.filter((d) => d.present).length;
  line(`  ${name.padEnd(13)} ${ok}/${arr.length} toolchain packages present`);
}

const block = (title, items, marker) => {
  if (!items.length) return;
  line('');
  line(title);
  for (const i of items) line(`  ${marker} ${i}`);
};

block('PROBLEMS (act on these)', problems, '!');
block('WARNINGS', warnings, '-');
block('NOTES', notes, '*');

if (problems.length === 0 && warnings.length === 0) {
  line('');
  line('  All clear. Remember: push as soon as work is verified.');
}
line('');

if (process.argv.includes('--repair')) {
  repair();
}

function repair() {
  line('repair');
  line('─'.repeat(64));

  // 1. Git: move the branch FORWARD to the remote without touching files.
  if (gitState.branch && gitState.behind > 0) {
    if (gitState.dirtyFiles.length) {
      line(`  ${gitState.dirtyFiles.length} modified file(s) present — mixed reset, every file kept as-is.`);
    }
    const before = sh('git', ['rev-parse', '--short', 'HEAD']);
    const r = spawnSync('git', ['reset', '--mixed', gitState.remoteRef], {
      cwd: REPO,
      encoding: 'utf8',
    });
    const after = sh('git', ['rev-parse', '--short', 'HEAD']);
    if (r.status === 0) {
      line(`  git: ${before} -> ${after} (mixed; working tree untouched)`);
    } else {
      line(`  git: reset failed — ${(r.stderr || '').trim()}`);
    }
  } else {
    line('  git: branch already matches remote, nothing to do.');
  }

  // 2. Dependencies. Order matters: `npm ci` wipes node_modules, so the
  //    --no-save extras must be installed AFTER it, and all in ONE command
  //    (installing them separately prunes whatever the previous one added).
  for (const [name, cfg] of Object.entries(HEALTH)) {
    if (!existsSync(join(REPO, cfg.dir))) continue;
    const missing = (deps[name] ?? []).filter((d) => !d.present && !d.unfixableHere);
    if (!missing.length) {
      line(`  ${name}: toolchain complete.`);
      continue;
    }
    if (!existsSync(join(REPO, cfg.dir, 'package-lock.json'))) {
      line(`  ${name}: no lockfile — skipping.`);
      continue;
    }
    line(`  ${name}: reinstalling (missing ${missing.map((m) => m.what).join(', ')})...`);
    run('npm', ['ci', '--ignore-scripts'], cfg.dir);
    if (name === 'backend') {
      // One command, or the second install prunes the first.
      run('npm', ['i', '@electric-sql/pglite', 'typescript@5.4.5', '--no-save', '--ignore-scripts'], cfg.dir);
      run('npm', ['run', 'prisma:stub'], cfg.dir);
      sh('bash', ['-c', 'rm -f backend/dist/*.tsbuildinfo']);
      // bcrypt's native binding cannot be built in this sandbox (node-pre-gyp
      // cannot reach its host). Suites that import it will not load here; they
      // build normally in CI. Not fatal, but not silent either.
      run('npm', ['rebuild', 'bcrypt'], cfg.dir, true);
    }
  }
  line('');
  line('  Repair done. Re-run without --repair to confirm.');
  line('');
}

function run(cmd, args, cwd, quiet = false) {
  if (!quiet) line(`    $ ${cmd} ${args.join(' ')}   (in ${cwd})`);
  const r = spawnSync(cmd, args, { cwd: join(REPO, cwd), encoding: 'utf8' });
  if (r.status !== 0 && !quiet) {
    line(`    !! exit ${r.status}: ${(r.stderr || '').split('\n').slice(0, 3).join(' | ')}`);
  }
  return r.status === 0;
}

process.exit(problems.length ? 1 : 0);
