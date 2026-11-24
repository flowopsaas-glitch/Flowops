#!/usr/bin/env node
/**
 * `_count` pairing audit — reads a Prisma `_count` that was never requested.
 *
 * THE DEFECT CLASS
 * ---------------
 * Prisma adds `_count` to a result only when you ask for it, and the ways to ask
 * are not interchangeable:
 *
 *     findMany({ select:  { _count: { select: { users: true } } } })  // per row
 *     findMany({ include: { _count: true } })                         // per row
 *     groupBy ({ by: ['status'], _count: { _all: true } })            // per group
 *     aggregate({ _sum: {…}, _count: { id: true } })                  // aggregate
 *
 * Read `row._count.users` without one of those and the value is `undefined` at
 * runtime — never a compile error. The arithmetic that follows yields `NaN`
 * (`Math.min(undefined, 10) / 10 * 25`), the comparison is silently `false`, or
 * `.toFixed`/`.toLocaleString` throws a `TypeError` several frames from the
 * cause. On a dashboard that is a column of `NaN%`; in a dispatch gate it is a
 * capacity check that quietly passes.
 *
 * WHY NOTHING ELSE CATCHES IT
 * ---------------------------
 * A generated client does catch it. This repo cannot always generate one:
 * `local-prisma-stub.mjs` stands in when the engine download is blocked, and its
 * row interfaces declare `_count?` on every model — optional, because a bare
 * `findMany` genuinely may not carry it. That is correct, and it is why eleven
 * diagnostics in `owner.service` are false positives under `--strictNullChecks`.
 *
 * The tempting "fix" — make the stub declare `_count` required — is worse than
 * the artifact it removes: a query that forgot the select would then type-check,
 * so the runtime bug above would compile cleanly. A noisy truth beats a quiet
 * falsehood. The stub stays honest; this audit supplies the half of the contract
 * a type cannot see, because it knows the SELECT.
 *
 * WHAT IT DOES
 * ------------
 * For each `X._count.<key>` read it locates the binding of `X` that is in scope
 * at that read, follows it back to the Prisma call that produced it, and checks
 * that call's arguments for `_count`.
 *
 * Resolution follows the shapes this codebase actually uses:
 *
 *     const rows = await tx.m.groupBy({ … })                 direct
 *     const [a, b] = await Promise.all([tx.m.groupBy(), …])  array destructure
 *     for (const g of byStatus)                              loop variable
 *     const totals = await this.helper(); … totals._count    helper → TIER 2
 *
 * TIERING — a scanner cannot always be certain, and one that cries wolf gets
 * switched off:
 *
 *   TIER 1  binding resolved to a known Prisma operation and that call's own
 *           arguments do not request `_count`. Nothing else could have supplied
 *           the count. A bug.
 *   TIER 2  the read is real but its origin is outside this method — a helper's
 *           return, a callback parameter, a re-exported type. A place to look,
 *           explicitly not a verdict.
 *
 * TIER 1 is held at ZERO across this tree. The sibling test plants known bugs in
 * a fixture and asserts both tiers are found, because a zero baseline is worth
 * nothing if the scanner cannot count.
 */

import { readFileSync, readdirSync } from 'fs';
import { join, relative, sep } from 'path';

const ROOT = process.argv.includes('--root')
  ? process.argv[process.argv.indexOf('--root') + 1]
  : join(process.cwd(), 'src');

/**
 * A read of a member OF `._count`. The trailing dot is what separates a read
 * from the argument form `_count: { … }`, where the next token is a colon.
 */
export const COUNT_READ = /\._count\??\.\s*([A-Za-z_$][\w$]*)/g;

/**
 * Operations whose RESULT carries `_count`.
 *
 * `group` — `aggregate`/`groupBy` take `_count` as a top-level argument.
 * `row`   — row reads carry it only when `select`/`include` asks for it.
 */
const OPS = {
  groupBy: 'group',
  aggregate: 'group',
  findMany: 'row',
  findFirst: 'row',
  findFirstOrThrow: 'row',
  findUnique: 'row',
  findUniqueOrThrow: 'row',
  create: 'row',
  update: 'row',
  upsert: 'row',
};

