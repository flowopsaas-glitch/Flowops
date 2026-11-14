#!/usr/bin/env node
/**
 * Generate a local stand-in for the Prisma client.
 *
 * `prisma generate` needs to reach binaries.prisma.sh for the query engine. In a
 * sandbox without that route (or when the engine download is blocked) every
 * backend spec fails at import time — including specs that never touch a
 * database — which makes it impossible to tell "my change broke this" from
 * "the client isn't generated".
 *
 * This writes `node_modules/.prisma/client/default.js` containing:
 *   - every enum from prisma/schema.prisma, with its real member names;
 *   - a PrismaClient whose query methods return empty results.
 *
 * It is NOT a test double for behaviour: it has no query semantics. Specs that
 * assert on query behaviour should inject their own fake (see
 * `src/audit/audit-trail.testkit.ts`). This exists so the *rest* of the suite
 * can at least load.
 *
 * node_modules is never committed, so this file has no effect on a real build.
 *
 * Usage:  node scripts/local-prisma-stub.mjs
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const schemaPath = join(here, '..', 'prisma', 'schema.prisma');
const outDir = join(here, '..', 'node_modules', '.prisma', 'client');

/** Pull `enum Name { A B ... }` blocks out of the schema. */
function parseEnums(schema) {
  const enums = {};
  const pattern = /^enum\s+(\w+)\s*\{([\s\S]*?)^\}/gm;

  for (const match of schema.matchAll(pattern)) {
    const [, name, body] = match;
    const members = body
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, '').trim())
      .filter(Boolean)
      .map((line) => line.split(/\s+/)[0])
      .filter((token) => /^[A-Z0-9_]+$/.test(token));

    if (members.length) enums[name] = Object.fromEntries(members.map((m) => [m, m]));
  }

  return enums;
}

/** Field names per model, so `prisma.<model>` exists with a plausible surface. */
function parseModels(schema) {
  return [...schema.matchAll(/^model\s+(\w+)\s*\{/gm)].map((m) => m[1]);
}

/**
 * `Prisma.dmmf.datamodel.models` — the schema as data.
 *
 * Real Prisma exposes the datamodel at runtime, and specs use it to check their
 * own writes against the schema rather than against a hand-copied field list
 * (see rail-tariff.service.spec.ts). Only `name` and `fields[].name` are
 * supplied; that is the whole of what the codebase reads.
 */
function parseDatamodel(schema) {
  const models = [];
  for (const match of schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const [, name, body] = match;
    const fields = [];
    const compound = [];
    const fkScalars = new Set();
    for (const raw of body.split('\n')) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      if (!line) continue;
      // `@@unique([a, b])` / `@@id([a, b])` become a single input key `a_b`,
      // which exists as no field. Prisma generates it, so this stub must too.
      if (line.startsWith('@@')) {
        const m = /@@(?:unique|id)\(\[([^\]]+)\]/.exec(line);
        if (m) {
          compound.push(m[1].split(',').map((p) => p.trim().replace(/["']/g, '')).join('_'));
        }
        continue;
      }
      // `company Company @relation(fields: [companyId], ...)` — in a checked
      // create input the caller writes `company: { connect }` instead of the
      // scalar, so the FK scalar cannot be required.
      const fk = /fields:\s*\[([^\]]+)\]/.exec(line);
      if (fk) for (const f of fk[1].split(',')) fkScalars.add(f.trim());
      const field = /^([A-Za-z_]\w*)\s+(\S+)/.exec(line);
      if (!field) continue;
      fields.push({
        name: field[1],
        type: field[2].replace(/[?[\]]/g, ''),
        isRequired: !field[2].includes('?'),
        isList: field[2].includes('['),
        // Everything after the type: `@id`, `@default(...)`, `@updatedAt`,
        // `@relation(fields: [...])`. Needed to tell which required columns a
        // create must supply — a required field with a default does not.
        attrs: line.slice(line.indexOf(field[2]) + field[2].length),
      });
    }
    models.push({ name, fields, compound, fkScalars: [...fkScalars] });
  }
  return models;
}

/**
 * `Prisma.*` type names the codebase references (`Prisma.RailSlotApplicationWhereInput`, …).
 *
 * Real Prisma generates one per model and per operation; reproducing that set is
 * pointless, but TypeScript needs the name to exist. Reading them out of `src`
 * keeps this accurate without enumerating: whatever the code asks for, it gets.
 */
function collectPrismaTypeNames(dir) {
  const names = new Set();
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        walk(full);
        continue;
      }
      if (!/\.ts$/.test(entry.name)) continue;
      const text = readFileSync(full, 'utf8');
      for (const match of text.matchAll(/\bPrisma\.([A-Z]\w*)/g)) names.add(match[1]);
    }
  };
  walk(dir);
  return [...names].sort();
}

