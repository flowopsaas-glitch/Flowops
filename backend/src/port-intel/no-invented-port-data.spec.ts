import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The class of defect this whole change exists to kill, held shut by a test.
 *
 * THE DEFECT
 * ----------
 * `AFRICAN_PORTS` carried a hand-typed `avgWaitDays` per port. The tracking
 * endpoint read it, derived a `vesselQueue` by multiplying it by three, derived
 * a `congestionLevel` by re-thresholding it, and stamped
 * `lastUpdated: new Date().toISOString()`. Four fields, all of them saying
 * "measured just now", none of them measured, ever. It survived review because
 * every individual value looked plausible.
 *
 * A single assertion on a single number would not stop this returning. What
 * stops it is a scan of the source, because the defect is a *shape* of code, not
 * a value: a static port table that also carries a congestion figure.
 *
 * These are cheap text assertions on purpose. They run in milliseconds, they
 * fail with a file name and a line, and they cannot be satisfied by a value that
 * happens to look right.
 */

const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

/** Block and line comments removed, so a scan tests code rather than prose. */
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'])\/\/[^\n]*/g, '$1');

/**
 * The source of one method, up to its closing brace.
 *
 * Brace-counted rather than sliced at the first `\n  }`, because that cut landed
 * mid-method and made the assertion vacuous exactly where it mattered.
 */
const methodBody = (src: string, signature: string): string => {
  const start = src.indexOf(signature);
  if (start < 0) throw new Error(`${signature} not found`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced braces after ${signature}`);
};

const VESSEL_TRACKING = '../forwarding/vessel-tracking.service.ts';
const PORT_INTEL_SERVICE = './port-intel.service.ts';
const PROVIDER = './datadocked.provider.ts';

describe('no invented port data — the static congestion figure cannot come back', () => {
  it('the port coordinate table does not carry a wait figure', () => {
    const src = read(VESSEL_TRACKING);
    const table = src.slice(src.indexOf('const AFRICAN_PORTS'), src.indexOf('};', src.indexOf('const AFRICAN_PORTS')));

    expect(table.length).toBeGreaterThan(500);
    // The field itself, not just its use: if it is back in the type, someone can
    // read it again.
    expect(table).not.toMatch(/avgWaitDays/);
    expect(table).not.toMatch(/congestion/i);
  });

  it('vessel-tracking never derives a vessel count from a wait figure', () => {
    // Comments are stripped first: the old fabrication is *described* in a
    // comment explaining why it went, and a scan that cannot tell code from
    // prose fails on its own documentation.
    const code = stripComments(read(VESSEL_TRACKING));

    // The exact line that was there: a queue invented by tripling the wait.
    expect(code).not.toMatch(/avgWaitDays\s*\*\s*3/);

    // No `|| 0` on a nullable wait. `?? 0` means "no reading, no buffer" and
    // keeps the null visible on the payload; `|| 0` collapses "unknown" into a
    // real zero, which an operator reads as "no congestion" rather than "no
    // measurement" — the same lie in a smaller place.
    expect(code).not.toMatch(/avgWaitDays\s*\|\|\s*0/);

    // The general shape, and the one that matters: a *vessel/queue* quantity may
    // never be computed from a wait figure. Multiplying a wait by 86_400_000 is
    // a days→ms conversion, and scaling it into a 0-100 risk score is a scoring
    // decision — both are fine. Turning it into "how many ships are waiting" is
    // an invented observation.
    // THE SCAN MUST PROVE IT READ THE FILE. This used to assert that at least
    // one `avgWaitDays`-multiplying line existed — which made the test pass only
    // while a multiplication was present, and fail the moment the last one was
    // removed for being wrong. A vacuity guard has to check the thing it depends
    // on (we opened the right file), not a property of the code under test.
    expect(code.length).toBeGreaterThan(2_000);
    expect(code).toContain('class VesselTrackingService');

    const lines = code.split('\n').filter((l) => /avgWaitDays/.test(l) && /\*/.test(l) && !/86_400_000/.test(l));
    for (const line of lines) {
      expect(line).not.toMatch(/queue|vessel/i);
    }

    // And the field that carries the count must come from the observation.
    const mapper = methodBody(code.replace(/^/, ''), 'private toPortCongestion');
    expect(mapper).toMatch(/vesselQueue:\s*reading\.source === 'static' \? null : reading\.vesselsInPort/);
  });

  it('every congestion response is stamped with where it came from', () => {
    const src = read(VESSEL_TRACKING);
    const mapper = src.slice(src.indexOf('private toPortCongestion'), src.indexOf('};', src.indexOf('private toPortCongestion')));
    expect(mapper).toContain('source: reading.source');
    expect(mapper).toContain('sampleSize: reading.sampleSize');
    expect(mapper).toContain('lastUpdated: reading.fetchedAt.toISOString()');
  });

  it('the provider is never constructed with a hard-coded key', () => {
    const src = read(PROVIDER);
    // A key belongs in the environment, not in the source. This is a scan for a
    // literal assignment, which is what a hurried fix looks like.
    expect(src).not.toMatch(/x-api-key['"]?\s*:\s*['"][A-Za-z0-9]{16,}/);
    expect(src).toMatch(/this\.config\.get<string>\('DATADOCKED_API_KEY'\)/);
  });

  it('the fallback is labelled static and reports no sample', () => {
    const src = read(PORT_INTEL_SERVICE);
    const fallback = src.slice(src.indexOf('private staticFallback'), src.indexOf('\n  }', src.indexOf('private staticFallback')));
    expect(fallback).toContain("source: 'static'");
    expect(fallback).toContain('avgWaitDays: null');
    expect(fallback).toContain('sampleSize: 0');
  });

  it('the static baseline is exposed as a labelled field, never as the measurement', () => {
    const src = read(PORT_INTEL_SERVICE);
    // The old numbers survive — as `staticBaselineDays`, a different name, so no
    // caller can mistake one for the other.
    expect(src).toContain('staticBaselineDays');
    expect(src).toMatch(/avgWaitDays: null,/);
  });

  it('one place decides freshness, so a stale reading cannot be shown as current', () => {
    const src = read(PORT_INTEL_SERVICE);
    const occurrences = src.match(/now\.getTime\(\)\s*-\s*(?:at|cached\.at)\s*</g) ?? [];
    // A mutation test proved two copies of this predicate: breaking one left
    // every test green. One expression, or the guard is decorative.
    expect(occurrences).toHaveLength(1);
  });

  it('the risk sweep reads a reading, not the static baseline', () => {
    // The regression this pins: pointing the 6-hourly sweep at the static
    // reading made its CRITICAL branch unreachable — risk scores silently
    // stopped updating and nothing failed. A static reading always has
    // `avgWaitDays: null`, so a sweep that reads one can never fire.
    const code = stripComments(read(VESSEL_TRACKING));
    const sweep = methodBody(code, 'async monitorInTransitVessels()');
    expect(sweep).toContain('peekPortCongestion');
    expect(sweep).not.toContain('getStaticPortCongestion');
    // And it must not spend a credit per file.
    expect(sweep).not.toMatch(/getPortCongestion\(/);
    expect(sweep).not.toContain('refresh: true');
  });

  it('the read path cannot reach the network', () => {
    const src = read(PORT_INTEL_SERVICE);
    const body = methodBody(src, 'readCached(');
    expect(body).not.toContain('fetchInto');
    expect(body).not.toContain('this.provider');
  });
});
