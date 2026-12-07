/**
 * Guard: no bare access to the `companies` table.
 *
 * `companies` is the tenant root, so the tenant-context scanner does not track
 * it (its scope is tenant-owned models). That left 41 app-client reads running
 * with no app.company_id, which a companies RLS policy would turn into empty
 * results. This guard closes the gap at the source: a `company` read or write
 * on the app client must sit inside a `withTenant`, `scoped`, or `$transaction`
 * callback, or use a client the caller passed in as a parameter.
 *
 * Not allowed: `this.prisma.company.*` or a bare `prisma.company.*` outside a
 * tenant callback. Allowed without a callback:
 *   - `this.platform.company.*`  (platform client, by design)
 *   - `tx.company.*`             (a transaction client, already scoped by its caller)
 *   - `prisma.company.*` where `prisma` is a parameter of the enclosing function
 *     (the caller chooses the client, and the caller is checked)
 *
 * Parsed with the TypeScript compiler, so string literals, comments, and
 * multi-line calls cannot hide or fake a match.
 */
import ts from 'typescript';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const TENANT_CALLEE = /(?:^|\.)(?:withTenant|scoped|\$transaction)$/;

function enclosingFunctionParams(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p) && p.parameters) {
      return new Set(p.parameters.filter(q => ts.isIdentifier(q.name)).map(q => q.name.text));
    }
  }
  return new Set();
}

function insideTenantCallback(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isCallExpression(p) && TENANT_CALLEE.test(p.expression.getText())) {
      // Only a callback argument counts, not the call's own callee text.
      if (p.arguments.some(a => a.pos <= node.pos && node.end <= a.end)) return true;
    }
  }
  return false;
}

/** Returns [{ file, line, text }] for every bare app-client company access in `source`. */
export function findBareCompanyAccess(file, source) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits = [];
  function visit(node) {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'company' &&
        ts.isPropertyAccessExpression(node.parent) && ts.isCallExpression(node.parent.parent) &&
        node.parent.parent.expression === node.parent) {
      const receiver = node.expression.getText(sf);
      const isAppClient = receiver === 'this.prisma' || receiver === 'prisma';
      const isParam = receiver === 'prisma' && enclosingFunctionParams(node).has('prisma');
      if (isAppClient && !isParam && !insideTenantCallback(node)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        hits.push({ file, line: line + 1, text: `${receiver}.company.${node.parent.name.text}` });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

/** Scan a src tree. Used by the test; returns all hits. */
export function scanTree(root) {
  const hits = [];
  for (const file of walk(root)) {
    hits.push(...findBareCompanyAccess(relative(process.cwd(), file), readFileSync(file, 'utf8')));
  }
  return hits;
}

// CLI: node scripts/company-context-guard.mjs  -> exit 1 on any hit.
if (process.argv[1] && process.argv[1].endsWith('company-context-guard.mjs') && process.argv.includes('--check')) {
  const hits = scanTree('src');
  if (hits.length) {
    console.error(`Bare companies access outside a tenant context (${hits.length}):`);
    for (const h of hits) console.error(`  ${h.file}:${h.line}  ${h.text}`);
    process.exit(1);
  }
  console.log('company-context: no bare companies access.');
}