/**
 * Type names imported from '@prisma/client' that are neither a model nor an
 * enum — `CustomsDeclaration`, `WaybillStatusType`, and so on. Real Prisma
 * emits them; this stub has to as well, or `npm run build` reports missing
 * exports in files that are perfectly correct.
 */
function collectClientTypeImports(dir, known) {
  const names = new Set();
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        walk(full);
        continue;
      }
      if (!/\.ts$/.test(entry.name)) continue;
      const text = readFileSync(full, 'utf8');
      for (const match of text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]@prisma\/client['"]/g)) {
        for (const raw of match[1].split(',')) {
          // `{ type Foo }` and `{ Foo as Bar }` both occur in this codebase.
          const parts = raw.trim().split(/\s+as\s+/);
          const name = parts[parts.length - 1].trim().replace(/^(?:type|typeof)\s+/, '');
          if (!name || known.has(name) || names.has(name)) continue;
          names.add(name);
        }
      }
    }
  };
  walk(dir);
  return [...names].sort();
}

const schema = readFileSync(schemaPath, 'utf8');
const enums = parseEnums(schema);
const models = parseModels(schema);
const datamodel = parseDatamodel(schema);

const client = `// GENERATED LOCALLY by scripts/local-prisma-stub.mjs — do not edit, do not commit.
// Stand-in for the generated Prisma client: real enum names, no query semantics.
/* eslint-disable */

const enums = ${JSON.stringify(enums, null, 2)};

const empty = () => Promise.resolve([]);
const nothing = () => Promise.resolve(null);
const zero = () => Promise.resolve(0);
const one = () => Promise.resolve({ count: 0 });

const delegate = {
  findMany: empty,
  findFirst: nothing,
  findUnique: nothing,
  findUniqueOrThrow: nothing,
  create: (args) => Promise.resolve(args && args.data ? { id: 'stub-id', ...args.data } : { id: 'stub-id' }),
  createMany: one,
  update: (args) => Promise.resolve(args && args.data ? { id: 'stub-id', ...args.data } : { id: 'stub-id' }),
  updateMany: one,
  upsert: (args) => Promise.resolve(args && args.create ? { id: 'stub-id', ...args.create } : { id: 'stub-id' }),
  delete: nothing,
  deleteMany: one,
  count: zero,
  aggregate: empty,
  groupBy: empty,
};

class PrismaClient {
  constructor() {
    this.$queryRaw = async () => [{ 1: 1 }];
    this.$executeRaw = async () => 1;
    this.$connect = async () => {};
    this.$disconnect = async () => {};
    this.$transaction = async (fn) => (typeof fn === 'function' ? fn(this) : Promise.all(fn));
    this.$on = () => {};
  }
}

for (const model of ${JSON.stringify(models)}) {
  const key = model.charAt(0).toLowerCase() + model.slice(1);
  PrismaClient.prototype[key] = delegate;
}

const dmmf = { datamodel: { models: ${JSON.stringify(datamodel)} } };

/**
 * Real Prisma throws this for constraint violations and callers branch on
 * instanceof and .code (rail-timetable.service.ts). Without it the branch
 * itself throws, which reads as a bug in the caller.
 */
class PrismaClientKnownRequestError extends Error {
  constructor(message, options) {
    super(message);
    const { code, clientVersion, meta, batchRequestIdx } = options || {};
    this.code = code;
    this.clientVersion = clientVersion;
    this.meta = meta;
    this.batchRequestIdx = batchRequestIdx;
    this.name = 'PrismaClientKnownRequestError';
  }
}

class PrismaClientValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PrismaClientValidationError';
  }
}

class PrismaClientInitializationError extends Error {
  constructor(message, clientVersion) {
    super(message);
    this.clientVersion = clientVersion;
    this.name = 'PrismaClientInitializationError';
  }
}

const Prisma = {
  ...enums,
  dmmf,
  PrismaClientKnownRequestError,
  PrismaClientValidationError,
  PrismaClientInitializationError,
};

module.exports = {
  PrismaClient,
  Prisma,
  ...enums,
  dmmf,
  PrismaClientKnownRequestError,
  PrismaClientValidationError,
  PrismaClientInitializationError,
  default: { PrismaClient, Prisma },
};
`;

