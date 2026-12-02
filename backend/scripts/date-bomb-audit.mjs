#!/usr/bin/env node
/**
 * Ratchet for calendar time-bombs in specs — FlowOps™
 *
 * WHY THIS EXISTS
 * ---------------
 * A test that asserts about TIME while being pinned to an absolute date stops
 * testing behaviour and starts testing the calendar. It passes when written,
 * passes in review, passes on the author's machine, and then fails one day with
 * no code change — usually on a morning nobody has time for it.
 *
 * This is not hypothetical. In December 2026 the backend suite went red with six
 * failures across two untouched suites, and the cause was four fixtures pinned
 * to dates that had quietly passed:
 *
 *   esg.service.spec.ts
 *     seeded `updatedAt: new Date()` (run time) but asserted on a hardcoded
 *     period '2026-11'. The service filters a real date window, so from
 *     1 December the seed fell outside it and every count came back 0.
 *
 *   driver-compliance.service.spec.ts
 *     the "compliant driver" fixture had `nextServiceDate: 2026-12-01`. Future
 *     for every run up to 30 November; from 1 December the fixture blocked
 *     itself as SERVICE_OVERDUE and four assertions failed.
 *
 *   revenue-forecast.service.spec.ts
 *     `expiresAt: 2026-12-01` compared with `expiresAt > new Date()`. One day
 *     from failing when it was found.
 *
 *   clients.service.spec.ts
 *     `contractEnd: 2027-01-01`, asserted only for parsing. Not failing yet;
 *     would have become a failure in 2029 for no reason.
 *
 * The cost was not the six failures. It was that CI lost its meaning for a
 * fortnight: a red build stopped distinguishing "someone broke something" from
 * "it is December". A suite you cannot trust is worse than a suite that fails.
 *
 * WHAT THIS CHECKS
 * ----------------
 * A near-future date literal on its own is NOT a bug, and the first version of
 * this script treated it as one — reporting 27 hits across 9 files, of which the
 * great majority were harmless. That version would have been ignored inside a
 * month, which is how lints die. The rule needed a second condition.
 *
 * `maintenance.service.spec.ts` shows why. It asserts:
 *
 *     completedAt = 2026-11-01, warrantyTermDays: 30
 *     expect(warrantyExpiresAt).toBe('2026-12-01T09:30:00.000Z')
 *
 * The expiry is in the near future, and it is perfectly stable: completion is
 * passed explicitly, so the answer is 1 December for ever. Meanwhile
 * `rail-optimizer.policy.spec.ts` seeds `now: NOW` and `rail-compliance.spec.ts`
 * passes `TODAY` — both freeze the clock on purpose.
 *
 * So the check is: a near-future date, in a spec that also reads the REAL wall
 * clock — `new Date()` with no argument, or `Date.now()` — and does not install
 * fake timers. A file that never reads the clock cannot be a time bomb, whatever
 * dates it contains. A file that installs `setSystemTime` has already replaced
 * the source of time, which is the correct fix for this bug class.
 *
 * THIS DELIBERATELY MISSES ONE CASE, AND IT IS THE ONE THAT HURT US
 * ----------------------------------------------------------------
 * `driver-compliance.service.spec.ts` contained NO clock read. Its fixture said
 * `nextServiceDate: 2026-12-01`; the SERVICE compared that to its own
 * `new Date()`, decided the driver was overdue, and blocked the fixture. The
 * spec never touched the clock and broke anyway. Detecting that needs a scan of
 * the service under test, not the spec, so this script reports such dates as
 * LATENT and does not fail on them. Knowing which six they are is the value —
 * they are listed on every run.
 *
 * A date far in the past or far in the future is fine either way: 2099 asserts
 * what it means today and in a decade. The dangerous band is one borrowing
 * cycle wide — long enough that "obviously in the future" still feels true
 * when it is written, short enough that it arrives.
 *
 * WHEN IT FIRES, THE ANSWER IS USUALLY ONE OF TWO THINGS
 * -----------------------------------------------------
 *   1. The assertion is about ORDERING or BEHAVIOUR. Anchor it relative to now
 *      (`new Date(Date.now() - 24 * HOUR)`), as audit-trail.service.spec.ts
 *      does. Then it tests the same thing in any month.
 *   2. The assertion is about a FIXED point in time. Move it far enough out that
 *      it cannot expire: 2099, not 2027.
 *
 * A THIRD OPTION, AND WHY IT NEEDS A REASON
 * -----------------------------------------
 * Some dates genuinely must sit near a period the service computes, and moving
 * them breaks the test. Those are exempted in scripts/date-bomb-exemptions.json
 * by file and date, with a sentence explaining why the proximity is
 * intentional. An exemption that stops matching fails the run, so the list
 * cannot rot into a shrug. It ships EMPTY on purpose: when written, no date in
 * the tree actually needed one — the only near dates were in specs that freeze
 * their own clock. The mechanism exists so the first legitimate exception has
 * somewhere to go other than a rule someone deletes.
 *
 * WHAT THIS DOES *NOT* DO
 * -----------------------
 * It does not verify that your dates agree with each other — a spec that seeds
 * December and queries November is internally consistent enough to pass this
 * and still be broken (that is precisely how the ESG bug happened). It is a
 * tripwire for the common shape, not a proof of temporal correctness. Treat a
 * green run as "no fixture is about to expire", not "this spec is sound".
 *
 * USAGE
 *   node scripts/date-bomb-audit.mjs                 # report
 *   node scripts/date-bomb-audit.mjs --check         # CI: fail on regressions
 *   node scripts/date-bomb-audit.mjs --format json
 *   node scripts/date-bomb-audit.mjs --today 2026-12-02   # deterministic tests
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');          // backend/
const SRC = join(ROOT, 'src');

/**
 * Days AHEAD of today that count as "about to expire".
 *
 * Only the future matters as a bomb: a date in the past is a legitimate frozen
 * fixture, and there are 579 of those in this tree. What breaks a suite is a
 * date that CROSSES the wall clock while nobody is looking, so the horizon is
 * one-sided.
 *
 * 400, not 180. The pairing of this constant with its own comment was once a
 * contradiction — the comment argued for 180 while the code said 400 — so the
 * reasoning is now written down against the value that actually ships.
 *
 * 400 covers a full calendar year plus slack, which is what a fixture author
 * means by "obviously in the future". The alternative, 180, is quieter: an
 * earlier draft at 180 reported 27 hits, and every one was a false positive.
 * Once the two-tier rule landed (see scan()), the honest number of dates that
 * can actually fail is ZERO at any horizon, so the width of the net costs
 * nothing and catches the "written a year ahead" mistake, which is the exact
 * shape of clients.service.spec.ts (`contractEnd: 2027-01-01`).
 *
 * The cost of a wider horizon is only paid in the LATENT list, which is
 * reported and not enforced. Six lines of output buys a year of warning.
 */
