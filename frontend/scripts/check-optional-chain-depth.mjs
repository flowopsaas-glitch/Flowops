#!/usr/bin/env node
/**
 * Optional-chaining depth guard.
 *
 * WHY THIS EXISTS
 * ---------------
 * On 2026-11-24 the E2E suite failed with `element(s) not found` for a tab
 * button that had plainly rendered a moment earlier. The button was fine. The
 * page had been replaced by the ErrorBoundary, because one line threw during
 * render:
 *
 *     const att = overview?.applications.needingAttention.length ?? 0;
 *
 * `overview?.` guards `overview` and NOTHING ELSE. If the response omits
 * `applications` — a partial payload, an old backend, a proxy that reshaped
 * it — this reads `.needingAttention` off `undefined`:
 *
 *     TypeError: Cannot read properties of undefined (reading 'needingAttention')
 *
 * A throw during render is not a degraded widget. App.tsx wraps the tree in an
 * ErrorBoundary, so the whole application becomes the error screen and the
 * operator cannot navigate away from the section that broke. One missing field
 * in one endpoint takes the entire platform.
 *
 * THE PATTERN
 * -----------
 * `a?.b.c` and `a?.b.c()` — a conditional access followed by an UNCONDITIONAL
 * property access on the optional value. `a?.b?.c` is correct. `a.b?.c` is also
 * correct: `a` is not optional, so nothing there can be undefined.
 *
 * This cannot be found by the type checker in this codebase: API responses are
 * typed as their declared shape (`Promise<SlotOverview>`), so `applications` is
 * not optional to TypeScript even though the wire can omit it. The type is a
 * claim about the server, not a fact about the bytes.
 *
 * WHAT IT DOES NOT DO
 * -------------------
 * It does not flag `a?.b.c` where the whole expression is inside a guard that
 * already proved `a.b` exists, because it cannot know. Instead the check is on
 * *shape*, and the fix is always the same and always harmless: add the `?`.
 * A false positive costs one character; a false negative costs the application.
 *
 * Usage:  node scripts/check-optional-chain-depth.mjs [dir...]
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, extname, relative } from 'node:path';

const ROOTS = process.argv.slice(2).length ? process.argv.slice(2) : ['src'];
const EXTS = new Set(['.ts', '.tsx']);

/**
 * `X?.Y.Z` — but not `X?.Y?.Z`, not `X?.Y[0]` (indexing is guarded the same way
 * as a property and is caught by the second pattern below), and not a method
 * call on the optional (`X?.y()` is fine).
 *
 * Capture groups: 1 = the receiver path (dotted or `this.`-prefixed), 2 = the
 * first optional property, 3 = the immediately-followed property.
 */
const PATTERNS = [
  // a?.b.c   /   a?.b.c()   /  this.a?.b.c
  /((?:[A-Za-z_$][\w$]*\.)*(?:[A-Za-z_$][\w$]*))\?\.([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)/g,
  // a?.b[0]  — indexing an optional property without a guard
  /((?:[A-Za-z_$][\w$]*\.)*(?:[A-Za-z_$][\w$]*))\?\.([A-Za-z_$][\w$]*)\[/g,
];

/**
 * Strip comments and plain string literals so prose does not match.
 *
 * TEMPLATE LITERALS ARE NOT STRIPPED WHOLESALE. An earlier version replaced a
 * whole backtick string with ` `` `, which silently hid every `${...}`
 * interpolation inside it — and JSX renders through template literals constantly,
 * so the guard reported "clean" on the exact shape it exists to find. The literal
 * TEXT between interpolations is dropped; the interpolated EXPRESSIONS are kept,
 * because they are code and they run.
 */
function stripNoise(src) {
  const withoutComments = src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
  return stripTemplateLiterals(withoutComments)
    .replace(/'(?:\\[\s\S]|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\[\s\S]|[^"\\\n])*"/g, '""');
}

/**
 * Keep `${ … }` (with nesting and nested strings/backticks) and drop the rest of
 * each template literal. Written as a scanner rather than a regex because brace
 * depth, nested templates and escapes cannot be handled reliably otherwise.
 */
function stripTemplateLiterals(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    if (src[i] !== '`') { out += src[i++]; continue; }
    i++; // opening backtick
    let depth = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '\\') { i += 2; continue; }               // escape
      if (depth === 0 && ch === '`') { i++; break; }         // end of template
      if (ch === '$' && src[i + 1] === '{') { out += ' ${'; i += 2; depth = 1; continue; }
      if (depth > 0) {
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) { out += '} '; i++; continue; } }
        out += ch; i++; continue;
      }
      i++; // literal text inside the template — dropped
    }
    out += ' ';
  }
  return out;
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      walk(full, out);
    } else if (EXTS.has(extname(full))) {
      out.push(full);
    }
  }
  return out;
}

const files = ROOTS.flatMap((r) => walk(r));
const failures = [];

for (const file of files) {
  // Tests are excluded: they deliberately construct malformed payloads, and a
  // test asserting that a bad shape is handled will naturally read bad shapes.
  if (/\.test\.(ts|tsx)$/.test(file) || /\.spec\.(ts|tsx)$/.test(file)) continue;
  const src = stripNoise(readFileSync(file, 'utf8'));
  const lines = src.split('\n');
  lines.forEach((line, i) => {
    for (const re of PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) {
        const [whole, , optionalProp, nextProp] = m;
        // `a?.b?.c` is fine; the pattern cannot match it because of the literal
        // dot requirement, but guard anyway if someone reorders the regexes.
        if (whole.includes('?.' + optionalProp + '?.')) continue;
        failures.push({
          file: relative(process.cwd(), file),
          line: i + 1,
          code: line.trim().slice(0, 120),
          optionalProp,
          nextProp: nextProp ?? '[',
          // Build the suggestion as `?.prop?.` — inserting the `?` AFTER the
          // property, not before it, so it cannot produce `?..`  (an earlier
          // version suggested `overview?.applications?..needingAttention`, which
          // is not valid syntax and would have been pasted by whoever read it).
          // Replace only the FIRST `?.prop.` / `?.prop[` occurrence on the
          // line, inserting the `?` immediately after the property so the
          // result is `?.prop?.` — never `?..`, which is not valid syntax and
          // would be pasted by whoever read the message.
          suggested: (() => {
            const at = line.indexOf(`?.${optionalProp}`);
            if (at < 0) return line.trim().slice(0, 120);
            const after = at + `?.${optionalProp}`.length;
            const fixed = `${line.slice(0, after)}?${line.slice(after)}`;
            return fixed.trim().slice(0, 120);
          })(),
        });
      }
    }
  });
}

if (failures.length) {
  console.error('\n[chain-guard] ❌ Un-guarded access past an optional chain:\n');
  for (const f of failures) {
    console.error(`  ${f.file}:${f.line}`);
    console.error(`    ${f.code}`);
    console.error(`    -> \`${f.optionalProp}\` is optional; \`${f.nextProp}\` is not guarded.`);
    console.error(`    suggested: ${f.suggested}`);
    console.error('');
  }
  console.error(
    '  One missing field would throw during render, and App.tsx\'s ErrorBoundary\n' +
    '  turns that into a blank platform. Add the `?`.\n',
  );
  process.exit(1);
}

console.log(`[chain-guard] ✅ ${files.length} files scanned — no un-guarded access past an optional chain.`);
