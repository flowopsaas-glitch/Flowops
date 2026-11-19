#!/usr/bin/env node
/**
 * API contract audit — does every endpoint the frontend calls actually exist?
 *
 * WHY THIS EXISTS
 *
 * The shipped clients make ~740 API calls covering ~570 distinct paths (the
 * tenant web app, and the driver portal PWA on top). The backend exposes ~1000
 * route patterns. Nothing connected them.
 *
 * Every unit test on both sides passes if a route is renamed, because the
 * frontend tests mock the API client and the backend tests call the controller
 * directly. The first thing that notices is a customer: the page renders, the
 * fetch 404s, the error toast says "Something went wrong" — and the route it
 * asked for no longer exists. This is not hypothetical in this repo: the
 * `ownerCommercial` client once shipped with a wrong id type because *nothing
 * imported it*, so nothing type-checked it (see the header of
 * `frontend/src/lib/ownerCommercial.ts`). A path string is a string literal;
 * `tsc` cannot see it, and `eslint` will not either.
 *
 * So this scanner parses the route table out of the decorators and the call
 * sites out of the client, normalises both, and compares them.
 *
 * WHAT IT CATCHES
 *
 *   MISSING_ROUTE   the frontend calls a path that no controller serves.
 *   METHOD_MISMATCH the path exists, but not for that verb — a GET where the
 *                   backend only has a POST 405s, and looks the same to a user.
 *   STALE_BASELINE  an allowlisted exception that is no longer needed. Left
 *                   alone, these accumulate into a list nobody reads, and the
 *                   next real gap hides inside it.
 *
 * Routes with no frontend caller are reported as information, never as a
 * failure: a public API, a webhook receiver, a driver-portal PWA route and a
 * mobile client all legitimately have no web call site.
 *
 * WHAT IT DELIBERATELY DOES NOT CATCH
 *
 * Two shapes cannot be read statically, and both are COUNTED rather than
 * guessed at — guessing produces false positives, and a guard that cries wolf
 * is deleted inside a week:
 *
 *   unreadable  the path argument is not a literal and not a module constant,
 *               e.g. `api.post(endpoint, body)` or `api.post(m.url)`. Three
 *               call sites today; `--show-unreadable` lists them.
 *   opaque      a template literal with an interpolation glued into the middle
 *               of a segment, e.g. `/x/${id}-suffix`. Zero today.
 *
 * A module-level `const ENDPOINT = '/path'` IS followed, because that idiom is
 * common and refusing to read it would leave real call sites unchecked.
 *
 * Route decorators are also reconciled against the file they came from: Nest
 * accepts `@Controller({ path, version })`, `@Sse()` and arguments on the next
 * line, none of which this parser reads. If one ever appears, the count of
 * decorators seen and the count parsed stop matching and the run FAILS with the
 * file named — because the alternative is announcing "every call resolves"
 * while a route it never looked at serves them. JSDoc examples are stripped
 * first, so `@Get('me')` in a comment neither counts nor fakes a route.
 *
 * Usage:
 *   node scripts/api-contract-audit.mjs                 # human report
 *   node scripts/api-contract-audit.mjs --check         # exit 1 on any finding
 *   node scripts/api-contract-audit.mjs --format json   # machine-readable
 *   node scripts/api-contract-audit.mjs --show-unused   # list uncalled routes
 *   node scripts/api-contract-audit.mjs --show-unreadable  # list calls it cannot read
 *   node scripts/api-contract-audit.mjs --frontend-root <dir>   # repeatable
 *
 * Two clients are scanned by default: the admin/tenant web app and the driver
 * portal PWA. The driver portal matters most in a way that is easy to miss — a
 * broken path there fails at the roadside, on a phone, with no console open.
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');

const argValue = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const BACKEND_ROOT = argValue('--backend-root', join(REPO_ROOT, 'backend', 'src'));

/** Every `--frontend-root` given, else every client that exists in this repo. */
const FRONTEND_ROOTS = (() => {
  const given = [];
  process.argv.forEach((arg, i) => {
    if (arg === '--frontend-root' && process.argv[i + 1]) given.push(process.argv[i + 1]);
  });
  if (given.length) return given;
  return [join(REPO_ROOT, 'frontend', 'src'), join(REPO_ROOT, 'driver-portal', 'src')].filter(
    (dir) => existsSync(dir),
  );
})();
const BASELINE_PATH = argValue('--baseline', join(HERE, 'api-contract-baseline.json'));
const FORMAT = argValue('--format', 'table');
const CHECK = process.argv.includes('--check');

