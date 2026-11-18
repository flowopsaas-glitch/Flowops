#!/usr/bin/env node
/**
 * Find values spread into a Prisma `data:` block.
 *
 * WHY THIS EXISTS — the gap nothing else in the repo closes.
 *
 * Spreading an object into a Prisma write is the one way to get a wrong field
 * name past every other guard in this codebase:
 *
 *   - The generated client cannot catch it. TypeScript does not apply
 *     excess-property checking to spreads, so `data: { ...anythingAtAll }`
 *     type-checks against every model in the schema. (Verified: see the probe
 *     described in local-prisma-stub.mjs.)
 *   - check-prisma-query-keys.mjs cannot catch it either, because the keys are
 *     in a variable, not in the source text at that line.
 *
 * That is exactly how the email-to-waybill promotion shipped: it spread an
 * LLM's output into `create({ data })` with five field names that were not
 * columns, and threw `Unknown argument` on every run since it was written.
 *
 * WHAT IT DOES
 *
 * For every `this.prisma.<model>.<op>({ data: { ... } })` call, it finds each
 * `...expr` and decides what the spread lands on:
 *
 *   - at the root of the data block, the target is the model's own columns;
 *   - inside a Json column, the target is free-form payload — never a defect;
 *   - anywhere else (a nested relation write), the shape belongs to that
 *     relation's input type, which this checker does not model, so it stays
 *     silent rather than guessing.
 *
 * Then it tries to resolve the ACTUAL key set of the spread source:
 *
 *   - `...this.helper(x)`  -> the keys of that method's returned object literal
 *   - `...someVar`         -> the keys of its assigned object literal
 *   - `...rest`            -> the keys of the destructured source
 *   - `...dto`             -> the declared properties of its DTO class
 *
 * A resolved key that is not a column of the model is a defect: that write
 * throws at runtime. A source it cannot resolve is reported separately, so the
 * gap is visible instead of assumed safe.
 *
 * Usage: node scripts/prisma-spread-audit.mjs [--root <dir>]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');

/** `model Name { ... }` -> field records, so Json columns are known. */
function parseModels(schema) {
  const models = new Map();
  for (const m of schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const fields = new Set();
    const jsonFields = new Set();
    for (const raw of m[2].split('\n')) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      if (!line || line.startsWith('@@')) continue;
      const f = /^([A-Za-z_]\w*)\s+(\S+)/.exec(line);
      if (!f) continue;
      fields.add(f[1]);
      if (f[2].replace(/[?[\]]/g, '') === 'Json') jsonFields.add(f[1]);
    }
    models.set(m[1], { fields, jsonFields });
  }
  return models;
}

/**
 * Call sites of a Prisma delegate. Every alternative puts the MODEL NAME in
 * capture group 1, so `audit` reads `m[1]` without knowing which form matched.
 *
 * The first three are the bare-service forms. The transaction-client form is
 * built per file (see `txClientNames`): as the codebase moves onto
 * `withTenant`/`scoped`, writes are `tx.<model>.<op>(...)` and a scanner that
 * only knew `this.prisma.` goes blind on exactly the code it exists to check —
 * and goes blind quietly, because this ratchet reports per file and a file
 * that drops out entirely is indistinguishable from one that was fixed. That
 * is what happened during the warehouse-management conversion, so the blind
 * spot is closed here rather than papered over with a re-baseline.
 */