/*
 * The .d.ts is the half that matters most: without it TypeScript reports
 * "Property 'trackingEvent' does not exist on type 'PrismaService'" for every
 * query in the codebase, and `npm test` (ts-jest, diagnostics on) refuses to
 * run any suite that imports the service. Enum members are emitted verbatim
 * from the schema, so `UserRole.MANAGER` resolves to the real thing.
 *
 * Row shapes are real interfaces. Query ARGUMENTS are typed per model from the
 * schema, so a call naming a column that does not exist is a type error here
 * and not a production incident — see the block above the input-type generator
 * for what is modelled and what deliberately is not.
 *
 * One thing this cannot do, and no type system can: catch a field name that
 * arrives by spreading an `any`. `data: { ...llmResult }` type-checks against
 * any model, because TypeScript does not apply excess-property checking to
 * spreads. That is how the email-to-waybill promotion shipped five wrong field
 * names. It is caught instead by reading the extractor's output keys against
 * the schema — see scripts/check-prisma-query-keys.mjs and
 * src/ai/ai-autonomy.service.spec.ts.
 */
const enumDecls = Object.entries(enums)
  .map(([name, members]) => {
    const keys = Object.keys(members);
    const objectEntries = keys.map((k) => `  readonly ${k}: '${k}';`).join('\n');
    const union = keys.map((k) => `'${k}'`).join(' | ');
    return `export declare const ${name}: {\n${objectEntries}\n};\nexport type ${name} = ${union};`;
  })
  .join('\n\n');

const modelKeys = models
  .map((m) => `  ${m.charAt(0).toLowerCase() + m.slice(1)}: PrismaDelegate<${m}>;`)
  .join('\n');

/*
 * Row shapes.
 *
 * `any` was not good enough: `{ ...withoutShareToken(row), ...metrics }` where
 * `row` is `any` resolves to just `metrics`, because spreading `any` contributes
 * nothing — which turned a correct controller into four type errors. An
 * interface per model restores the field names, so a spread behaves the way it
 * would with the real client.
 *
 * No index signature, deliberately: `Omit<T, K>` is built on `keyof T`, and an
 * index signature makes `keyof T` just `string | number`, so `Omit` would drop
 * every named field and a spread of the result would carry nothing. Real Prisma
 * types have exact keys for the same reason.
 *
 * The cost is that a `select`-narrowed result still types as the full row (the
 * stub cannot see the selection). That is looser than the real client, never
 * tighter, so it cannot invent an error that a real build would not also report.
 * Field-level correctness is checked against the schema by
 * scripts/check-prisma-query-keys.mjs.
 */
const SCALAR_TS = {
  String: 'string',
  Int: 'number',
  BigInt: 'number',
  Float: 'number',
  Decimal: 'number',
  Boolean: 'boolean',
  DateTime: 'Date',
  Json: 'any',
  Bytes: 'Uint8Array',
};

/** A relation, rather than a scalar or an enum. */
const isRelation = (field) => !SCALAR_TS[field.type] && !enums[field.type];

