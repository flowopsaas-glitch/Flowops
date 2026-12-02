import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Wiring guards for the outbound SSRF control.
 *
 * These assert on SOURCE, not behaviour, and that is deliberate. A behavioural
 * test proves the code does what it does; it cannot notice that a second
 * implementation has appeared, or that one call site quietly stopped calling the
 * guard. Both of those have already happened in this codebase:
 *
 *  - `webhooks` never had the guard at all while `sso` had a good one, because
 *    the primitive was private to a single service;
 *  - after the guard was extracted, `sso` kept its own weakened copy alongside
 *    it, with `family: 4` pinned and two reserved ranges missing.
 *
 * Neither was caught by a unit test. Both are one-line regressions away from
 * returning, and both are cheap to assert here.
 */

// This file lives at src/common/security, so the source tree is two levels up.
const root = join(__dirname, '..', '..');
const read = (relative: string) => readFileSync(join(root, relative), 'utf8');

/** Strip comments so a guard's own documentation cannot trip the assertions. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

describe('outbound guard wiring', () => {
  describe('there is exactly one implementation', () => {
    it.each([
      ['webhooks/webhooks.service.ts'],
      ['sso/sso.service.ts'],
    ])('%s does not hand-roll its own address checks', (file) => {
      const source = stripComments(read(`${file}`));

      // A private copy is how the control drifts: `sso`'s own checker missed
      // 192.0.2.0/24 and 240.0.0.0/4 and had no IPv6 handling at all.
      expect(source).not.toMatch(/function\s+isPublicIpv4/);
      expect(source).not.toMatch(/function\s+isPublicIpv6/);
      expect(source).not.toMatch(/function\s+isValidPublicDnsHostname/);
      // `family: 4` on a lookup is the specific line that made IPv6-only
      // identity providers impossible to configure.
      expect(source).not.toMatch(/family:\s*4/);
    });

    it.each([
      ['webhooks/webhooks.service.ts'],
      ['sso/sso.service.ts'],
    ])('%s builds its dispatcher from the shared factory', (file) => {
      const source = stripComments(read(`${file}`));
      expect(source).toContain('createOutboundDispatcher');
      // A hand-built Agent is a dispatcher without the validating lookup.
      expect(source).not.toMatch(/new\s+Agent\s*\(/);
    });

    it('both callers import the shared module', () => {
      for (const file of ['webhooks/webhooks.service.ts', 'sso/sso.service.ts']) {
        const source = stripComments(read(`${file}`));
        expect(source).toContain("common/security/outbound-url.util");
      }
    });
  });

  describe('every point in time is guarded', () => {
    it('webhooks validates on create, on delivery and on retry', () => {
      const source = stripComments(read('webhooks/webhooks.service.ts'));
      // Three distinct moments, three distinct windows: a bad write, a row that
      // predates the guard, and a row that has aged into the rebind window.
      const calls = source.match(/assertSafeOutboundUrl\(/g) ?? [];
      expect(calls.length).toBeGreaterThanOrEqual(3);
    });

    it('webhooks sends every outbound request through the safe fetch', () => {
      const source = stripComments(read('webhooks/webhooks.service.ts'));
      // A raw `fetch(` here would bypass the redirect refusal, the size ceiling
      // and the connect-time lookup in one keystroke.
      expect(source).not.toMatch(/(?<!safeOutbound)\bfetch\(/);
      const guards = source.match(/safeOutboundFetch\(/g) ?? [];
      expect(guards.length).toBeGreaterThanOrEqual(2);
    });

    it('sso routes openid-client through the safe fetch', () => {
      const source = stripComments(read('sso/sso.service.ts'));
      expect(source).toContain('safeOutboundFetch(');
      expect(source).not.toMatch(/(?<!safeOutbound)\bundiciFetch\(/);
      // `redirect: 'manual'` now lives in one place; a local override here would
      // silently re-enable redirect following for the identity provider.
      expect(source).not.toMatch(/redirect:\s*'(?!manual)/);
    });
  });

  it('nothing in the app fetches a tenant-supplied URL without the guard', () => {
    // The narrow claim the whole fix rests on: webhooks was the only place a
    // tenant's string reached a request. If that stops being true, this fails and
    // whoever added the new call site gets pointed at the shared module.
    const sources = [
      'webhooks/webhooks.service.ts',
      'sso/sso.service.ts',
    ].map((file) => stripComments(read(file)));
    for (const source of sources) {
      const bareFetches = source.match(/(?<!safeOutbound)\b(?:undici)?[fF]etch\(/g) ?? [];
      expect(bareFetches).toEqual([]);
    }
  });
});
