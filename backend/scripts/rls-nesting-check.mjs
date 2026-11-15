#!/usr/bin/env node
/**
 * rls-nesting-check — fail if a `withTenant` is opened inside another one.
 *
 *   node scripts/rls-nesting-check.mjs
 *
 * WHY THIS EXISTS
 *
 * `withTenant` opens a real transaction, and a Prisma interactive transaction
 * is pinned to ONE pooled connection. Nesting it - a wrapped method calling
 * another wrapped method - holds two connections per request and, once the pool
 * is saturated, deadlocks waiting for a second connection the outer transaction
 * is still holding.
 *
 * This is the failure mode that makes Phase 2 conversion order-dependent: wrap a
 * shared read like `findOne` and you break every caller that was already
 * wrapped. It is easy to introduce - it happened during the accounting
 * conversion, where an ownership read was pulled inside a transaction that the
 * method had already opened, producing a clean-looking diff that compiled and
 * passed every test.
 *
 * Nothing else catches it: the compiler cannot see it, the unit tests hand the
 * callback the same fake client so nesting is invisible, and the coverage
 * scanner counts a nested span as contextualised - which it technically is,
 * while still being wrong.
 *
 * A nested `withTenant` is therefore allowed to exist only if someone
 * deliberately allows it, by name, in ALLOWED below.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(process.cwd(), 'src');

/** Deliberate exceptions. Empty by default - add with a reason. */
const ALLOWED = [];

function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) {
      if (e === 'node_modules' || e === 'dist') continue;
      walk(p, out);
    } else if (/\.(ts|mjs)$/.test(e) && !/\.spec\.ts$/.test(e)) {
      out.push(p);
    }
  }
  return out;
}

/**
 * Blank out comments and string/template literals, preserving length and line
 * count so every reported offset is still a real position in the original
 * file. Without this, a `withTenant(` written in a doc comment - and there are
 * several, including the one describing why empty ids are rejected - is
 * reported as a call.
 */
function mask(src) {
  const out = src.split('');
  const blank = (from, to) => {
    for (let k = from; k < to && k < out.length; k++) {
      if (out[k] !== '\n') out[k] = ' ';
    }
  };

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const next = src[i + 1];

    if (c === '/' && next === '/') {
      let j = i;
      while (j < src.length && src[j] !== '\n') j++;
      blank(i, j);
      i = j - 1;
      continue;
    }
    if (c === '/' && next === '*') {
      let j = i + 2;
      while (j < src.length && !(src[j] === '*' && src[j + 1] === '/')) j++;
      blank(i, Math.min(j + 2, src.length));
      i = j + 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '\\') { j += 2; continue; }
        // Interpolations are code: leave them visible so real calls inside a
        // template are still counted.
        if (quote === '`' && src[j] === '$' && src[j + 1] === '{') {
          let d = 1;
          j += 2;
          while (j < src.length && d > 0) {
            if (src[j] === '{') d++;
            else if (src[j] === '}') d--;
            j++;
          }
          continue;
        }
        if (src[j] === quote) break;
        j++;
      }
      blank(i, Math.min(j + 1, src.length));
      i = j;
      continue;
    }
  }
  return out.join('');
}

/** Positions of `withTenant(` calls and the index just past their closing paren. */
function spans(src) {
  src = mask(src);
  const re = /withTenant\s*\(/g;
  const found = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    let i = re.lastIndex - 1; // at the '('
    let depth = 0;
    let j = i;
    for (; j < src.length; j++) {
      const c = src[j];
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0) break;
      }
    }
    found.push({ start: i, end: j, line: src.slice(0, i).split('\n').length });
  }
  return found;
}

const violations = [];
for (const file of walk(SRC)) {
  const src = readFileSync(file, 'utf8');
  if (!/withTenant\s*\(/.test(src)) continue;
  const sp = spans(src);
  for (const outer of sp) {
    for (const inner of sp) {
      if (inner === outer) continue;
      if (inner.start > outer.start && inner.end < outer.end) {
        const rel = relative(process.cwd(), file);
        if (ALLOWED.includes(rel)) continue;
        violations.push({ file: rel, outerLine: outer.line, innerLine: inner.line });
      }
    }
  }
}

const line = (s) => process.stdout.write(s + '\n');
line('');
line('rls-nesting-check — a withTenant inside another withTenant');
line('─'.repeat(64));

if (!violations.length) {
  line('  No nested withTenant calls.');
} else {
  line(`  ${violations.length} nested withTenant call(s):`);
  line('');
  for (const v of violations) {
    line(`  ${v.file}`);
    line(`    outer at line ${v.outerLine}, nested one at line ${v.innerLine}`);
  }
  line('');
  line('  A nested withTenant opens a second transaction on a second pooled');
  line('  connection while the outer one is still open. Under load that');
  line('  deadlocks. Pass the outer callback\'s `tx` to the inner query instead');
  line('  (PrismaService.scoped does this for you), or allow this file in');
  line('  ALLOWED at the top of this script with a reason.');
}

line('');
process.exit(violations.length ? 1 : 0);