/** Route verbs Nest exposes. `@All` is recorded separately — it answers any verb. */
const VERBS = ['Get', 'Post', 'Put', 'Patch', 'Delete', 'Options', 'Head', 'All'];

/** Source trees never worth walking. */
const SKIP = /node_modules|[\\/]dist[\\/]|[\\/]\.git[\\/]|[\\/]coverage[\\/]/;

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (SKIP.test(full)) continue;
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(full) && !/\.(spec|test)\.tsx?$/.test(full)) out.push(full);
  }
  return out;
}

// ── Normalisation ───────────────────────────────────────────────────────────
//
// A path becomes an array of segments. A segment that is a route parameter
// (`:id`, `:id?`) becomes '*'. So does a template interpolation that occupies a
// whole segment. Matching then ignores parameter NAMES — `/carriers/:id/rates`
// and `/carriers/:carrierId/rates` are the same route, and treating them as
// different would produce noise on every call.

const WILDCARD = '*';

function toSegments(path) {
  return path
    .split('?')[0]
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => (s.startsWith(':') || s === WILDCARD ? WILDCARD : s));
}

function segmentsCompatible(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === WILDCARD || b[i] === WILDCARD) continue;
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const pathOf = (segments) => '/' + segments.join('/');

// ── Backend: decorators → route table ───────────────────────────────────────