const MAX_HOPS = 4;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      out.push(...walk(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Blank out comments, preserving offsets exactly.
 *
 * This is not cosmetic. A `//` note inside a `Promise.all([ … ])` array often
 * contains commas; splitting such an array on commas without removing comments
 * silently misaligns the destructured names against the call elements, and the
 * audit then checks the wrong query. Strings are tracked so a `//` inside a URL
 * literal is not mistaken for a comment. Comment characters become spaces, so
 * every offset and therefore every reported line number stays true.
 */
function stripComments(text) {
  const out = text.split('');
  let i = 0;
  let quote = null;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] !== '\n') out[i] = ' ';
        i += 1;
      }
      if (i < text.length) {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      i += 1;
      continue;
    }
    i += 1;
  }
  return out.join('');
}

/**
 * Text from the opening line of the enclosing member/function.
 *
 * Control-flow openers are excluded deliberately. `for (const r of rows) {` has
 * exactly the shape of a method signature, and treating it as one truncates the
 * block above the loop — which silently hides the `const rows = await …` the
 * loop reads from and turns every loop-based read into an unresolvable site.
 */
const CONTROL_FLOW = /^\s*(?:for|if|else|while|switch|catch|do|try|finally)\b/;

function enclosingBlock(text, end) {
  const lines = text.slice(0, end).split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (CONTROL_FLOW.test(line)) continue;
    if (
      /^\s{0,6}(?:public |private |protected |static |async )*(?:get |set )?[A-Za-z_$][\w$]*\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/.test(line) ||
      /^\s{0,6}(?:export )?(?:async )?function\s+[A-Za-z_$][\w$]*\s*\(/.test(line)
    ) {
      // From the opener to the END of the file, not just up to the read: the
      // caller has to be the one that limits the search to bindings above the
      // read, and that limit needs to be a line of code a mutation can remove.
      const start = lines.slice(0, i).reduce((n, l) => n + l.length + 1, 0);
      return { block: text.slice(start), start };
    }
  }
  // No enclosing member found (top-level code, or a file whose shape this
  // scanner does not model): fall back to a bounded window ending at the read.
  const from = Math.max(0, end - 4000);
  return { block: text.slice(from, end), start: from };
}

/** Index just past the expression starting at `start`, respecting nesting. */
function expressionEnd(block, start) {
  let depth = 0;
  for (let i = start; i < block.length; i += 1) {
    const ch = block[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return i;
      depth -= 1;
    } else if (ch === ';' && depth === 0) return i;
  }
  return block.length;
}

