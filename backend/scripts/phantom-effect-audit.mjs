#!/usr/bin/env node
/**
 * Phantom-effect audit — finds log lines that claim work the code never did.
 *
 * This is the defect class behind two of the worst bugs in this codebase:
 *
 *   - `order-flow.autoDispatchWaybill` logged a dispatch, assigned nobody, and
 *     marked every auto-dispatch order COLLECTED.
 *   - `ai-autonomy.auditEmailLogistics` logged promotion to a Waybill while
 *     spreading field names the Waybill model does not have into `create`, so
 *     it threw on every run, four times a day, forever.
 *
 * What makes the class nasty is that it is invisible from both ends. The log
 * says the thing happened, so it looks healthy in production. The exception,
 * when there is one, is swallowed by a catch that logs a different message —
 * so nothing pages and nothing fails. A reviewer sees a method that reads
 * like it does exactly what it says.
 *
 * The shape:
 *
 *     this.logger.log(`Dispatched waybill ${id}`);
 *     // ...and no write anywhere in the method
 *
 * This scanner finds log statements whose text asserts a COMPLETED effect and
 * reports the ones whose enclosing method performs no write at all — no
 * create/update/delete, no external call, no emit, no raw SQL.
 *
 * It is a HELP FOR A HUMAN, not a verdict. A hit means "look here", and there
 * are honest reasons for one: the effect may live in a helper the method
 * called, or in a queue the method enqueued to. Read the site.
 */

import { readFileSync, readdirSync } from 'fs';
import { join, relative, sep } from 'path';

const ROOT = process.argv.includes('--root')
  ? process.argv[process.argv.indexOf('--root') + 1]
  : join(process.cwd(), 'src');

/** Verbs that assert something was DONE, as opposed to decided or skipped. */
const EFFECT_VERBS = [
  'created', 'updated', 'saved', 'stored', 'wrote', 'written',
  'sent', 'emailed', 'notified', 'dispatched', 'assigned', 'promoted',
  'marked', 'recorded', 'posted', 'applied', 'charged', 'refunded',
  'deleted', 'removed', 'resolved', 'completed', 'approved',
  'cancelled', 'canceled', 'linked', 'attached', 'synced', 'published',
  'submitted', 'confirmed', 'verified', 'issued', 'generated', 'queued',
];

/**
 * Calls that hand the work to something else, so the write - if there is one -
 * is not in this method's scope.
 */