function parseBackend(routes, unparsed) {
  for (const file of walk(BACKEND_ROOT)) {
    const source = readFileSync(file, 'utf8');
    const lines = source.split('\n');

    // Reconcile what was read against what is actually in the file. Nest also
    // accepts `@Controller({ path: 'x', version: '1' })`, `@Sse()` and
    // decorators whose argument sits on the next line. None of those appear in
    // this codebase today; if one ever does, the parser would skip the route
    // and the audit would quietly claim coverage it does not have. Counting
    // tokens per file turns that into a failure with a file name attached.
    //
    // Comments are stripped first: JSDoc examples like `@Get('me')` are
    // documentation, not routes, and counting them would fail the build on a
    // file that has no controller in it at all.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    const controllerTokens = (code.match(/@Controller\s*\(/g) ?? []).length;
    const verbTokens = (
      code.match(/@(?:Get|Post|Put|Patch|Delete|Options|Head|All|Sse)\s*\(/g) ?? []
    ).length;
    let controllersParsed = 0;
    let routesParsed = 0;

    let controller = null;
    let controllerLine = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // A commented-out route is not a route. Parsing one would make the audit
      // accept a call site nothing actually serves.
      const trimmed = line.trim();
      if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue;

      const ctrl = line.match(/@Controller\(\s*(?:'([^']*)'|"([^"]*)")?\s*\)/);
      if (ctrl) {
        controller = ctrl[1] ?? ctrl[2] ?? '';
        controllerLine = i + 1;
        controllersParsed += 1;
        continue;
      }
      if (controller === null) continue;

      const verbRe = new RegExp(`@(${VERBS.join('|')})\\(\\s*(?:'([^']*)'|"([^"]*)")?\\s*\\)`);
      const m = line.match(verbRe);
      if (!m) continue;

      const verb = m[1];
      const sub = m[2] ?? m[3] ?? '';
      const full = '/' + [controller, sub].filter((p) => p && p.length > 0).join('/');
      routes.push({
        method: verb === 'All' ? 'ALL' : verb.toUpperCase(),
        segments: toSegments(full),
        path: pathOf(toSegments(full)),
        file: relative(REPO_ROOT, file),
        line: i + 1,
        controllerLine,
      });
      routesParsed += 1;
    }

    for (const [kind, seen, parsed] of [
      ['@Controller', controllerTokens, controllersParsed],
      ['route decorator', verbTokens, routesParsed],
    ]) {
      if (seen > parsed) {
        unparsed.push({ kind, seen, parsed, file: relative(REPO_ROOT, file), missing: seen - parsed });
      }
    }
  }
  return routes;
}

// ── Frontend: client calls → expected routes ────────────────────────────────
//
// The heuristic is deliberately anchored on a path literal that starts with '/',
// which is what every call site in this codebase does. Matching bare `get(` /
// `post(` without the leading slash would pick up unrelated helpers and produce
// false positives, and false positives are how a guard dies.

const VERB_BY_HELPER = {
  'api.get': 'GET', 'api.post': 'POST', 'api.put': 'PUT',
  'api.patch': 'PATCH', 'api.delete': 'DELETE',
  apiGet: 'GET', apiPost: 'POST',
  get: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', del: 'DELETE',
  ownerFetch: 'GET', apiFetch: 'GET', apiFetchText: 'GET',
};

/**
 * The call site, up to the opening quote of the first argument. The literal is
 * then read character-by-character by `readStringLiteral` rather than by a
 * character class: a naive `[^`]+` stops at the first nested backtick, and this
 * codebase builds query strings inside template literals —
 *
 *   api.get(`/rail/consignments${qs ? `?${qs}` : ''}`)
 *
 * A truncated capture turned that into the nonsense path
 * `/rail/consignments${qs ? `` which then "failed" the audit. A guard that
 * misreads its own inputs is worse than no guard: it teaches people to add
 * exceptions.
 */
const STRONG_CALL_RE = new RegExp(
  String.raw`\b(api\.(?:get|post|put|patch|delete)|ownerFetch|apiFetchText|apiFetch|apiGet|apiPost)\s*(?:<[^>()]*>)?\s*\(\s*`,
  'g',
);

/**
 * The bare convenience helpers exported by `api/client.ts` (`get`, `post`, ...).
 *
 * These names are ordinary words, so they only count when the first argument is
 * a path literal — `params.get('page')` and `map.get(key)` are not API calls,
 * and the lookbehind keeps `api.get(` from being counted twice. A bare helper
 * called with a computed argument is therefore not reported: the ambiguity
 * would swamp the finding with noise from non-client code.
 */
const WEAK_CALL_RE = new RegExp(
  String.raw`(?<![\w.$])(del|get|post|put|patch)\s*(?:<[^>()]*>)?\s*\(\s*(?=[\`'"])`,
  'g',
);

const MARKER = '\u0000';

/**
 * Read a JS string literal starting at `start` (which must be the quote).
 *
 * Returns { value, end } where every `${...}` in a template literal has been
 * collapsed to a single marker character — balanced, with nested braces and
 * nested strings of every quote type skipped correctly.
 *
 * WHY COLLAPSE RATHER THAN CAPTURE RAW
 *
 * This codebase builds query strings inside template literals:
 *
 *   api.get(`/rail/consignments${qs ? `?${qs}` : ''}`)
 *
 * Capturing the raw text and splitting on `?` afterwards cuts the string in the
 * middle of the ternary and yields the nonsense path `/rail/consignments${qs `.
 * Splitting must happen only after interpolations are gone. Returns null on an
 * unterminated literal — a parse it cannot trust is skipped, not guessed.
 */
function readStringLiteral(src, start) {
  const quote = src[start];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;

  let i = start + 1;
  let out = '';

  while (i < src.length) {
    const c = src[i];

    if (c === '\\') { out += src[i + 1] ?? ''; i += 2; continue; }
    if (c === quote) return { value: out, end: i + 1 };

    if (quote === '`' && c === '$' && src[i + 1] === '{') {
      const next = skipInterpolation(src, i);
      if (next === -1) return null;
      out += MARKER;
      i = next;
      continue;
    }

    out += c;
    i += 1;
  }
  return null;
}

/** Index just past the `}` that closes the `${` at `start`. -1 if unbalanced. */
function skipInterpolation(src, start) {
  let i = start + 2;
  let depth = 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '"' || c === "'" || c === '`') {
      const nested = readStringLiteral(src, i);
      if (!nested) return -1;
      i = nested.end;
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/**
 * Turn a literal (with markers) into segments.
 *
 *   `/waybills/\0`            → ['waybills', '*']      an id in its own segment
 *   `/rail/changes\0`         → ['rail', 'changes']    the query-string idiom
 *   `/x/\0abc`                → opaque                  unreadable; skipped
 *
 * The last case is the honest one: a path assembled from a value that is not a
 * literal cannot be checked statically, so it is counted rather than guessed.
 */
function readCallPath(value) {
  const clean = value.split('?')[0];
  const segments = [];
  let opaque = false;

  for (const seg of clean.split('/')) {
    if (seg.length === 0) continue;
    if (seg === MARKER) { segments.push(WILDCARD); continue; }

    const first = seg.indexOf(MARKER);
    if (first === -1) { segments.push(seg); continue; }

    // A marker at the very end is a glued query string, not part of the path.
    if (first === seg.length - 1) { segments.push(seg.slice(0, -1)); continue; }

    opaque = true;
    segments.push(WILDCARD);
  }

  return { segments: segments.filter((s) => s.length > 0 || s === WILDCARD), opaque };
}

/** Scan one file, appending readable call sites to `calls`. Returns the opaque count. */
function scanFile(file, client, calls, dynamics) {
  const src = readFileSync(file, 'utf8');

  // Precompute line offsets so a finding can point at a real line.
  const lineStarts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') lineStarts.push(i + 1);
  const lineOf = (index) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  // Module-level `const ENDPOINT = '/path'` is common enough that refusing to
  // read it would leave real call sites unchecked. Only a single, plain string
  // assignment is resolved — an expression is not guessed at.
  const constants = new Map();
  for (const cm of src.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?=\s*(['"`])([^'"`]*)\2/g)) {
    constants.set(cm[1], cm[3]);
  }

  let opaque = 0;
  let dynamic = 0;

  const record = (helper, literal, index) => {
    const raw = literal.value.trim();
    if (!raw.startsWith('/')) return;

    const parsed = readCallPath(raw);
    if (parsed.segments.length === 0) return;
    if (parsed.opaque) { opaque += 1; return; }

    // `apiFetch('/x', { method: 'POST' })` — honour a literal method override.
    let method = VERB_BY_HELPER[helper] ?? 'GET';
    if (helper === 'apiFetch' || helper === 'ownerFetch' || helper === 'apiFetchText') {
      const override = src.slice(index, index + 400).match(/method:\s*['"]([A-Za-z]+)['"]/);
      if (override) method = override[1].toUpperCase();
    }

    calls.push({
      method,
      segments: parsed.segments,
      path: pathOf(parsed.segments),
      file: relative(REPO_ROOT, file),
      line: lineOf(index),
      helper,
      client,
    });
  };

  /** Follow an identifier back to a module-level string constant, if there is one. */
  const fromIdentifier = (index) => {
    const ident = src.slice(index, index + 120).match(/^([A-Za-z_$][\w$]*)\s*[,)]/);
    const known = ident ? constants.get(ident[1]) : undefined;
    return known === undefined ? null : { value: known, end: index };
  };

  for (const re of [STRONG_CALL_RE, WEAK_CALL_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      const helper = m[1];
      const literal = readStringLiteral(src, re.lastIndex);

      if (literal) { record(helper, literal, m.index); continue; }

      // Only the explicit client names are trusted to mean "API call" when the
      // argument is not a literal; a bare `get(...)` is far too common.
      if (re !== STRONG_CALL_RE) continue;

      // `async function ownerFetch(path: string, ...)` declares a helper; it
      // does not call an endpoint.
      if (/\bfunction\s+$/.test(src.slice(Math.max(0, m.index - 20), m.index))) continue;

      const resolved = fromIdentifier(re.lastIndex);
      if (resolved) { record(helper, resolved, m.index); continue; }

      dynamic += 1;
      dynamics.push({ helper, file: relative(REPO_ROOT, file), line: lineOf(m.index), client });
    }
  }

  return { opaque, dynamic };
}

function parseFrontend(calls, dynamics) {
  let opaqueCount = 0;
  let dynamicCount = 0;
  const clients = [];

  for (const root of FRONTEND_ROOTS) {
    // `frontend/src` -> "frontend"; `driver-portal/src` -> "driver-portal";
    // a root given without the `src` level keeps its own name.
    const parts = root.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
    const last = parts[parts.length - 1] ?? root;
    const client = last === 'src' ? parts[parts.length - 2] ?? last : last;
    const before = calls.length;

    for (const file of walk(root)) {
      // The client module defines `get`/`post`/... and forwards a `url`
      // parameter — reading that as a call site would manufacture nine
      // permanently-unreadable findings and teach people to ignore the count.
      if (/[\\/]api[\\/]client\.ts$/.test(file)) continue;

      const counted = scanFile(file, client, calls, dynamics);
      opaqueCount += counted.opaque;
      dynamicCount += counted.dynamic;
    }

    clients.push({ client, callSites: calls.length - before, root: relative(REPO_ROOT, root) });
  }

  return { calls, opaqueCount, dynamicCount, clients };
}

// ── Comparison ──────────────────────────────────────────────────────────────

function compare(routes, calls) {
  const findings = [];
  for (const call of calls) {
    const samePath = routes.filter((r) => segmentsCompatible(r.segments, call.segments));
    if (samePath.length === 0) {
      findings.push({ kind: 'MISSING_ROUTE', ...call });
      continue;
    }
    const sameMethod = samePath.some((r) => r.method === call.method || r.method === 'ALL');
    if (!sameMethod) {
      findings.push({
        kind: 'METHOD_MISMATCH',
        ...call,
        available: [...new Set(samePath.map((r) => r.method))].sort().join(', '),
      });
    }
  }
  return findings;
}

function loadBaseline() {
  if (!existsSync(BASELINE_PATH)) return [];
  try {
    const parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
    return Array.isArray(parsed.exceptions) ? parsed.exceptions : [];
  } catch (err) {
    throw new Error(`baseline ${BASELINE_PATH} is not valid JSON: ${err.message}`);
  }
}

// ── Report ──────────────────────────────────────────────────────────────────

function main() {
  const unparsed = [];
  const routes = parseBackend([], unparsed);
  const dynamics = [];
  const { calls, opaqueCount, dynamicCount, clients } = parseFrontend([], dynamics);
  const findings = compare(routes, calls);

  // Apply the exception list, keyed by method + path. An entry that matches
  // nothing is itself a finding: a baseline that cannot rot is a baseline
  // someone will keep current.
  const baseline = loadBaseline();
  const usedExceptions = new Set();
  const unexplained = findings.filter((f) => {
    const key = `${f.method} ${f.path}`;
    const hit = baseline.findIndex((e) => `${e.method} ${e.path}` === key);
    if (hit === -1) return true;
    usedExceptions.add(key);
    return false;
  });
  const staleBaseline = baseline.filter((e) => !usedExceptions.has(`${e.method} ${e.path}`));

  const calledPaths = new Set(calls.map((c) => c.path));
  const uncalledRoutes = routes.filter((r) => !calledPaths.has(r.path));

  const summary = {
    backendRoutes: routes.length,
    frontendCallSites: calls.length,
    frontendPaths: calledPaths.size,
    opaqueSkipped: opaqueCount,
    dynamicSkipped: dynamicCount,
    dynamicSites: dynamics,
    unparsedDecorators: unparsed.reduce((n, u) => n + u.missing, 0),
    unparsed,
    clients,
    missingRoute: unexplained.filter((f) => f.kind === 'MISSING_ROUTE').length,
    methodMismatch: unexplained.filter((f) => f.kind === 'METHOD_MISMATCH').length,
    exceptionsUsed: usedExceptions.size,
    staleBaseline: staleBaseline.length,
    uncalledRoutes: uncalledRoutes.length,
  };

  const failed =
    summary.missingRoute + summary.methodMismatch + summary.staleBaseline + summary.unparsedDecorators > 0;

  if (FORMAT === 'json') {
    process.stdout.write(
      JSON.stringify(
        {
          summary,
          findings: unexplained,
          staleBaseline,
          uncalledRoutes: process.argv.includes('--show-unused') ? uncalledRoutes : undefined,
        },
        null,
        2,
      ) + '\n',
    );
  } else {
    console.log('');
    console.log('API contract audit — frontend call sites vs backend routes');
    console.log('');
    console.log(`  backend route patterns   ${summary.backendRoutes}`);
    console.log(`  frontend call sites      ${summary.frontendCallSites}`);
    console.log(`  distinct frontend paths  ${summary.frontendPaths}`);
    for (const c of summary.clients) {
      console.log(`  \u2014 ${c.client.padEnd(23)} ${c.callSites} call sites`);
    }
    console.log(`  opaque (skipped)         ${summary.opaqueSkipped}`);
    console.log(`  unreadable (skipped)     ${summary.dynamicSkipped}  (path not a literal)`);
    console.log(`  allowlisted exceptions   ${summary.exceptionsUsed}`);
    console.log(`  routes with no caller    ${summary.uncalledRoutes}  (informational)`);
    console.log('');

    if (unexplained.length === 0) {
      console.log('  paths: every frontend call site resolves to a route.');
    } else {
      console.log(`  ${unexplained.length} unexplained finding(s):`);
      for (const f of unexplained) {
        if (f.kind === 'MISSING_ROUTE') {
          console.log(`    MISSING_ROUTE    ${f.method} ${f.path}`);
        } else {
          console.log(`    METHOD_MISMATCH  ${f.method} ${f.path}  (route serves ${f.available})`);
        }
        console.log(`                     ${f.file}:${f.line}`);
      }
    }

    if (summary.unparsedDecorators > 0) {
      console.log('');
      console.log(`  ${summary.unparsedDecorators} route decorator(s) could not be parsed — coverage is incomplete:`);
      for (const u of unparsed) console.log(`    ${u.file}: ${u.missing} ${u.kind}(s) not read`);
    }

    if (staleBaseline.length) {
      console.log('');
      console.log(`  ${staleBaseline.length} stale exception(s) — the finding is gone, remove the entry:`);
      for (const e of staleBaseline) console.log(`    ${e.method} ${e.path}`);
    }

    if (dynamicCount && process.argv.includes('--show-unreadable')) {
      console.log('');
      console.log('  call sites whose path is not a literal (not checked):');
      for (const d of dynamics) console.log(`    ${d.helper.padEnd(12)} ${d.file}:${d.line}`);
    }

    if (process.argv.includes('--show-unused')) {
      console.log('');
      console.log('  routes with no web call site:');
      for (const r of uncalledRoutes) console.log(`    ${r.method.padEnd(6)} ${r.path}  (${r.file}:${r.line})`);
    }

    console.log('');
    console.log(failed ? 'api-contract-audit: FAIL' : 'api-contract-audit: OK');
    console.log('');
  }

  if (CHECK && failed) process.exit(1);
}

main();