/** Split a top-level argument/element list on commas. */
function splitTopLevel(text) {
  const parts = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/** Body of the call whose `(` sits at `openIndex`. */
function callArguments(text, openIndex) {
  return text.slice(openIndex + 1, expressionEnd(text, openIndex + 1));
}

/**
 * The full receiver expression that ends at `index` — an identifier chain with
 * any call arguments hanging off it.
 *
 * `.map((c) => …)` chained onto `.filter((c) => …)` is common (`rows.filter(…)
 * .map(r => r._count._all)`), and a plain "identifier immediately before the
 * dot" capture sees only `)` there. Walking back over balanced call arguments
 * recovers `companies.filter((c) => c.isActive)`, which the preserved-helper
 * chase can then follow to `companies`.
 */
function chainBefore(text, index) {
  let end = index;
  for (;;) {
    let i = end - 1;
    while (i >= 0 && /[\s?.]/.test(text[i])) i -= 1;
    if (i < 0 || text[i] !== ')') break;
    // Walk back to the matching '('.
    let depth = 1;
    let j = i - 1;
    for (; j >= 0; j -= 1) {
      if (text[j] === ')') depth += 1;
      else if (text[j] === '(') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (j < 0) break;
    end = j;
  }
  const head = text.slice(0, end);
  const chain = head.match(/([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*$/);
  if (!chain) return null;
  // Drop a trailing optional-chained `?` so the displayed receiver reads as code.
  return text.slice(chain.index, index).trim().replace(/\?$/, '');
}

/**
 * The initialiser bound to `name` by the last binding BEFORE `before`, or null.
 *
 * Only bindings that precede the read are considered: searching the whole method
 * would bind a read to a later, unrelated declaration and hide a real bug.
 */
function lookupDeclaration(block, name, before) {
  const window = block.slice(0, before);
  const esc = name.replace(/\$/g, '\\$');

  // `const [a, b] = await Promise.all([ X, Y ])` — resolve element by position.
  const destructure = new RegExp(`\\b(?:const|let|var)\\s*\\[([^\\]]*)\\]\\s*=\\s*`, 'g');
  let dm;
  let lastDestructure = null;
  while ((dm = destructure.exec(window)) !== null) lastDestructure = dm;
  if (lastDestructure) {
    const names = splitTopLevel(lastDestructure[1]);
    const index = names.findIndex((n) => n.match(/^([A-Za-z_$][\w$]*)$/)?.[1] === name);
    if (index !== -1) {
      const rhsStart = lastDestructure.index + lastDestructure[0].length;
      const rhs = block.slice(rhsStart, expressionEnd(block, rhsStart)).trim();
      const allAt = rhs.indexOf('Promise.all');
      if (allAt === -1) {
        return { expression: rhs, offset: rhsStart, reason: 'destructured from a call that is not Promise.all' };
      }
      const elements = splitTopLevel(callArguments(rhs, rhs.indexOf('(', allAt)).trim().replace(/^\[/, '').replace(/\]$/, ''));
      const element = elements[index];
      if (element === undefined) {
        return { expression: rhs, offset: rhsStart, reason: 'destructure arity does not match the Promise.all array' };
      }
      return { expression: element, offset: rhsStart };
    }
  }

  // `for (const x of collection)`
  const loop = new RegExp(`\\bfor\\s*\\(\\s*(?:const|let|var)\\s+${esc}\\s+of\\s+`, 'g');
  let lm;
  let lastLoop = null;
  while ((lm = loop.exec(window)) !== null) lastLoop = lm;
  if (lastLoop) {
    const start = lastLoop.index + lastLoop[0].length;
    const iterated = block.slice(start, expressionEnd(block, start)).trim();
    if (/\.(entries|keys|values)\s*\(\s*\)\s*$/.test(iterated)) {
      return { expression: iterated, offset: start, reason: 'loop over .entries(), so the element is a tuple' };
    }
    return { expression: iterated, offset: start };
  }

  // A callback parameter takes the collection's element type, so resolve it
  // against the collection the callback runs over. This shape carries most of
  // the `_count` arithmetic in the tree: `.map(d => [d.driverId, d._count._all])`
  // and `.reduce((acc, r) => acc + r._count._all, 0)`.
  //
  // Position matters — `reduce`'s first parameter is the accumulator, not an
  // element — so the whole parameter list is read and the name's index found.
  const callbackRe = new RegExp(
    `\\.(?:map|forEach|filter|flatMap|some|every|find|reduce|sort)\\s*\\(\\s*(?:async\\s+)?`,
    'g',
  );
  let cm;
  let lastCallback = null;
  while ((cm = callbackRe.exec(window)) !== null) lastCallback = cm;
  if (lastCallback) {
    const paramsStart = lastCallback.index + lastCallback[0].length;
    let params = [];
    if (window[paramsStart] === '(') {
      const close = expressionEnd(window, paramsStart + 1);
      params = splitTopLevel(window.slice(paramsStart + 1, close));
    } else {
      const single = window.slice(paramsStart).match(/^([A-Za-z_$][\w$]*)/);
      params = single ? [single[1]] : [];
    }
    const names = params.map((p2) => p2.replace(/[:=].*$/, '').trim());
    const position = names.indexOf(name);
    if (position !== -1) {
      // `reduce`'s accumulator (position 0) is not an element of the collection.
      // Test the matched method name, not the preceding text: `lastCallback[0]`
      // begins at the dot, so slicing one character past its index cuts into
      // `reduce` itself and the check can never fire.
      const isAccumulator = /^\.reduce/.test(lastCallback[0]) && position === 0;
      if (isAccumulator) {
        return { expression: '', offset: lastCallback.index, reason: 'reduce accumulator, not a collection element' };
      }
      const target = chainBefore(window, lastCallback.index);
      if (target) return { expression: target, offset: lastCallback.index };
      return { expression: '', offset: lastCallback.index, reason: 'callback element of an inline collection' };
    }
  }

  // `const x = …`
  const decl = new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*=`, 'g');
  let match;
  let last = null;
  while ((match = decl.exec(window)) !== null) last = match;
  if (!last) return null;

  const start = last.index + last[0].length;
  return { expression: block.slice(start, expressionEnd(block, start)).trim(), offset: start };
}

function classify(expression) {
  if (!expression) return null;
  for (const [op, kind] of Object.entries(OPS)) {
    if (new RegExp(`\\.${op}\\s*\\(`).test(expression)) return { op, kind };
  }
  return null;
}

/**
 * Follow `name` back to a Prisma operation.
 *
 * A bare identifier (`for (const g of byStatus)`) is chased one more hop to its
 * own declaration. Anything projected through `.map`/`.filter` is treated as
 * opaque: after a projection the row shape is the projection's, not the
 * delegate's, and guessing there would produce confident nonsense.
 */
function resolve(block, name, before) {
  let current = name;
  let cursor = before;
  let lastExpression = '';
  let lastReason = `no binding for \`${name}\` in this method`;

  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    const found = lookupDeclaration(block, current, cursor);
    if (!found) {
      lastReason = `no binding for \`${current}\` in this method`;
      break;
    }
    lastExpression = found.expression;
    lastReason = found.reason ?? `\`${current}\` does not come from a Prisma delegate`;

    const op = classify(found.expression);
    if (op) return { expression: found.expression, op };

    // Chasing through shape-preserving helpers is safe: `.filter`, `.slice`,
    // `.sort`, `.reverse` and `.concat` return the same element type, so the
    // elements still carry whatever `_count` the query selected. `.map` is NOT
    // in this list — a projection changes the shape, and following it would let
    // a projected type borrow the original's `_count` verdict.
    const preserved = found.expression.match(
      /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*?)\.(?:filter|slice|sort|reverse|concat|flat)\s*\(/,
    ) || found.expression.match(/^([A-Za-z_$][\w$]*)\.[A-Za-z_$][\w$]*\s*\(/);
    const bare = found.expression.match(/^([A-Za-z_$][\w$]*)$/);
    const next = bare ? bare[1] : preserved && preserved[1];
    if (!next) break;
    if (next === current) break;

    current = next;
    cursor = found.offset;
  }

  return { expression: lastExpression, op: null, reason: lastReason };
}

/**
 * Does the producing call request `_count`?
 *
 * Generous on purpose: any `_count:` inside the operation's own argument block
 * counts. The failure being guarded against is its total absence, not a wrong
 * sub-key — a stricter rule would flag working code and teach readers to ignore
 * the output, which is how a guard dies.
 */
function requestsCount(expression, op) {
  const at = expression.search(new RegExp(`\\.${op}\\s*\\(`));
  const args = at === -1 ? expression : callArguments(expression, expression.indexOf('(', at));
  return /_count\s*:/.test(args);
}

/**
 * Stable output order — file, then line. Exported because the walk order comes
 * from the filesystem and is not something a test can make adversarial: on this
 * platform `readdirSync` already returns entries alphabetically, so a test that
 * only feeds files in reverse order cannot tell whether the sort exists.
 */
export function sortFindings(findings) {
  return findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

export function audit({ root = ROOT } = {}) {
  const findings = [];

  for (const file of walk(root)) {
    const text = stripComments(readFileSync(file, 'utf8'));
    const rel = relative(join(root, '..'), file).split(sep).join('/');

    // A module-level /g regex carries lastIndex between files.
    COUNT_READ.lastIndex = 0;

    // Line numbers are tracked by advancing through the text rather than
    // re-slicing from offset 0 for every read: on a 20k-line service the
    // difference is quadratic, and this script runs on every backend change.
    let lineCursor = 0;
    let lineNumber = 1;

    let match;
    while ((match = COUNT_READ.exec(text)) !== null) {
      const key = match[1];
      for (; lineCursor < match.index; lineCursor += 1) {
        if (text[lineCursor] === '\n') lineNumber += 1;
      }
      const line = lineNumber;

      // The receiver is everything up to the dot: a plain binding (`row`), or a
      // call chain (`stats.find(s => s.status === 'DELIVERED')`). Capturing only
      // a bare identifier here silently DROPS the optional-chained reads, and a
      // dropped read is a false negative in a guard whose whole job is to not
      // have them.
      // Never `continue` here. A read the scanner cannot attach a receiver to
      // is reported as TIER 2, because a dropped read is indistinguishable from
      // a healthy one in the output: the audit would print a clean tree while
      // walking past exactly the shape it had not seen before. Indexed access
      // (`rows[0]._count._all`) is the common case.
      const chain = chainBefore(text, match.index);
      if (!chain) {
        findings.push({
          file: rel,
          line,
          receiver: '<unparsed>',
          key,
          tier: 2,
          reason: 'receiver is a computed member (indexed access, or a call on a literal)',
          expression: '',
        });
        continue;
      }
      const root = chain.match(/^([A-Za-z_$][\w$]*)/);
      if (!root) {
        findings.push({
          file: rel,
          line,
          receiver: chain,
          key,
          tier: 2,
          reason: 'receiver could not be reduced to an identifier chain',
          expression: '',
        });
        continue;
      }
      const receiver = root[1];
      const chained = chain !== root[1];

      const { block, start } = enclosingBlock(text, match.index);
      const resolved = resolve(block, receiver, match.index - start);

      if (!resolved.op) {
        findings.push({
          file: rel,
          line,
          receiver: chained ? chain : receiver,
          key,
          tier: 2,
          reason: resolved.reason,
          expression: resolved.expression.slice(0, 120),
        });
        continue;
      }
      if (!requestsCount(resolved.expression, resolved.op.op)) {
        findings.push({
          file: rel,
          line,
          receiver: chained ? chain : receiver,
          key,
          tier: 1,
          reason: `.${resolved.op.op}() result reads ._count.${key} but the call never requests _count`,
          expression: resolved.expression.slice(0, 160),
        });
      }
    }
  }

  return sortFindings(findings);
}

const invokedDirectly =
  !!process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());

if (invokedDirectly) {
  const findings = audit();
  const tier1 = findings.filter((f) => f.tier === 1);
  const tier2 = findings.filter((f) => f.tier === 2);

  console.log('`_count` pairing audit — reads of a count that was never requested');
  console.log('─'.repeat(78));
  console.log(`  ${String(tier1.length).padStart(3)}  TIER 1  operation known, _count not requested   <- a runtime undefined`);
  console.log(`  ${String(tier2.length).padStart(3)}  TIER 2  read is real, origin outside this method`);
  console.log('─'.repeat(78));

  for (const [label, list] of [['TIER 1', tier1], ['TIER 2', tier2]]) {
    if (!list.length) continue;
    console.log();
    console.log(`  ── ${label} ${'─'.repeat(Math.max(0, 60 - label.length))}`);
    for (const f of list) {
      console.log(`  ${f.file}:${f.line}  ${f.receiver}._count.${f.key}`);
      console.log(`      ${f.reason}`);
    }
  }

  console.log();
  console.log('A TIER 1 hit is a count that was never selected: arithmetic on it yields');
  console.log('NaN and comparisons against it are silently false. Request it, or drop the');
  console.log('read. A TIER 2 hit is a place to look, not a verdict.');

  if (process.argv.includes('--check') && tier1.length) {
    console.error();
    console.error(`--check: ${tier1.length} unpaired _count read(s). This is a runtime bug, not`);
    console.error('a style issue — select the count, or remove the read.');
    process.exitCode = 1;
  }
}
