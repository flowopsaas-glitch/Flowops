/**
 * Guard: no bare app-client access to a table whose policy needs tenant context.
 *
 * `companies` is the tenant root, so the tenant-context scanner does not track
 * it (its scope is tenant-owned models). That left 41 app-client reads running
 * with no app.company_id, which the companies policy would turn into empty
 * results. `invoiceItem` (invoice_items) is the same kind of case: it has no
 * companyId, so its policy reads the parent invoice and waybill, and a read
 * outside a tenant context returns nothing. Both are guarded at the source: an
 * app-client access must sit inside a `withTenant`, `scoped`, or `$transaction`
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

// Tenant context is established only by withTenant or scoped. A bare $transaction on the
// app client does NOT set app.company_id, so it is not tenant context.
const TENANT_CALLEE = /(?:^|\.)(?:withTenant|scoped)$/;
const APP_TX_CALLEE = /^(?:this\.prisma|prisma)\.\$transaction$/;
const ANY_TX_CALLEE = /\.\$transaction$/;
const QUERY_METHOD = /^(?:findMany|findFirst|findFirstOrThrow|findUnique|findUniqueOrThrow|create|createMany|update|updateMany|upsert|delete|deleteMany|count|aggregate|groupBy)$/;

/**
 * Models whose app-client access needs a tenant context. `company` and `invoiceItem` are
 * tenant-scoped by their policies; `auditLog` is scoped to the company its row names, so a
 * read outside a context returns nothing and a write needs the same context to return its row.
 */
export const PROTECTED_MODELS = new Set(['company', 'invoiceItem', 'auditLog']);

/** Relations that reach a protected table through a parent query (`include` / `select`). */
const PROTECTED_RELATIONS = new Set(['company', 'invoiceItem']);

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

/** Which helper opened the transaction a `tx` identifier came from: 'tenant', 'app-tx', 'other-tx' or 'none'. */
function transactionOrigin(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isCallExpression(p)) {
      const callee = p.expression.getText();
      if (TENANT_CALLEE.test(callee)) return 'tenant';
      if (APP_TX_CALLEE.test(callee)) return 'app-tx';
      if (ANY_TX_CALLEE.test(callee)) return 'other-tx';
    }
  }
  return 'none';
}

/** True when `receiver` (the text before `.<model>`) is the app client, or a transaction opened on it. */
function isAppClient(receiver, node) {
  if (receiver === 'this.prisma') return true;
  if (receiver === 'prisma') return !enclosingFunctionParams(node).has('prisma'); // a passed-in client is the caller's to scope
  if (/^[a-z_]\w*$/.test(receiver)) return transactionOrigin(node) === 'app-tx';
  return false;
}

/** The nearest enclosing query call (`<receiver>.<model>.<method>(...)`), or null. */
function enclosingQueryCall(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression) &&
        QUERY_METHOD.test(p.expression.name.text) && ts.isPropertyAccessExpression(p.expression.expression)) {
      return p;
    }
  }
  return null;
}

/** Returns [{ file, line, text }] for every bare app-client access to a protected model, or a protected relation. */
export function findBareCompanyAccess(file, source) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits = [];
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  function visit(node) {
    // Direct access: <receiver>.<protectedModel>.<method>(...)
    if (ts.isPropertyAccessExpression(node) && PROTECTED_MODELS.has(node.name.text) &&
        ts.isPropertyAccessExpression(node.parent) && ts.isCallExpression(node.parent.parent) &&
        node.parent.parent.expression === node.parent) {
      const receiver = node.expression.getText(sf);
      if (isAppClient(receiver, node) && !insideTenantCallback(node)) {
        hits.push({ file, line: lineOf(node), text: `${receiver}.${node.name.text}.${node.parent.name.text}` });
      }
    }
    // Relation include/select: <query>({ include: { company: ... } }) on the app client.
    if (ts.isPropertyAssignment(node) && PROTECTED_RELATIONS.has(node.name.getText(sf)) &&
        ts.isObjectLiteralExpression(node.parent) && ts.isPropertyAssignment(node.parent.parent) &&
        ['include', 'select'].includes(node.parent.parent.name.getText(sf))) {
      const query = enclosingQueryCall(node);
      if (query) {
        const model = query.expression.expression;
        const receiver = model.expression.getText(sf);
        if (isAppClient(receiver, node) && !insideTenantCallback(node)) {
          hits.push({
            file, line: lineOf(node),
            text: `${receiver}.${model.name.text}.${query.expression.name.text} include.${node.name.getText(sf)}`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

// Tests in this suite write temporary fixtures under src/ (for example
// src/__spread-audit-fixture__/) and remove them when they finish. The suite
// runs in parallel, so an entry can vanish between being listed and being
// read. A vanished entry is not product code, so it is skipped. Any other
// error still throws.
const gone = (e) => e && e.code === 'ENOENT';

function walk(dir, out = []) {
  let names;
  try { names = readdirSync(dir); } catch (e) { if (gone(e)) return out; throw e; }
  for (const f of names) {
    const p = join(dir, f);
    let isDir;
    try { isDir = statSync(p).isDirectory(); } catch (e) { if (gone(e)) continue; throw e; }
    if (isDir) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

/**
 * Scan a src tree; returns every hit. `readFile` is injectable so the test can
 * simulate a file that vanishes mid-scan.
 */
export function scanTree(root, readFile = (p) => readFileSync(p, 'utf8')) {
  const hits = [];
  for (const file of walk(root)) {
    let source;
    try { source = readFile(file); } catch (e) { if (gone(e)) continue; throw e; }
    hits.push(...findBareCompanyAccess(relative(process.cwd(), file), source));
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