const tsTypeOf = (field) => {
  // An enum member map is truthy but not a type name: the field's type is the
  // enum's NAME, which is emitted alongside it.
  const base = SCALAR_TS[field.type] ?? (enums[field.type] ? field.type : 'any');
  if (field.isList) return `${base}[]`;
  return field.isRequired ? base : `${base} | null`;
};

/**
 * One row line.
 *
 * Relations are optional: `create()`/`update()` return scalars only unless the
 * caller asked for an `include`, so a required relation field would make every
 * correct prisma call that returns a row fail to compile. `_count` is the same
 * story — Prisma adds it only when selected — but every model can carry one, so
 * each interface gets the field.
 */
const fieldLine = (field) => {
  if (isRelation(field)) {
    // A to-many relation is `any[]`, a to-one is optional. The stub cannot model
    // `GetPayload<{ include }>`, so it cannot tell an included row from a bare
    // one; typing to-many as required is the same latitude the old `any`
    // delegate gave, and every to-many relation the code reads is `include`d.
    return field.isList ? `  ${field.name}: any[];` : `  ${field.name}?: any;`;
  }
  return `  ${field.name}: ${tsTypeOf(field)};`;
};

const modelTypes = datamodel
  .map(({ name, fields }) => {
    const rows = [...fields.map(fieldLine), '  _count?: Record<string, number>;'].join('\n');
    return `export interface ${name} {\n${rows}\n}`;
  })
  .join('\n\n');

const srcDir = join(here, '..', 'src');
/*
 * Per-model INPUT types with real field names.
 *
 * For years this stub typed every query argument as `any`, which made
 * `tsc --noEmit` locally blind to the single most common way this codebase
 * breaks: a Prisma call naming a column that does not exist. Two shipped
 * defects came from exactly that — an email-to-waybill promotion that spread
 * nonexistent field names into `create({ data })` (never once succeeded), and a
 * customer live-tracking link that wrote a `liveTrackingToken` column that had
 * no schema and no migration (a public endpoint, never once worked).
 *
 * Reproducing Prisma's whole input-type lattice is neither possible here nor
 * necessary. The defect class is "the field name is wrong", and catching that
 * needs accurate KEY names, not accurate value types. So: every generated type
 * lists the model's real fields, and value types are permissive.
 *
 * Deliberate limits, so the stub never invents an error a real build would not
 * also report:
 *   - relation fields are optional `any`, because nested create/connect shapes
 *     are not modelled;
 *   - `where` accepts every field, so relation filters (`{ is: null }`) and any
 *     operator are fine;
 *   - update inputs are all-optional, which is what Prisma's
 *     `UpdateManyMutationInput` is.
 *
 * Requiredness on create is the one place this is strict, because it is where
 * the real bugs were: a column is required unless it is nullable, a list, a
 * relation, or carries `@default`/`@updatedAt`.
 */