const DELEGATE_PATTERNS = [
  /this\.(?:prisma|platform|platformPrisma)\s+as\s+any\)\.\[?(\w+)\]?[.?]\w+\(/g,
  /(?:prisma|platform|platformPrisma)\.\w+\s+as\s+any\)\.(\w+)\.\w+\(/g,
  /this\.(?:prisma|platform|platformPrisma)\.(\w+)\.\w+\(/g,
];

/**
 * Identifiers holding a Prisma client or transaction client in one file.
 *
 * Collected only from binding forms that can be nothing else — the callback
 * parameters of the tenant/transaction helpers, an explicitly typed
 * `Prisma.TransactionClient`, and a `db: any = this.prisma` default. Names are
 * never guessed: a bare `tx` in a file that binds no transaction callback is
 * not treated as one, so an unrelated local cannot widen what this audits.
 */
function txClientNames(source) {
  const names = new Set();
  const add = (re) => {
    for (const m of source.matchAll(re)) names.add(m[1]);
  };
  // withTenant(companyId, (tx) => ...) and the async form.
  add(/\bwithTenant\s*\([^,()]*,\s*(?:async\s+)?\(?\s*(\w+)/g);
  // scoped(companyId, tx, (db) => ...) and the async form.
  add(/\bscoped\s*\([^,()]*,\s*[^,()]*,\s*(?:async\s+)?\(?\s*(\w+)/g);
  // $transaction((tx) => ...) and the async form.
  add(/\$transaction\s*\(\s*(?:async\s+)?\(?\s*(\w+)/g);
  // An explicit annotation is an unambiguous statement of what the value is.
  add(/(\w+)\s*:\s*(?:Prisma\.)?TransactionClient\b/g);
  // A client threaded in by hand: recordMovement(..., db: any = this.prisma).
  add(/(\w+)\s*:\s*any\s*=\s*this\.(?:prisma|platform|platformPrisma)\b/g);
  return [...names];
}

const lower = (n) => n.charAt(0).toLowerCase() + n.slice(1);

/** Walk a `{ ... }` block and report each spread with the key it lands under. */
function spreadsIn(blockBody) {
  const out = [];
  const stack = []; // literals currently open: { key, isArray }
  let depth = 0;
  // Which key does the literal opened at `i` belong to?
  const keyBefore = (text, i) => {
    const m = /([A-Za-z_]\w*)\s*:\s*$/.exec(text.slice(0, i));
    return m ? m[1] : null;
  };
  for (let i = 0; i < blockBody.length; i += 1) {
    const ch = blockBody[i];
    if (ch === '{') {
      depth += 1;
      stack.push({ key: keyBefore(blockBody, i), isArray: false });
    } else if (ch === '}') {
      depth -= 1;
      stack.pop();
    } else if (ch === '[') {
      // An array literal. A `...` inside one spreads ELEMENTS of the array
      // value, not keys into the enclosing object — `deliveryDetail:
      // [...history, {...}]` cannot introduce a column the model does not
      // have. Tracking `[` is what stops that shape being read as an object
      // spread at the data root, which is a defect that does not exist.
      stack.push({ key: keyBefore(blockBody, i), isArray: true });
    } else if (ch === ']') {
      stack.pop();
    } else if (ch === '.' && blockBody.slice(i, i + 3) === '...') {
      // Read the expression up to the next delimiter at this level.
      let j = i + 3;
      let d = 0;
      while (j < blockBody.length) {
        const c = blockBody[j];
        if (c === '(' || c === '{' || c === '[') d += 1;
        else if (c === ')' || c === '}' || c === ']') {
          if (d === 0) break;
          d -= 1;
        } else if (d === 0 && (c === ',' || c === '\n')) break;
        j += 1;
      }
      const open = stack[stack.length - 1];
      out.push({
        expr: blockBody.slice(i + 3, j).trim(),
        key: open ? open.key : null,
        isArray: open ? open.isArray : false,
      });
      i = j;
    }
  }
  return out;
}

/** Bracket-match from an opening brace, returning the body between the braces. */
function bodyAt(text, openIndex) {
  let d = 0;
  let i = openIndex;
  for (; i < text.length; i += 1) {
    const c = text[i];
    if (c === '{') d += 1;
    else if (c === '}') {
      d -= 1;
      if (d === 0) return { body: text.slice(openIndex + 1, i), end: i };
    }
  }
  return null;
}

/**
 * Keys of a `{ ... }` object literal at `openIndex`.
 *
 * Handles shorthand members (`{ podSignatureUrl }`) as well as `key: value`,
 * and does not descend into nested literals — a nested `create: { ... }` block
 * belongs to a relation write, and flattening it reported `create` as if it
 * were a column of the parent model.
 */
/**
 * Advance past one member's value, to the `,` or `}` that ends it.
 *
 * Without this, `isDangerousGoods: dto.isDangerousGoods ?? false` yielded
 * `false` as a second key, because the value's trailing token looked like a
 * shorthand member.
 */
function skipValue(body, i) {
  let depth = 0;
  let quote = null;
  while (i < body.length) {
    const c = body[i];
    if (quote) {
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      i += 1;
      continue;
    }
    if (c === '{' || c === '[' || c === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === '}' || c === ']' || c === ')') {
      if (depth === 0) return i; // end of the enclosing object
      depth -= 1;
      i += 1;
      continue;
    }
    if (c === ',' && depth === 0) return i + 1;
    i += 1;
  }
  return i;
}

function objectKeys(text, openIndex) {
  const m = bodyAt(text, openIndex);
  if (!m) return null;
  const body = m.body;
  const keys = [];
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (/\s/.test(c) || c === ',') {
      i += 1;
      continue;
    }
    if (c === '}' || c === ')') break;
    // A nested spread contributes keys this cannot know — skip the value.
    if (c === '.' && body.slice(i, i + 3) === '...') {
      i = skipValue(body, i + 3);
      continue;
    }
    const id = /^([A-Za-z_$][\w$]*)/.exec(body.slice(i));
    if (!id) {
      i += 1;
      continue;
    }
    let j = i + id[1].length;
    while (j < body.length && /\s/.test(body[j])) j += 1;
    if (body[j] === ':') {
      keys.push(id[1]);
      i = skipValue(body, j + 1);
      continue;
    }
    // Shorthand member: `{ podSignatureUrl }`.
    if (body[j] === ',' || body[j] === '}' || j >= body.length) {
      keys.push(id[1]);
      i = j;
      continue;
    }
    i = j;
  }
  return keys;
}

/**
 * Keys of `...this.method(...)`: the first `return {` inside that method.
 * A helper that returns several different shapes yields the first — reported as
 * resolved but noted, so a reader knows it is one of possibly many.
 */
function helperKeys(source, name) {
  const sig = new RegExp(`(?:private\\s+|public\\s+)?${name}\\s*\\([^)]*\\)\\s*(?::[^{]*)?\\{`).exec(source);
  if (!sig) return null;
  const open = source.indexOf('{', sig.index + sig[0].length - 1);
  const body = bodyAt(source, open);
  if (!body) return null;
  const ret = /return\s*(\()?\s*\{/.exec(body.body);
  if (!ret) return null;
  const brace = body.body.indexOf('{', ret.index);
  return objectKeys(body.body, brace);
}

/**
 * Keys contributed by object literals written inside the spread expression
 * itself — the conditional forms:
 *
 *   ...(dto.status ? { status: dto.status } : {})
 *   ...(podImageUrl && { podImageUrl })
 *
 * These are the SAFE shape: the key is written literally in the source, so the
 * write can only ever use that name. Every branch is collected, because any of
 * them may be taken.
 */
function literalKeysInExpression(expr) {
  if (!expr.includes('{')) return null;
  const keys = new Set();
  // Brace depth only. Parens are transparent: `...(x ? { a: 1 } : {})` wraps
  // its literals in a ternary, and counting parens made them look nested and
  // skipped them.
  let braceDepth = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const c = expr[i];
    if (c === '{') {
      if (braceDepth === 0) {
        const found = objectKeys(expr, i);
        if (found) for (const k of found) keys.add(k);
      }
      braceDepth += 1;
    } else if (c === '}') {
      braceDepth -= 1;
    }
  }
  return keys.size ? [...keys] : null;
}

/** `pickAllowed(dto, RATE_CARD_FIELDS)` — resolve the allowlist constant. */
function allowlistKeys(source, expr) {
  const call = /(\w+)\s*\(([^()]*)\)/.exec(expr);
  if (!call) return null;
  const constName = [...call[2].matchAll(/([A-Z][A-Z0-9_]+)/g)].map((m) => m[1])[0];
  if (!constName) return null;
  const decl = new RegExp(`${constName}\\s*(?::[^=]+)?=\\s*\\[([^\\]]*)\\]`).exec(source);
  if (!decl) return null;
  const keys = [...decl[1].matchAll(/['"]([A-Za-z_]\w*)['"]/g)].map((m) => m[1]);
  return keys.length ? keys : null;
}

/** Keys of a `const x = { ... }` assignment, or of a destructured `...rest`. */
function variableKeys(source, name, files = [], pos = source.length) {
  const direct = new RegExp(`(?:const|let|var)\\s+${name}\\s*(?::[^=]+)?=\\s*\\{`).exec(source);
  if (direct) {
    const brace = source.indexOf('{', direct.index + direct[0].length - 1);
    return objectKeys(source, brace);
  }
  // `const dto = this.mapRowToWaybill(...)` — a helper's returned literal.
  const viaHelper = new RegExp(`(?:const|let|var)\\s+${name}\\s*(?::[^=]+)?=\\s*this\\.(\\w+)\\s*\\(`).exec(source);
  if (viaHelper) {
    const keys = helperKeys(source, viaHelper[1]);
    if (keys) return keys;
  }
  // `const { a, b, ...rest } = src` — find the destructuring that binds `name`.
  for (const rest of source.matchAll(/\{([^{}]*)\}\s*=\s*([A-Za-z_$][\w$]*)/g)) {
    if (!new RegExp(`\\.\\.\\.\\s*${name}\\b`).test(rest[1])) continue;
    const omitted = [...rest[1].matchAll(/([A-Za-z_]\w*)\s*,/g)].map((m) => m[1]);
    const src = rest[2];
    const srcDecl = new RegExp(`(?:const|let|var)\\s+${src}\\s*(?::[^=]+)?=\\s*\\{`).exec(source);
    let keys;
    if (srcDecl) {
      const brace = source.indexOf('{', srcDecl.index + srcDecl[0].length - 1);
      keys = objectKeys(source, brace);
    } else {
      keys = paramKeys(source, src, files, pos);
    }
    if (keys) return keys.filter((k) => !omitted.includes(k));
  }
  return null;
}

/** Declared properties of a DTO class, searched across the whole tree. */
function dtoKeys(files, typeName, seen = new Set()) {
  if (seen.has(typeName)) return null; // inheritance cycle
  seen.add(typeName);
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    const cls = new RegExp(`export\\s+class\\s+${typeName}\\b([^{]*)\\{`).exec(src);
    if (!cls) continue;
    const open = src.indexOf('{', cls.index + cls[0].length - 1);
    const m = bodyAt(src, open);
    if (!m) continue;
    const keys = [];
    for (const raw of m.body.split('\n')) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      if (!line || line.startsWith('@')) continue;
      const p = /^([A-Za-z_]\w*)[?]?\s*[:;]/.exec(line);
      if (p) keys.push(p[1]);
    }
    // `class UpdateX extends PartialType(CreateX) {}` inherits every field.
    if (!keys.length) {
      const parent = /(?:extends\s+)?PartialType\(\s*(\w+)\s*\)|extends\s+(\w+)/.exec(cls[1] ?? '');
      const parentName = parent ? (parent[1] ?? parent[2]) : null;
      if (parentName) {
        const inherited = dtoKeys(files, parentName, seen);
        if (inherited) return inherited;
      }
    }
    if (keys.length) return keys;
  }
  return null;
}

/**
 * Keys for a parameter, from its DTO type annotation.
 *
 * Deliberately the LAST annotation at or before `pos`. Searching the whole file
 * matched a different method's `dto` parameter and reported that method's
 * fields as if they were this one's — a parameter is only in scope after it is
 * declared, so the nearest preceding declaration is the one in scope.
 */
function paramKeys(source, name, files = [], pos = source.length) {
  const re = new RegExp(`[({,]\\s*${name}\\s*:\\s*([A-Za-z_]\\w*)\\s*[,)}]`, 'g');
  let last = null;
  for (const m of source.matchAll(re)) {
    if (m.index > pos) break;
    last = m;
  }
  if (last && /Dto$/.test(last[1])) return dtoKeys(files, last[1]);
  return null;
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

/**
 * @param {string} root backend directory
 * @returns {{findings: Array, files: number}}
 */
export function audit(root = ROOT) {
  const schema = readFileSync(join(root, 'prisma', 'schema.prisma'), 'utf8');
  const models = parseModels(schema);
  const modelByKey = new Map([...models.keys()].map((n) => [lower(n), n]));
  const files = walk(join(root, 'src'));
  const findings = [];

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const patterns = [
      ...DELEGATE_PATTERNS,
      ...txClientNames(source).map(
        (n) => new RegExp(`\\b${n}\\.(\\w+)\\.\\w+\\(`, 'g'),
      ),
    ];
    const matches = [];
    for (const pattern of patterns) {
      for (const m of source.matchAll(pattern)) matches.push(m);
    }

    for (const m of matches) {
      const called = m[1];
      if (!called) continue; // dynamic model name
      const modelName = modelByKey.get(called);
      if (!modelName) continue; // unknown delegate — the key checker's job
      const model = models.get(modelName);

      // Argument span of the call.
      let i = m.index + m[0].length;
      let depth = 1;
      while (i < source.length && depth > 0) {
        const c = source[i];
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        i += 1;
      }
      const arg = source.slice(m.index + m[0].length, i - 1);

      for (const d of arg.matchAll(/\bdata\s*:\s*\{/g)) {
        const argOpen = source.indexOf('{', m.index + m[0].length + d.index);
        const block = bodyAt(source, argOpen);
        if (!block) continue;
        for (const sp of spreadsIn(block.body)) {
          // An element spread inside an array value: not a key spread into
          // `data`, so there is nothing here for this audit to judge.
          if (sp.isArray) continue;
          const at = argOpen + d.index;
          const line = source.slice(0, at).split('\n').length;
          // Inside a Json column: free-form payload, never a defect.
          if (sp.key && model.jsonFields.has(sp.key)) continue;
          // Nested under a non-Json key: a relation write, not modelled here.
          if (sp.key && !model.jsonFields.has(sp.key)) continue;
          // sp.key === null -> the data root: target is the model's columns.
          const base = sp.expr.replace(/\?\.\w+|\.\w+/g, '');
          // Only declarations before this point are in scope.
          const pos = at;
          // Ordered by how much the answer can be trusted: a key written
          // literally in the expression is certain, an inferred DTO is not.
          let keys =
            literalKeysInExpression(sp.expr) ??
            (/^this\.\w+/.test(sp.expr)
              ? helperKeys(source, sp.expr.replace(/^this\./, '').split('(')[0])
              : null) ??
            allowlistKeys(source, sp.expr) ??
            (/^[A-Za-z_$][\w$]*$/.test(base)
              ? (variableKeys(source, base, files, pos) ?? paramKeys(source, base, files, pos))
              : null);
          const bad = keys ? keys.filter((k) => !model.fields.has(k)) : null;
          if (keys && bad.length) {
            findings.push({
              file: relative(root, file),
              line,
              model: modelName,
              expr: sp.expr,
              kind: 'unknown-key',
              detail: `${bad.join(', ')} not a column of ${modelName}`,
            });
          } else if (!keys) {
            findings.push({
              file: relative(root, file),
              line,
              model: modelName,
              expr: sp.expr,
              kind: 'unresolved',
              detail: `cannot resolve the keys of '${sp.expr}'`,
            });
          }
        }
      }
    }
  }
  return { findings, files: files.length };
}

export const prismaSpreadAudit = audit;

const isCli = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isCli) {
  const { findings, files } = audit();
  const byKind = { 'unknown-key': 0, unresolved: 0 };
  for (const f of findings) {
    byKind[f.kind] += 1;
    console.log(`${f.file}:${f.line}  [${f.kind}]  ${f.model}  ...${f.expr}  — ${f.detail}`);
  }
  console.log(
    `\nprisma spread audit: ${findings.length} finding(s) over ${files} files ` +
      `(${byKind['unknown-key']} unknown key, ${byKind.unresolved} unresolved)`,
  );
  process.exit(byKind['unknown-key'] === 0 ? 0 : 1);
}