const DELEGATION = [
  // An injected dependency's method. `this.logger.*` is excluded on purpose:
  // the log line being examined IS a `this.logger.*` call, so without the
  // exclusion every hit degrades to tier 2 and the tiering tells you nothing.
  /this\.(?!logger\b)[a-zA-Z]+(?:\.[a-zA-Z]+)*\s*\(/,
  /await\s+[a-zA-Z]+\(/,             // a local helper
];

/** Things that count as actually doing something. */
const SIDE_EFFECT = [
  // Database
  '.create(', '.createMany(', '.update(', '.updateMany(', '.upsert(',
  '.delete(', '.deleteMany(', '.executeRaw', '.$executeRaw',
  '.increment(', '.decrement(', '.$transaction',
  // Network
  'fetch(', 'axios.', '.post(', '.put(', '.send(', '.request(',
  // Filesystem — a backup that writes a file has genuinely done the work,
  // and leaving these out reported a real `fs.writeFile` as a phantom.
  'writeFile(', 'appendFile(', 'copyFile(', 'rename(', 'mkdir(',
  'rm(', 'unlink(', 'writeFileSync(', 'appendFileSync(',
  // Messaging / queues
  '.emit(', '.publish(', '.add(', '.enqueue(', 'sendMail(',
];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

/** Bracket-match a `{` starting at `open`, respecting nesting. */
function matchBrace(text, open) {
  let depth = 0;
  let inString = null;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inString = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return '';
}

/**
 * The smallest method body containing `index`. Walks back to a `name(`
 * signature at two spaces of indent, then brackets forward.
 */
function enclosingMethod(text, index) {
  // The NEAREST preceding method signature, not the first one in the file.
  // `String.search` returns the first match, which silently handed every log
  // line the scope of whatever method happened to be declared first — so a
  // method that plainly writes was being reported as though it did not.
  const re = /\n  (?:(?:private|public|protected|readonly|async|static)\s+)*\w+\s*\(/g;
  let sig = -1;
  for (const m of text.matchAll(re)) {
    if (m.index >= index) break;
    sig = m.index;
  }
  if (sig === -1) return '';
  // The body brace is the first `{` AFTER the parameter list closes. Taking the
  // first `{` after the signature instead picks up a type annotation like
  // `opts?: { mode?: string }`, and the "method body" then collapses to that
  // one object literal - which contains no writes, so a method that plainly
  // writes gets reported as though it did not.
  const parenOpen = text.indexOf('(', sig);
  if (parenOpen === -1 || parenOpen > index) return '';
  let depth = 0;
  let parenClose = -1;
  for (let i = parenOpen; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) { parenClose = i; break; }
    }
  }
  if (parenClose === -1 || parenClose > index) return '';
  // Skip the RETURN TYPE too, which can be just as brace-heavy as the
  // parameters: `: Promise<{ success: boolean; message: string }> {`. The body
  // brace is the first `{` that ends its line, which is this codebase's
  // formatting throughout - so that, not the first brace, is what to look for.
  const open = text.indexOf('{\n', parenClose);
  if (open === -1 || open > index) return '';
  return matchBrace(text, open);
}

export function audit(root = ROOT) {
  const findings = [];
  for (const file of walk(root)) {
    const text = readFileSync(file, 'utf8');
    const rel = relative(process.cwd(), file).split(sep).join('/');
    const parts = rel.split('/');
    const module = parts.length > 2 ? parts[1] : 'root';

    // Log statements only. `warn` and `error` are included: a swallowed
    // exception often logs at warn with a message about the happy path.
    for (const m of text.matchAll(/\.log\(\s*|\.warn\(\s*|\.error\(\s*/g)) {
      const argStart = m.index + m[0].length;
      const argEnd = text.indexOf('\n', argStart);
      const line = text.slice(argStart, argEnd === -1 ? argStart + 200 : argEnd);

      const lowered = line.toLowerCase();
      const verb = EFFECT_VERBS.find((v) => new RegExp(`\\b${v}\\b`).test(lowered));
      if (!verb) continue;

      // A negated claim is an honest one. "[EMAIL NOT SENT — provider not
      // configured]" is the opposite of a phantom: it says plainly that the
      // work did not happen, and counting it as a claim buries the real hits.
      const at = lowered.search(new RegExp(`\\b${verb}\\b`));
      if (/\bnot\b/i.test(lowered.slice(Math.max(0, at - 40), at))) continue;

      const scope = enclosingMethod(text, m.index);
      if (!scope) continue;

      // Only hits where THIS method performs no write at all are interesting.
      if (SIDE_EFFECT.some((s) => scope.includes(s))) continue;

      // Two tiers. A method that calls a helper may well have delegated the
      // write - nine of the twelve hits on the first run were exactly that, so
      // lumping them together buries the ones worth reading. Tier 1 has no
      // delegation either: nothing in the method could have done the work.
      // Tier 2 delegates, so the helper needs reading before the log can be
      // called a lie.
      const delegates = DELEGATION.some((d) => d.test(scope));

      findings.push({
        module,
        file: rel,
        line: text.slice(0, m.index).split('\n').length,
        verb,
        tier: delegates ? 2 : 1,
        text: line.trim().slice(0, 160),
      });
    }
  }
  return findings.sort(
    (a, b) => a.module.localeCompare(b.module) || a.file.localeCompare(b.file) || a.line - b.line,
  );
}

export { audit as phantomEffectAudit };

const invokedDirectly =
  process.argv[1] && import.meta.url.endsWith(process.argv[1].split(sep).join('/').split('/').pop());

if (invokedDirectly) {
  const findings = audit();
  const byModule = new Map();
  for (const f of findings) {
    if (!byModule.has(f.module)) byModule.set(f.module, []);
    byModule.get(f.module).push(f);
  }

  const tier1 = findings.filter((f) => f.tier === 1);
  const tier2 = findings.filter((f) => f.tier === 2);

  console.log('Phantom-effect audit — log lines that claim an effect with no write in scope');
  console.log('─'.repeat(72));
  console.log(`  ${String(tier1.length).padStart(3)}  TIER 1  no write, and nothing delegated either`);
  console.log(`  ${String(tier2.length).padStart(3)}  TIER 2  no write in scope, but a helper is called`);
  console.log('─'.repeat(72));
  for (const [module, list] of [...byModule.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${String(list.length).padStart(3)}  ${module}`);
  }
  console.log('─'.repeat(72));
  console.log(`  ${String(findings.length).padStart(3)}  TOTAL`);
  console.log();

  for (const [label, list] of [['TIER 1', tier1], ['TIER 2', tier2]]) {
    if (!list.length) continue;
    console.log(`  ── ${label} ${'─'.repeat(58 - label.length)}`);
    for (const f of list) {
      console.log(`  ${f.file}:${f.line}  [${f.verb}]`);
      console.log(`      ${f.text}`);
    }
    console.log();
  }
  console.log();
  console.log('A hit is a place to look, not a proven bug. The effect may live in a');
  console.log('helper this method called, or in a queue it enqueued to. Read the site.');
}