const hasDefault = (f) => /@default\s*\(/.test(f.attrs ?? '') || /@updatedAt\b/.test(f.attrs ?? '');

/** The type of a value in a create input. Nullable columns accept null. */
const createValueType = (field) => {
  if (isRelation(field)) return 'any';
  return tsTypeOf(field);
};

/**
 * A column a create must supply: required, no default, not a relation, not a
 * list, and not a foreign-key scalar. The FK carve-out is what a checked input
 * is — `company: { connect: { id } }` satisfies companyId — and this stub merges
 * the checked and unchecked inputs, so it has to accept both spellings.
 */
const mustSupply = (field, model) =>
  field.isRequired &&
  !field.isList &&
  !isRelation(field) &&
  !hasDefault(field) &&
  !(model.fkScalars ?? []).includes(field.name);

const orderByFields = (model) =>
  model.fields.map((f) => `  ${f.name}?: any;`).join('\n');

const whereFields = (model) =>
  [
    ...model.fields.map((f) => `  ${f.name}?: any;`),
    ...(model.compound ?? []).map((c) => `  ${c}?: any;`),
    '  OR?: any;',
    '  AND?: any;',
    '  NOT?: any;',
  ].join('\n');

const updateFields = (model) => model.fields.map((f) => `  ${f.name}?: any;`).join('\n');

const createFields = (model) =>
  model.fields
    .map((f) => {
      const required = mustSupply(f, model);
      const opt = required ? '' : '?';
      // An optional column may be omitted or explicitly cleared; Prisma's own
      // checked input is looser here too.
      // tsTypeOf already carries `| null` for a nullable column; only `undefined`
      // needs adding, so an explicit `field: undefined` write still compiles.
      const type = required ? createValueType(f) : `${createValueType(f)} | undefined`;
      return `  ${f.name}${opt}: ${type};`;
    })
    .join('\n');

/*
 * Suffixed with `Type` so the `Prisma` namespace below can alias the unsuffixed
 * names the codebase writes (`Prisma.WaybillWhereInput`) without a declaration
 * referring to itself.
 */
const inputTypeDecls = [];
const generatedTypes = new Map(); // 'WaybillWhereInput' -> 'WaybillWhereInputType'
for (const model of datamodel) {
  const { name } = model;
  for (const [suffix, body] of [
    ['WhereInput', whereFields(model)],
    ['OrderByInput', orderByFields(model)],
    ['CreateInput', createFields(model)],
    ['UpdateInput', updateFields(model)],
  ]) {
    const typeName = `${name}${suffix}Type`;
    inputTypeDecls.push(`export interface ${typeName} {\n${body}\n}`);
    generatedTypes.set(`${name}${suffix}`, typeName);
  }
}
const inputTypes = inputTypeDecls.join('\n\n');

const delegateFor = (model) => {
  const key = model.charAt(0).toLowerCase() + model.slice(1);
  return `  ${key}: PrismaDelegate<${model}, ${model}WhereInputType, ${model}OrderByInputType, ${model}CreateInputType, ${model}UpdateInputType>;`;
};
const typedDelegates = models.map(delegateFor).join('\n');

const prismaTypeNames = collectPrismaTypeNames(srcDir);
const knownExports = new Set([
  ...models,
  ...Object.keys(enums),
  'PrismaClient',
  'Prisma',
  'PrismaClientKnownRequestError',
  'PrismaClientValidationError',
  'PrismaClientInitializationError',
  'dmmf',
]);
const clientTypeImports = collectClientTypeImports(srcDir, knownExports);
const prismaTypes = prismaTypeNames
  .map((name) => {
    // `Prisma.WaybillWhereInput` and friends now resolve to the generated
    // input type, so an annotation is checked against the real field names.
    const real = generatedTypes.get(name);
    return real
      ? `  type ${name}<T = any, U = any, V = any> = ${real};`
      : `  type ${name}<T = any, U = any, V = any> = any;`;
  })
  .join('\n');

// Types the codebase imports that the schema does not describe one-to-one.
const namedTypeExports = clientTypeImports.map((name) => `export type ${name} = any;`).join('\n');

const dts = `// GENERATED LOCALLY by scripts/local-prisma-stub.mjs — do not edit, do not commit.
/* eslint-disable */

/**
 * Rows are any.
 *
 * Tried Record<string, any> first, on the theory that it would keep property
 * access while resisting typos. It is worse: an index-signature row is NOT
 * assignable to the concrete shapes this codebase passes around
 * ({ id: string; name: string }), so it produced 228 errors where any produced
 * 8 — all of them artefacts of the stub, in code this change does not touch.
 * any is the permissive approximation real Prisma types are being stood in for;
 * it is only for local loading, never for verified behaviour.
 */
export type PrismaRow = any;

export interface PrismaDelegate<
  Row = any,
  Where = any,
  OrderBy = any,
  CreateData = any,
  UpdateData = any,
> {
  findMany(args?: {
    where?: Where;
    orderBy?: OrderBy | OrderBy[];
    select?: any;
    include?: any;
    take?: number;
    skip?: number;
    cursor?: any;
    distinct?: any;
  }): Promise<Row[]>;
  findFirst(args?: {
    where?: Where;
    orderBy?: OrderBy | OrderBy[];
    select?: any;
    include?: any;
    take?: number;
    skip?: number;
    cursor?: any;
    distinct?: any;
  }): Promise<Row | null>;
  findFirstOrThrow(args?: {
    where?: Where;
    orderBy?: OrderBy | OrderBy[];
    select?: any;
    include?: any;
    take?: number;
    skip?: number;
    cursor?: any;
    distinct?: any;
  }): Promise<Row>;
  findUnique(args?: { where?: Where; select?: any; include?: any }): Promise<Row | null>;
  findUniqueOrThrow(args?: { where?: Where; select?: any; include?: any }): Promise<Row>;
  // data is required, as it is on the real client. It is the argument every
  // one of this codebase's shipped field-name defects was written into.
  create(args: { data: CreateData; select?: any; include?: any }): Promise<Row>;
  createMany(args?: { data: CreateData | CreateData[]; skipDuplicates?: boolean }): Promise<{ count: number }>;
  update(args: { data: UpdateData; where?: Where; select?: any; include?: any }): Promise<Row>;
  updateMany(args: { data: UpdateData; where?: Where }): Promise<{ count: number }>;
  upsert(args: {
    create: CreateData;
    update: UpdateData;
    where?: Where;
    select?: any;
    include?: any;
  }): Promise<Row>;
  delete(args?: { where?: Where; select?: any; include?: any }): Promise<Row>;
  deleteMany(args?: { where?: Where }): Promise<{ count: number }>;
  count(args?: {
    where?: Where;
    orderBy?: OrderBy | OrderBy[];
    select?: any;
    take?: number;
    skip?: number;
    cursor?: any;
    distinct?: any;
  }): Promise<number>;
  // Not modelled: the shape of the result depends on the aggregate requested.
  aggregate(args?: any): Promise<any>;
  groupBy(args?: any): Promise<any[]>;
}

${enumDecls}

${modelTypes}

${inputTypes}

${namedTypeExports}

export declare namespace Prisma {
  type TransactionClient = PrismaClient;
  type JsonValue = any;
  type Decimal = any;
  type InputJsonValue = any;
  type InputJsonObject = any;
${prismaTypes}
}

export declare class PrismaClient {
  constructor(options?: any);
${typedDelegates}
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
  $on(event: string, callback: (...args: any[]) => void): void;
  $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, options?: any): Promise<T>;
  $transaction<T extends any[]>(promises: T): Promise<any>;
  $queryRaw<T = any>(query: TemplateStringsArray | string, ...values: any[]): Promise<T>;
  $executeRaw(query: TemplateStringsArray | string, ...values: any[]): Promise<number>;
  $queryRawUnsafe<T = any>(query: string, ...values: any[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: any[]): Promise<number>;
}

export declare const Prisma: Record<string, any>;

export declare class PrismaClientKnownRequestError extends Error {
  readonly code: string;
  readonly clientVersion?: string;
  readonly meta?: any;
  constructor(message: string, options?: any);
}
export declare class PrismaClientValidationError extends Error {}
export declare class PrismaClientInitializationError extends Error {}
export declare const dmmf: any;

export default PrismaClient;
`;

// A real `prisma generate` always emits index.d.ts alongside the model files.
// If that is present, a genuine client exists and this script must not shadow
// it — `@prisma/client` re-exports `.prisma/client/default`, so writing there
// would break a working install in a way that looks like a Prisma bug.
const realClient = join(outDir, 'index.d.ts');
if (existsSync(realClient) && !process.argv.includes('--force')) {
  process.stderr.write(
    `Refusing to overwrite a generated Prisma client at ${realClient}.\n` +
      'A real client is better than this stub — nothing to do. Pass --force only if\n' +
      'you are certain the existing one is itself a leftover stub.\n',
  );
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'default.js'), client, 'utf8');
writeFileSync(join(outDir, 'default.d.ts'), dts, 'utf8');
process.stdout.write(
  `local Prisma stub: ${Object.keys(enums).length} enums, ${models.length} models -> ${join(outDir, 'default.js')} + default.d.ts\n`,
);