export const HORIZON_DAYS = 400;

/**
 * Reads the actual wall clock: `new Date()` with no argument, or `Date.now()`.
 *
 * A spec that installs fake timers is NOT reading the wall clock even though it
 * contains `new Date()` — `jest.useFakeTimers().setSystemTime(...)` replaces the
 * source of time, which is exactly the correct fix for this bug class.
 * `maintenance.service.spec.ts` does this around its 2027 fixtures, and a first
 * version of this detector flagged it anyway.
 */
const WALL_CLOCK = /new Date\(\s*\)|Date\.now\(\s*\)/;

/** The spec installs its own clock, so the real one cannot move anything. */
const FROZEN_CLOCK = /useFakeTimers|setSystemTime|jest\.setSystemTime|\bfakeTimers\b/;

/** Strips comments so a mention in prose does not count as reading the clock. */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/** Does this spec depend on the real clock? */
export function readsWallClock(source) {
  const code = stripComments(source);
  if (FROZEN_CLOCK.test(code)) return false;   // it replaces the source of time
  return WALL_CLOCK.test(code);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * An ISO date literal, as it appears in a spec: inside quotes, optional time.
 * Deliberately strict — `YYYY-MM-DD` with optional `THH:MM(:SS)?(.mmm)?Z?`.
 */
const ISO_DATE = /['"`](\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?Z?)?['"`]/g;

/** `new Date(2027, 0, 1)` — the numeric-constructor form, equally dateable. */
const NUMERIC_DATE = /new Date\(\s*(\d{4})\s*,\s*(\d{1,2})\s*(?:,\s*\d{1,2}\s*)?\)/g;

function specFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) specFiles(p, out);
    else if (entry.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

/**
 * UTC midnight for a Y/M/D that came out of a literal — or NaN.
 *
 * `Date.UTC` NORMALISES: month 13 becomes January of the next year, and day 45
 * spills into the following month. A first version of this script called
 * `Date.UTC(2026, 12, 45)` on the literal `2026-13-45` and reported it as a
 * plausible fixture date 74 days out. Gate the ranges before trusting it.
 */
function utc(y, m, d) {
  const yy = Number(y);
  const mm = Number(m);
  const dd = Number(d);
  if (!(mm >= 1 && mm <= 12)) return NaN;
  if (!(dd >= 1 && dd <= 31)) return NaN;
  const ts = Date.UTC(yy, mm - 1, dd);
  // Round-trip: a date that did not survive normalisation was never a date.
  return new Date(ts).getUTCDate() === dd ? ts : NaN;
}

/**
 * Every date literal in a source file that is within the horizon of `today`.
 * Returns {file, line, column, text, daysAway} for each.
 */
export function findDateBombs(source, today) {
  const found = [];
  const lines = source.split('\n');
  const lineOf = (idx) => source.slice(0, idx).split('\n').length;

  const consider = (match, year, month, day, text) => {
    const ts = utc(year, month, day);
    if (!Number.isFinite(ts)) return;              // e.g. 2026-13-45
    const daysAway = Math.round((ts - today) / DAY_MS);
    if (daysAway > HORIZON_DAYS) return;  // far enough ahead to be a real fixture
    if (daysAway < 0) return;             // past: frozen, and stable
    const line = lineOf(match.index);
    found.push({
      line,
      column: match.index - source.lastIndexOf('\n', match.index - 1),
      text: text ?? (lines[line - 1] ?? '').trim(),
      date: `${year}-${month}-${day}`,
      daysAway,
    });
  };

  let m;
  ISO_DATE.lastIndex = 0;
  while ((m = ISO_DATE.exec(source))) consider(m, m[1], m[2], m[3], m[0]);
  NUMERIC_DATE.lastIndex = 0;
  while ((m = NUMERIC_DATE.exec(source))) {
    const month = String(Number(m[2]) + 1).padStart(2, '0');
    consider(m, m[1], month, '01', m[0]);
  }
  return found;
}

/**
 * Exemptions live in a sibling JSON file so that adding one is a reviewable
 * diff, not a quiet edit inside a scanner.
 *
 * Shape: { "<path below src/>": { "<YYYY-MM-DD>": "<why this date must be near now>" } }
 */
export function loadExemptions(file = join(ROOT, 'scripts', 'date-bomb-exemptions.json')) {
  if (!existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  // `_comment` and friends document the format. JSON has no comments, and a
  // first version treated every one of them as a stale exemption — thirteen
  // findings, all of them the file explaining itself. Any `_`-prefixed key is
  // prose, not policy.
  return Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_')));
}

/**
 * Scan the tree. Returns { bombs, used } where `used` records which exemptions
 * actually matched a finding, so stale entries can be reported.
 */
export function scan({ today = Date.now(), src = SRC, exemptions } = {}) {
  const ex = exemptions ?? loadExemptions();
  const bombs = [];
  const used = new Set();

  for (const file of specFiles(src)) {
    const rel = relative(src, file).split('\\').join('/');
    const source = readFileSync(file, 'utf8');
    const findings = findDateBombs(source, today);
    if (!findings.length) continue;

    // Condition 2. A near date only becomes a bomb if the file can be affected
    // by the passage of time.
    //
    // Only `readsWallClock` decides this. An earlier version also tested
    // CLOCK_PIN (`now:`, `asOf:`, `today:`) here — but it sat behind the same
    // `!clock` guard, so it could only ever turn a real finding into a
    // silent skip. A spec that passes `now: new Date()` reads the clock and is
    // genuinely at risk; letting a `now:` key suppress it was wrong. Removed
    // rather than left to look like a second condition.
    const clock = readsWallClock(source);

    for (const f of findings) {
      const key = `${rel}::${f.date}`;
      if (ex[rel]?.[f.date]) {
        used.add(key);
        continue;
      }
      bombs.push({ file: rel, ...f, readsWallClock: clock });
    }
  }

  // An exemption that matches nothing is a decision nobody can argue with any
  // more: the date moved, or the spec was deleted. Either way, remove it.
  const stale = [];
  for (const [rel, dates] of Object.entries(ex)) {
    for (const date of Object.keys(dates)) {
      if (!used.has(`${rel}::${date}`)) stale.push({ file: rel, date, reason: dates[date] });
    }
  }

  return { bombs, stale, scanned: specFiles(src).length };
}

// ── CLI ────────────────────────────────────────────────────────────────────
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  // An unrecognised --format used to fall through to TEXT output, which reads
  // like success to anything expecting JSON. Say so instead of guessing.
  const formatIdx = args.indexOf('--format');
  const format = formatIdx === -1 ? 'text' : args[formatIdx + 1];
  if (format !== 'text' && format !== 'json') {
    console.error(`date-bomb-audit: --format must be text or json (got ${format ?? 'nothing'})`);
    process.exit(2);
  }
  const asJson = format === 'json';
  const todayArg = args.includes('--today') ? args[args.indexOf('--today') + 1] : null;
  const today = todayArg ? Date.parse(`${todayArg}T00:00:00Z`) : Date.now();

  if (Number.isNaN(today)) {
    console.error(`date-bomb-audit: --today must be YYYY-MM-DD (got ${todayArg})`);
    process.exit(2);
  }

  const { bombs, stale, scanned } = scan({ today });

  // Partitioned ONCE, before any branch reads it. A first version declared these
  // after the JSON branch, and `--format json --check` threw
  // "Cannot access 'live' before initialization" — a crash, not a verdict. It
  // exited 1 by accident (an uncaught throw), which would have been read as a
  // failing guard rather than a broken one.
  const live = bombs.filter((b) => b.readsWallClock);
  const latent = bombs.filter((b) => !b.readsWallClock);
  const failing = live.length > 0 || stale.length > 0;

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          scanned,
          horizonDays: HORIZON_DAYS,
          // `bombs` kept as the union so existing consumers do not break, with
          // the tier exposed per item via readsWallClock.
          bombs,
          live: live.length,
          latent: latent.length,
          stale,
        },
        null,
        2,
      ),
    );
    process.exit(check && failing ? 1 : 0);
  }

  if (!bombs.length && !stale.length) {
    console.log(`date-bomb-audit: ${scanned} spec files, no fixture dates within ${HORIZON_DAYS} days of today.`);
    process.exit(0);
  }

  if (live.length) {
    console.error(
      `\ndate-bomb-audit: ${live.length} fixture date(s) that WILL start failing on their own.\n` +
        `  The spec reads the real clock, so these dates cross over while nobody is looking:\n`,
    );
    for (const b of live) console.error(`  ${b.file}:${b.line}  ${b.date} (in ${b.daysAway}d)\n      ${b.text}`);
    console.error(
      `\n  Fix: pin the clock (jest.useFakeTimers().setSystemTime), anchor relative to now\n` +
        `  (see audit-trail.service.spec.ts), or move the date to 2099.\n`,
    );
  }

  if (latent.length) {
    // Grouped by file. Flat, this was 33 lines of output on the shipped tree and
    // nobody reads a wall; by file it is 11 and the nearest date per file is the
    // only thing that matters for triage. Per-line detail stays in --format json.
    const byFile = new Map();
    for (const b of latent) {
      const cur = byFile.get(b.file) ?? { count: 0, nearest: b };
      cur.count += 1;
      if (b.daysAway < cur.nearest.daysAway) cur.nearest = b;
      byFile.set(b.file, cur);
    }
    console.error(
      `\ndate-bomb-audit: ${latent.length} near-future fixture date(s) across ${byFile.size} spec(s) that do\n` +
        `  NOT read the real clock. Harmless today — reported so the next reviewer knows they were\n` +
        `  considered, not missed. They become real if the spec ever starts driving a clock-reading\n` +
        `  service, which is exactly how driver-compliance broke with no clock in the spec at all.\n`,
    );
    for (const [file, { count, nearest }] of [...byFile].sort(
      (a, b) => a[1].nearest.daysAway - b[1].nearest.daysAway,
    )) {
      const suffix = count > 1 ? `  (+${count - 1} more)` : '';
      console.error(`  ${file}  nearest ${nearest.date} in ${nearest.daysAway}d${suffix}`);
    }
  }

  if (stale.length) {
    console.error(`\ndate-bomb-audit: ${stale.length} stale exemption(s) that no longer match anything:\n`);
    for (const s of stale) console.error(`  ${s.file}  ${s.date}  "${s.reason}"`);
    console.error(`\n  Remove them, or the list becomes a place things go to be forgotten.\n`);
  }

  process.exit(check && failing ? 1 : 0);
}
