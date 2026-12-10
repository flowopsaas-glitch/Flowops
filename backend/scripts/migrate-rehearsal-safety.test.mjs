import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import pg from "pg";
import {
  parseHistory,
  parseMigration,
  compareInventory,
  decide,
  buildMigration,
  ledgerChecksumsFor,
  ledgerFindings,
  safetyChecks,
  readInventory,
  normalizeDefault,
  normalizeForeignKeyActions,
  renderReport,
  assertDisposableTarget,
  describeTarget,
  parseOptions,
  inspectDatabase,
  writeReports,
  checkedQuery,
  main,
  QUERIES,
  IDENTITY_QUERY,
} from "./migrate-rehearsal.mjs";

const SQL = `CREATE TYPE "State" AS ENUM ('DRAFT', 'APPROVED');
CREATE TABLE "Widget" (
    "id" TEXT NOT NULL,
    "code" TEXT,
    "label" TEXT NOT NULL DEFAULT 'ABC',
    "state" "State" NOT NULL DEFAULT 'DRAFT',
    "parentId" TEXT,
    CONSTRAINT "Widget_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Widget_code_key" ON "Widget"("code");
ALTER TABLE "Widget" ADD CONSTRAINT "Widget_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Widget"("id") ON DELETE CASCADE ON UPDATE CASCADE;`;
const migration = () => ({
  ...parseMigration(SQL),
  path: "/fixture/20260926130650_init/migration.sql",
  sha256: "a".repeat(64),
});
const matching = () => {
  const m = migration();
  return {
    tables: structuredClone(m.tables),
    enums: structuredClone(m.enums),
    indexes: structuredClone(m.indexes),
    foreignKeys: structuredClone(m.foreignKeys),
    primaryKeys: [{ name: "Widget_pkey", table: "Widget", columns: ["id"] }],
    migrationBookkeeping: {
      present: false,
      readable: true,
      records: [],
      applied: [],
    },
    unsupported: [],
  };
};
const record = (overrides) => ({
  migration_name: "20260926130650_init",
  checksum: "a".repeat(64),
  finished_at: "2026-09-27",
  rolled_back_at: null,
  applied_steps_count: 1,
  ...overrides,
});
const withLedger = (records) => ({
  ...matching(),
  migrationBookkeeping: { present: true, readable: true, records },
});
const target = {
  host: "localhost",
  database: "flowops_clone",
  role: "inspector",
  port: 5432,
  local: true,
};
const options = {
  target,
  sourceRevision: "b".repeat(40),
  migrationRevision: "d".repeat(40),
  cloneSource: "synthetic fixture only",
};
const identity = () => ({
  database: target.database,
  role: target.role,
  session_role: target.role,
  read_only: "on",
  isolation: "repeatable read",
  row_security: "off",
  search_path: "pg_catalog, public",
  server_version: "16.0",
  server_address: "127.0.0.1",
});
function fakeClient(handler = () => undefined) {
  const calls = [];
  return {
    calls,
    query: async (sql) => {
      calls.push(sql);
      const value = await handler(sql);
      if (value !== undefined) return { rows: value };
      if (sql === IDENTITY_QUERY) return { rows: [identity()] };
      if (sql === QUERIES.migrationBookkeeping)
        return { rows: [{ present: false }] };
      if (/^SELECT.*(?:COUNT|SUM)/s.test(sql))
        return { rows: [{ count: "0" }] };
      return { rows: [] };
    },
  };
}
const validArgs = () => [
  "--mode",
  "inspect",
  "--i-have-a-clone",
  "--migration",
  "/fixture/migration.sql",
  "--migration-sha256",
  "a".repeat(64),
  "--report",
  "/fixture/report.md",
  "--source-revision",
  "b".repeat(40),
  "--migration-revision",
  "d".repeat(40),
  "--expected-host",
  "localhost",
  "--expected-database",
  "flowops_clone",
  "--expected-role",
  "inspector",
  "--clone-source",
  "approved backup reference",
];
const env = {
  REHEARSAL_DATABASE_URL:
    "postgresql://inspector:synthetic@localhost/flowops_clone",
};

for (const [name, mutate] of [
  [
    "index rename",
    (i) => {
      i.indexes[0].name = "renamed";
    },
  ],
  [
    "foreign-key actions",
    (i) => {
      i.foreignKeys[0].actions = "ON DELETE RESTRICT";
    },
  ],
  [
    "foreign-key name",
    (i) => {
      i.foreignKeys[0].name = "renamed";
    },
  ],
  [
    "primary-key name",
    (i) => {
      i.primaryKeys[0].name = "renamed";
    },
  ],
  [
    "enum order",
    (i) => {
      i.enums[0].values.reverse();
    },
  ],
  [
    "literal case",
    (i) => {
      i.tables[0].columns.find((c) => c.name === "label").default = "'abc'";
    },
  ],
]) {
  test(`audit regression: ${name} cannot produce a matching-schema verdict`, () => {
    const m = migration(),
      i = matching();
    mutate(i);
    const c = compareInventory(m, i);
    assert.equal(c.identical, false);
    assert.equal(decide(m, i, c).verdict, "drift");
  });
}
test("index access method is significant", () => {
  const m = migration(),
    i = matching();
  m.indexes[0].unique = false;
  i.indexes[0].unique = false;
  i.indexes[0].method = "hash";
  assert.equal(compareInventory(m, i).identical, false);
});
test("defaults retain data case, spaces, doubled quotes, and cast-like substrings", () => {
  for (const literal of [
    "'ABC'",
    "'has  two spaces'",
    "'It''s Mixed CASE'",
    "'value::text'",
    '"CaseSensitiveFunction"()',
  ])
    assert.equal(normalizeDefault(literal), literal);
  assert.notEqual(
    normalizeDefault("'ABC'::text"),
    normalizeDefault("'abc'::text"),
  );
  assert.equal(normalizeDefault("((now()))"), "current_timestamp");
});
test("referential actions normalize defaults without losing deferral and match semantics", () => {
  assert.notEqual(
    normalizeForeignKeyActions("ON DELETE CASCADE"),
    normalizeForeignKeyActions("ON DELETE RESTRICT"),
  );
  assert.notEqual(
    normalizeForeignKeyActions("DEFERRABLE INITIALLY DEFERRED"),
    normalizeForeignKeyActions("NOT DEFERRABLE"),
  );
  assert.notEqual(
    normalizeForeignKeyActions("MATCH FULL"),
    normalizeForeignKeyActions("MATCH SIMPLE"),
  );
});
test("unsupported migration statements and partial indexes cannot be silently accepted", () => {
  const m = {
    ...migration(),
    ...parseMigration(
      SQL +
        '\nCREATE VIEW "secret" AS SELECT 1;\nCREATE INDEX "partial" ON "Widget"("code") WHERE "code" ~ \'^A\';',
    ),
  };
  assert.equal(m.unsupported.length, 2);
  assert.equal(
    decide(m, matching(), compareInventory(m, matching())).verdict,
    "unknown",
  );
});
test("catalog-discovered unsupported objects force an unknown verdict", () => {
  const i = matching();
  i.unsupported.push({ kind: "row-security", name: "Widget" });
  assert.equal(
    decide(migration(), i, compareInventory(migration(), i)).verdict,
    "unknown",
  );
});
for (const [name, ledger] of [
  ["unreadable", { present: true, readable: false, records: [] }],
  ["unfinished", { present: true, records: [record({ finished_at: null })] }],
  [
    "rolled back",
    { present: true, records: [record({ rolled_back_at: "2026-09-27" })] },
  ],
  [
    "checksum mismatch",
    { present: true, records: [record({ checksum: "c".repeat(64) })] },
  ],
  [
    "metadata missing",
    { present: true, records: [record({ applied_steps_count: undefined })] },
  ],
  ["duplicate successes", { present: true, records: [record({}), record({})] }],
]) {
  test(`ledger ${name} is explicit HOLD evidence, not already-applied`, async () => {
    const m = migration(),
      i = matching();
    i.migrationBookkeeping = ledger;
    assert.notEqual(ledgerFindings(m, i).length, 0);
    assert.equal(decide(m, i, compareInventory(m, i)).verdict, "unknown");
    const findings = await safetyChecks(
      fakeClient(),
      m,
      compareInventory(m, i),
      i,
    );
    assert.ok(findings.some((f) => f.kind === "migration-ledger"));
  });
}
test("completed checksum-matching baseline with zero applied steps is valid ledger evidence", () => {
  const m = migration(),
    i = withLedger([record({ applied_steps_count: 0 })]);
  assert.deepEqual(ledgerFindings(m, i), []);
  assert.equal(decide(m, i, compareInventory(m, i)).verdict, "already-applied");
});
test("a previous rolled-back record does not erase a later valid success", () => {
  const i = withLedger([
    record({ rolled_back_at: "old", checksum: "old" }),
    record({}),
  ]);
  assert.deepEqual(ledgerFindings(migration(), i), []);
});
test("unknown findings are complete, even after fifty permission failures", async () => {
  const m = migration(),
    i = matching(),
    c = compareInventory(m, i);
  c.indexesOnlyInMigration = Array.from({ length: 50 }, (_, n) => ({
    name: `key${n}`,
    table: "Widget",
    columns: [`col${n}`],
    unique: true,
  }));
  const client = fakeClient((sql) => {
    if (sql.startsWith("SELECT"))
      throw Object.assign(new Error("DO NOT EXPOSE DATABASE VALUES"), {
        code: "42501",
      });
  });
  const checks = [],
    findings = await safetyChecks(client, m, c, i, checks);
  assert.equal(findings.length, 51); // 50 constraint checks plus visibility
  assert.equal(checks.length, 51);
  assert.equal(
    client.calls.filter((c) => c === "ROLLBACK TO SAVEPOINT rehearsal_check")
      .length,
    51,
  );
  assert.ok(!JSON.stringify(findings).includes("DO NOT EXPOSE"));
});
test("required-column and primary-key checks run against populated tables", async () => {
  const m = migration(),
    i = matching();
  i.primaryKeys = [];
  m.tables[0].columns.push({
    name: "newRequired",
    type: "text",
    notNull: true,
    default: null,
  });
  const client = fakeClient((sql) =>
    /^SELECT.*COUNT/s.test(sql) ? [{ count: "2" }] : undefined,
  );
  const findings = await safetyChecks(client, m, compareInventory(m, i), i);
  for (const kind of [
    "primary-key-duplicates",
    "primary-key-nulls",
    "new-required-column",
  ])
    assert.ok(
      findings.some((f) => f.kind === kind && f.severity === "blocking"),
    );
});
test("default/backfill behavior for new required columns is unknown, never assumed safe", async () => {
  const m = migration(),
    i = matching();
  m.tables[0].columns.push({
    name: "newRequired",
    type: "text",
    notNull: true,
    default: "unknown_function()",
  });
  assert.ok(
    (await safetyChecks(fakeClient(), m, compareInventory(m, i), i)).some(
      (f) =>
        f.kind === "new-required-column-default" && f.severity === "unknown",
    ),
  );
});
test("nullable unique composite keys exclude all NULL-containing tuples", async () => {
  const m = migration(),
    i = matching(),
    c = compareInventory(m, i);
  c.indexesOnlyInMigration = [
    { name: "unique", table: "Widget", unique: true, columns: ["a", "b"] },
  ];
  const client = fakeClient();
  await safetyChecks(client, m, c, i);
  const sql = client.calls.find((c) => c.includes("SUM(duplicates)"));
  assert.match(sql, /WHERE "a" IS NOT NULL AND "b" IS NOT NULL/);
  assert.match(sql, /FROM "public"\."Widget"/);
});
test("composite MATCH SIMPLE foreign key skips partially NULL references", async () => {
  const m = migration(),
    i = matching(),
    c = compareInventory(m, i);
  c.foreignKeysOnlyInMigration = [
    {
      name: "fk",
      table: "Widget",
      refTable: "Widget",
      columns: ["a", "b"],
      refColumns: ["x", "y"],
    },
  ];
  const client = fakeClient();
  await safetyChecks(client, m, c, i);
  const sql = client.calls.find((c) => c.includes("NOT EXISTS"));
  assert.match(sql, /child\."a" IS NOT NULL AND child\."b" IS NOT NULL/);
  assert.match(sql, /child\."b" = parent\."y"/);
});
test("matching schema still probes every table for visibility", async () => {
  const m = migration(),
    i = matching();
  const client = fakeClient((sql) => {
    if (sql.includes("AS accessible"))
      throw Object.assign(new Error("restricted"), { code: "42501" });
  });
  const findings = await safetyChecks(client, m, compareInventory(m, i), i);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, "table-visibility");
  assert.equal(findings[0].severity, "unknown");
});
test("counts larger than signed 32-bit are preserved as exact strings", async () => {
  const m = migration(),
    i = matching();
  i.indexes = [];
  const findings = await safetyChecks(
    fakeClient((sql) =>
      sql.includes("SUM(") ? [{ count: "9007199254740993" }] : undefined,
    ),
    m,
    compareInventory(m, i),
    i,
  );
  assert.match(findings[0].detail, /^9007199254740993 row/);
});
test("inspection starts a read-only snapshot and always rolls back without sending migration SQL", async () => {
  const client = fakeClient();
  const report = await inspectDatabase(client, migration(), options);
  assert.equal(
    client.calls[0],
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
  );
  assert.equal(client.calls.at(-1), "ROLLBACK");
  assert.ok(client.calls.includes("SET LOCAL row_security = off"));
  assert.ok(
    client.calls.includes("SET LOCAL search_path = pg_catalog, public"),
  );
  for (const query of client.calls)
    assert.match(query, /^(BEGIN|SET LOCAL|SELECT|ROLLBACK|SAVEPOINT|RELEASE)/);
  assert.ok(!client.calls.includes(SQL));
  assert.equal(report.mode, "inspect");
  assert.equal(report.status, "REVIEW_REQUIRED");
  assert.equal(report.approval, "NOT_GRANTED");
  assert.equal(report.postApplyVerification.status, "not-applicable");
  assert.equal(report.cloneSource.independentlyVerifiedByTool, false);
  assert.deepEqual(report.decision.commands, []);
});
for (const [field, value] of [
  ["database", "wrong_clone"],
  ["role", "other"],
  ["session_role", "other"],
  ["read_only", "off"],
  ["isolation", "read committed"],
  ["row_security", "on"],
  ["search_path", "attacker,public"],
]) {
  test(`inspection refuses wrong connected ${field} before introspection and rolls back`, async () => {
    const client = fakeClient((sql) =>
      sql === IDENTITY_QUERY ? [{ ...identity(), [field]: value }] : undefined,
    );
    await assert.rejects(
      inspectDatabase(client, migration(), options),
      /Connected identity/,
    );
    assert.equal(client.calls.at(-1), "ROLLBACK");
    assert.ok(!client.calls.includes(QUERIES.tables));
  });
}
test("unexpected catalog errors roll back the inspection", async () => {
  const client = fakeClient((sql) => {
    if (sql === QUERIES.tables) throw new Error("catalog error");
  });
  await assert.rejects(
    inspectDatabase(client, migration(), options),
    /catalog error/,
  );
  assert.equal(client.calls.at(-1), "ROLLBACK");
});
test("unreadable ledger recovers to savepoint and remains unknown evidence", async () => {
  const client = fakeClient((sql) => {
    if (sql === QUERIES.migrationBookkeeping) return [{ present: true }];
    if (sql === QUERIES.appliedMigrations)
      throw Object.assign(new Error("restricted"), { code: "42501" });
  });
  const i = await readInventory(client);
  assert.equal(i.migrationBookkeeping.readable, false);
  assert.ok(client.calls.includes("ROLLBACK TO SAVEPOINT rehearsal_check"));
  assert.equal(ledgerFindings(migration(), i)[0].severity, "unknown");
});
test("unsupported index expressions are retained as unknown rather than filtered without evidence", async () => {
  const client = fakeClient((sql) =>
    sql === QUERIES.indexes
      ? [
          {
            indexname: "partial",
            indexdef:
              'CREATE INDEX partial ON public."Widget" USING btree ("code") WHERE "code" ~ \'^A\'',
          },
        ]
      : undefined,
  );
  const i = await readInventory(client);
  assert.ok(
    i.unsupported.some(
      (o) => o.kind === "index-definition" && o.name === "partial",
    ),
  );
});
test("checked queries recover failed statements and release their savepoint", async () => {
  const client = fakeClient((sql) => {
    if (sql === "SELECT broken") throw new Error("failure");
  });
  await assert.rejects(checkedQuery(client, "SELECT broken"));
  assert.deepEqual(client.calls, [
    "SAVEPOINT rehearsal_check",
    "SELECT broken",
    "ROLLBACK TO SAVEPOINT rehearsal_check",
    "RELEASE SAVEPOINT rehearsal_check",
  ]);
});
test("target guard rejects percent-encoded production names after driver decoding", () => {
  for (const url of [
    "postgresql://u:p@localhost/%70rod_clone",
    "postgresql://u:p@%70rod.example/okay_clone",
  ])
    assert.throws(
      () => assertDisposableTarget(url, { allowRemote: true }),
      /production/,
    );
});
test("IPv6 parsing uses canonical host, not authority plus port", () => {
  assert.equal(
    describeTarget("postgresql://u:p@[::1]:5432/okay_clone").host,
    "::1",
  );
  assert.doesNotThrow(() =>
    assertDisposableTarget("postgresql://u:p@[::1]:5432/okay_clone"),
  );
});
test(".local is not proof of locality and query-option overrides are refused", () => {
  assert.throws(
    () => assertDisposableTarget("postgresql://u:p@staging.local/okay_clone"),
    /non-local/,
  );
  assert.throws(
    () =>
      assertDisposableTarget(
        "postgresql://u:p@localhost/okay_clone?options=-c%20search_path%3Devil",
      ),
    /unsupported/,
  );
});
test("expected host/database/role mismatches fail without echoing credentials", () => {
  const secret = "secret-MUST-NOT-APPEAR";
  assert.throws(
    () =>
      assertDisposableTarget(`postgresql://u:${secret}@localhost/okay_clone`, {
        expected: { host: "other", database: "okay_clone", role: "u" },
      }),
    (e) => !e.message.includes(secret) && e.message.includes("does not match"),
  );
});
for (const args of [
  ["--mode", "apply"],
  ["--confirm-apply"],
  ["--url", "DO-NOT-PRINT-SECRET"],
  ["--migration", "x", "--migration", "y"],
]) {
  test(`inspect CLI rejects write/ambiguous arguments: ${args[0]} ${args[1] === "apply" ? "apply" : ""}`, () => {
    assert.throws(
      () => parseOptions(args, env),
      (e) => !e.message.includes("DO-NOT-PRINT-SECRET"),
    );
  });
}
test("CLI requires explicit clone assertion, independently supplied target, and full revision/hash", () => {
  assert.equal(parseOptions(validArgs(), env).target.database, "flowops_clone");
  assert.throws(() =>
    parseOptions(
      validArgs().filter((a) => a !== "--i-have-a-clone"),
      env,
    ),
  );
  assert.throws(() => parseOptions(validArgs(), {}), /Inject REHEARSAL/);
  const args = validArgs();
  args[args.indexOf("--source-revision") + 1] = "short";
  assert.throws(() => parseOptions(args, env), /full Git SHA/);
});
test("report retains every finding and SQL statement; files are private and cannot be overwritten", async () => {
  const report = await inspectDatabase(fakeClient(), migration(), options);
  report.findings = Array.from({ length: 60 }, (_, n) => ({
    kind: "fixture",
    severity: "unknown",
    target: `table${n}`,
    detail: "unknown",
    sql: `SELECT ${n} AS fixture`,
  }));
  const markdown = renderReport(report);
  assert.match(markdown, /SELECT 59 AS fixture/);
  assert.ok(!markdown.includes("…and"));
  const dir = mkdtempSync(join(tmpdir(), "flowops-report-unit-"));
  try {
    const path = join(dir, "report.md");
    writeReports(report, path);
    assert.equal(
      JSON.parse(readFileSync(join(dir, "report.json"), "utf8")).findings
        .length,
      60,
    );
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "report.json")).mode & 0o777, 0o600);
    assert.throws(() => writeReports(report, path), /already exist/);
    assert.equal(readFileSync(path, "utf8"), markdown);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("main checks reviewed artifact checksum before attempting a connection", async (t) => {
  let connections = 0;
  t.mock.method(pg.Client.prototype, "connect", async () => {
    connections++;
    throw new Error("must not connect");
  });
  const dir = mkdtempSync(join(tmpdir(), "flowops-checksum-unit-"));
  try {
    writeFileSync(join(dir, "migration.sql"), SQL);
    const args = validArgs();
    args[args.indexOf("--migration") + 1] = join(dir, "migration.sql");
    args[args.indexOf("--report") + 1] = join(dir, "report.md");
    await assert.rejects(main(args, env), /checksum mismatch/);
    assert.equal(connections, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("drift output contains no apply/baseline commands or misleading migration-to-datamodel recipe", () => {
  const m = migration(),
    i = matching();
  i.indexes = [];
  const decision = decide(m, i, compareInventory(m, i));
  assert.equal(decision.verdict, "drift");
  assert.deepEqual(decision.commands, []);
  assert.ok(!JSON.stringify(decision).includes("npx prisma"));
});

test("unsupported function defaults cannot produce an exact-schema claim", () => {
  const m = {
    ...migration(),
    ...parseMigration(
      SQL.replace("DEFAULT 'ABC'", "DEFAULT mysterious_function()"),
    ),
  };
  assert.ok(m.unsupported.some((s) => s.includes("Unsupported default")));
});
test("duplicate declared objects are unsupported instead of silently collapsed", () => {
  assert.ok(
    parseMigration(
      SQL + "\nCREATE TYPE \"State\" AS ENUM ('OTHER');",
    ).unsupported.some((s) => s.includes("Duplicate enum")),
  );
});
test("duplicate catalog index signatures are unknown, not collapsed to one matching index", async () => {
  const client = fakeClient((sql) =>
    sql === QUERIES.indexes
      ? [
          {
            indexname: "first",
            indexdef:
              'CREATE INDEX first ON public."Widget" USING btree ("code")',
          },
          {
            indexname: "second",
            indexdef:
              'CREATE INDEX second ON public."Widget" USING btree ("code")',
          },
        ]
      : undefined,
  );
  assert.ok(
    (await readInventory(client)).unsupported.some(
      (o) => o.kind === "duplicate-index-signature",
    ),
  );
});

// The ledger's checksums cover the whole history, and accept Prisma's line-ending rule.
const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");
const LF_SQL = 'CREATE TABLE "W" ("id" TEXT NOT NULL);\n';
const CRLF_SQL = LF_SQL.replace(/\n/g, "\r\n");

test("a checksum is accepted with its line endings swapped, as Prisma accepts it", () => {
  assert.ok(ledgerChecksumsFor(Buffer.from(LF_SQL)).includes(sha256Hex(CRLF_SQL)));
  assert.ok(ledgerChecksumsFor(Buffer.from(CRLF_SQL)).includes(sha256Hex(LF_SQL)));
  // The bytes as written are accepted too, so an exact match never depends on the rule above.
  assert.ok(ledgerChecksumsFor(Buffer.from(LF_SQL)).includes(sha256Hex(LF_SQL)));
});

test("a migration recorded with CRLF endings is not reported as changed", () => {
  const m = {
    ...migration(),
    checksumsByName: { "20260926130650_init": ledgerChecksumsFor(Buffer.from(LF_SQL)) },
  };
  const i = withLedger([record({ checksum: sha256Hex(CRLF_SQL) })]);
  assert.deepEqual(ledgerFindings(m, i), []);
});

test("a released migration whose file changed after it was applied is HOLD evidence", () => {
  const m = {
    ...migration(),
    checksumsByName: {
      "20260926130650_init": ledgerChecksumsFor(Buffer.from(LF_SQL)),
      "20260101000000_released": ledgerChecksumsFor(Buffer.from("SELECT 2;")),
    },
  };
  const i = withLedger([
    record({ migration_name: "20260101000000_released", checksum: sha256Hex("SELECT 1;") }),
  ]);
  const findings = ledgerFindings(m, i);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].target, "20260101000000_released");
  assert.match(findings[0].detail, /changed after it was applied/);
  assert.equal(decide(m, i, compareInventory(m, i)).verdict, "unknown");
});

test("a pending migration recorded with the wrong checksum is HOLD evidence", () => {
  const m = {
    ...migration(),
    checksumsByName: { "20260926130650_init": ledgerChecksumsFor(Buffer.from(LF_SQL)) },
  };
  const i = withLedger([record({ checksum: "f".repeat(64) })]);
  assert.equal(ledgerFindings(m, i).length, 1);
  assert.equal(decide(m, i, compareInventory(m, i)).verdict, "unknown");
});

test("a database holding only ledger rows is never clean (the ledger is not an empty target)", () => {
  const m = migration();
  const i = withLedger([record({})]);
  i.tables = [];
  i.enums = [];
  i.indexes = [];
  i.foreignKeys = [];
  i.primaryKeys = [];
  assert.notEqual(decide(m, i, compareInventory(m, i)).verdict, "clean");
});

test("a ledger name that is an Object.prototype key is judged, not a crash", () => {
  const m = {
    ...migration(),
    checksumsByName: { "20260926130650_init": ledgerChecksumsFor(Buffer.from(LF_SQL)) },
  };
  for (const name of ["constructor", "toString", "__proto__"]) {
    const i = withLedger([record({ migration_name: name })]);
    assert.doesNotThrow(() => ledgerFindings(m, i), name);
  }
});

test("a checksum written without zero-padding is accepted, as Prisma accepts it (format_checksum_old)", () => {
  // SHA-256 of this script has a byte below 0x10, so its unpadded form is shorter than 64.
  const bytes = Buffer.from("SELECT 2;");
  const digest = createHash("sha256").update(bytes).digest();
  assert.ok([...digest].some((byte) => byte < 16), "fixture must contain a leading-zero byte");
  const legacy = [...digest].map((byte) => byte.toString(16)).join("");
  assert.ok(legacy.length < 64);
  const m = {
    ...migration(),
    checksumsByName: { "20260926130650_init": ledgerChecksumsFor(bytes) },
  };
  assert.deepEqual(ledgerFindings(m, withLedger([record({ checksum: legacy })])), []);
});

test("a released migration with no ledger row is HOLD evidence: migrate deploy would run it again", () => {
  const m = {
    ...migration(),
    checksumsByName: {
      "20260926130650_init": ledgerChecksumsFor(Buffer.from(LF_SQL)),
      "20260101000000_released": ledgerChecksumsFor(Buffer.from("SELECT 2;")),
    },
  };
  // The ledger holds only the migration under review (with its real checksum); the released one is missing.
  const i = withLedger([record({ checksum: sha256Hex(LF_SQL) })]);
  const findings = ledgerFindings(m, i);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].target, "20260101000000_released");
  assert.match(findings[0].detail, /no ledger row/);
  assert.equal(decide(m, i, compareInventory(m, i)).verdict, "unknown");
});

test("the migration under review without a ledger row is not HOLD (it may still be pending)", () => {
  const m = {
    ...migration(),
    checksumsByName: { "20260926130650_init": ledgerChecksumsFor(Buffer.from(LF_SQL)) },
  };
  assert.deepEqual(ledgerFindings(m, withLedger([])), []);
});

test("every migration after the released boundary may be pending: no ledger row is not HOLD for them", () => {
  // CI has three migrations under review. Only the last was exempt, so the two earlier pending
  // migrations were reported as released-but-unrecorded and the verdict became unknown.
  const m = {
    ...migration(),
    underReviewNames: ["20261203120000_webhook_endpoint_soft_delete", "20261207090000_companies_tenant_root_rls"],
    checksumsByName: {
      "20260926130650_init": ledgerChecksumsFor(Buffer.from(LF_SQL)),
      "20261203120000_webhook_endpoint_soft_delete": ledgerChecksumsFor(Buffer.from("SELECT 3;")),
      "20261207090000_companies_tenant_root_rls": ledgerChecksumsFor(Buffer.from("SELECT 4;")),
    },
  };
  const i = withLedger([record({ checksum: sha256Hex(LF_SQL) })]);
  assert.deepEqual(ledgerFindings(m, i), []);
});

test("a released migration with no ledger row stays HOLD even when later migrations are under review", () => {
  // The exemption is for migrations after the released boundary only. A gap in released history
  // is still evidence that migrate deploy would run it again.
  const m = {
    ...migration(),
    underReviewNames: ["20261203120000_webhook_endpoint_soft_delete"],
    checksumsByName: {
      "20260926130650_init": ledgerChecksumsFor(Buffer.from(LF_SQL)),
      "20260101000000_released": ledgerChecksumsFor(Buffer.from("SELECT 2;")),
      "20261203120000_webhook_endpoint_soft_delete": ledgerChecksumsFor(Buffer.from("SELECT 3;")),
    },
  };
  const i = withLedger([record({ checksum: sha256Hex(LF_SQL) })]);
  const findings = ledgerFindings(m, i);
  assert.deepEqual(findings.map((f) => f.target), ["20260101000000_released"]);
});

test("an absent ledger does not hold released migrations: there is nothing to compare with", () => {
  const m = {
    ...migration(),
    checksumsByName: {
      "20260926130650_init": ledgerChecksumsFor(Buffer.from(LF_SQL)),
      "20260101000000_released": ledgerChecksumsFor(Buffer.from("SELECT 2;")),
    },
  };
  assert.deepEqual(ledgerFindings(m, matching()), []);
});

test("the CLI record carries a checksum set for every migration in the history", () => {
  const parsed = parseMigration(SQL);
  const bytes = Buffer.from(LF_SQL);
  const history = [
    { name: "20260101000000_released", bytes: Buffer.from("SELECT 2;") },
    { name: "20260926130650_init", bytes },
  ];
  const m = buildMigration({
    parsed,
    migrationPath: "/fixture/20260926130650_init/migration.sql",
    sha256: sha256Hex(LF_SQL),
    sql: history.map((h) => h.bytes.toString("utf8")).join("\n"),
    bytes,
    history,
  });
  assert.deepEqual(Object.keys(m.checksumsByName), ["20260101000000_released", "20260926130650_init"]);
  assert.ok(m.checksumsByName["20260101000000_released"].includes(sha256Hex("SELECT 2;")));
});

test("the CLI record without a history checks only the file under review", () => {
  const bytes = Buffer.from(LF_SQL);
  const m = buildMigration({
    parsed: parseMigration(SQL),
    migrationPath: "/fixture/20260926130650_init/migration.sql",
    sha256: sha256Hex(LF_SQL),
    sql: LF_SQL,
    bytes,
    history: null,
  });
  assert.deepEqual(Object.keys(m.checksumsByName), ["20260926130650_init"]);
});

// A pending migration that adds a self-referencing key column and validates it the way
// a production migration should: NOT VALID first, then VALIDATE CONSTRAINT.
const NEW_KEY_SQL = `ALTER TABLE "Widget" ADD COLUMN "reattemptOfId" TEXT;
ALTER TABLE "Widget" ADD CONSTRAINT "Widget_reattemptOfId_fkey" FOREIGN KEY ("reattemptOfId") REFERENCES "Widget"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "Widget" VALIDATE CONSTRAINT "Widget_reattemptOfId_fkey";`;
const BASE_WIDGET_SQL = `CREATE TABLE "Widget" (
    "id" TEXT NOT NULL,
    CONSTRAINT "Widget_pkey" PRIMARY KEY ("id")
);`;
// The clone before the migration: the table exists, the new column and key do not.
const cloneWithoutNewKey = () => ({
  tables: structuredClone(parseMigration(BASE_WIDGET_SQL).tables),
  enums: [],
  indexes: [],
  foreignKeys: [],
  primaryKeys: [{ name: "Widget_pkey", table: "Widget", columns: ["id"] }],
  migrationBookkeeping: { present: false, readable: true, records: [], applied: [] },
  unsupported: [],
});
const newKeyMigration = (sql = NEW_KEY_SQL) => ({
  ...parseMigration(`${BASE_WIDGET_SQL}\n${sql}`),
  path: "/fixture/20261209090000_shipment_reattempt_link/migration.sql",
  sha256: "c".repeat(64),
});

test("a key on a column the same migration adds, with no default, is verified without querying the clone", async () => {
  const m = newKeyMigration(),
    i = cloneWithoutNewKey(),
    c = compareInventory(m, i);
  assert.ok(c.columnsOnlyInMigration.some((col) => col.column === "reattemptOfId"));
  assert.equal(c.foreignKeysOnlyInMigration.length, 1);

  // A clone without the column would fail any query that names it (42703).
  const client = fakeClient((sql) => {
    if (sql.includes("reattemptOfId"))
      throw Object.assign(new Error("column does not exist"), { code: "42703" });
  });
  const checks = [];
  const findings = await safetyChecks(client, m, c, i, checks);

  assert.equal(findings.filter((f) => f.kind === "foreign-key").length, 0);
  assert.ok(checks.some((check) => check.kind === "foreign-key"));
  assert.equal(client.calls.filter((sql) => sql.includes("reattemptOfId")).length, 0);
});

test("a DEFAULT on the new key column still runs the query, so an unverifiable answer stays unverifiable", async () => {
  const m = newKeyMigration(
    NEW_KEY_SQL.replace('ADD COLUMN "reattemptOfId" TEXT;', `ADD COLUMN "reattemptOfId" TEXT DEFAULT 'x';`),
  ),
    i = cloneWithoutNewKey(),
    c = compareInventory(m, i);

  // The default is written into every existing row, so existing rows can violate the key.
  const client = fakeClient((sql) => {
    if (sql.includes("reattemptOfId"))
      throw Object.assign(new Error("column does not exist"), { code: "42703" });
  });
  const findings = await safetyChecks(client, m, c, i, []);

  assert.ok(client.calls.some((sql) => sql.includes("reattemptOfId")));
  assert.ok(
    findings.some((f) => f.kind === "foreign-key" && f.severity === "unknown"),
    "a defaulted key column must not be waved through",
  );
});

test("NOT VALID then VALIDATE CONSTRAINT parses to the same key the database will hold", () => {
  const m = newKeyMigration();
  assert.deepEqual(m.unsupported, []);
  assert.equal(m.foreignKeys.length, 1);
  assert.equal(m.foreignKeys[0].actions, "ON DELETE RESTRICT ON UPDATE CASCADE");
  assert.ok(!JSON.stringify(m.foreignKeys).includes("NOT VALID"));
});

test("a key added NOT VALID that the history never validates is unsupported, not validated", () => {
  const m = newKeyMigration(
    NEW_KEY_SQL.replace(/ALTER TABLE "Widget" VALIDATE CONSTRAINT[^\n]*\n?/, ""),
  );
  assert.ok(
    m.unsupported.some((message) => /added NOT VALID and the history never validates it/.test(message)),
  );
});

test("VALIDATE CONSTRAINT with no matching NOT VALID key is unsupported", () => {
  const m = parseMigration(`${BASE_WIDGET_SQL}\nALTER TABLE "Widget" VALIDATE CONSTRAINT "Widget_nope_fkey";`);
  assert.ok(m.unsupported.some((message) => /does not follow a NOT VALID foreign key/.test(message)));
});

test("a validated NOT VALID key matches the database key with no drift", () => {
  const m = newKeyMigration(),
    i = cloneWithoutNewKey();
  // The database, after the migration, holds the same key with the same actions.
  i.tables[0].columns.push({ name: "reattemptOfId", type: "text", notNull: false, default: null });
  i.foreignKeys = [
    {
      name: "Widget_reattemptOfId_fkey",
      table: "Widget",
      columns: ["reattemptOfId"],
      refTable: "Widget",
      refColumns: ["id"],
      actions: "ON DELETE RESTRICT ON UPDATE CASCADE",
    },
  ];
  const c = compareInventory(m, i);
  assert.equal(c.foreignKeysOnlyInMigration.length, 0);
  assert.equal(c.foreignKeysOnlyInDb.length, 0);
});

// Foreign keys on a column this migration adds, where the clone already has the other
// key columns. The DEFAULT, MATCH FULL and two-file cases below each pin one rule.
const PAIR_BASE_SQL = `CREATE TABLE "Widget" (
    "id" TEXT NOT NULL,
    "companyId" TEXT,
    CONSTRAINT "Widget_pkey" PRIMARY KEY ("id")
);`;
const pairClone = () => ({
  tables: structuredClone(parseMigration(PAIR_BASE_SQL).tables),
  enums: [],
  indexes: [],
  foreignKeys: [],
  primaryKeys: [{ name: "Widget_pkey", table: "Widget", columns: ["id"] }],
  migrationBookkeeping: { present: false, readable: true, records: [], applied: [] },
  unsupported: [],
});
const pairMigration = (sql) => ({
  ...parseMigration(`${PAIR_BASE_SQL}\n${sql}`),
  path: "/fixture/20261209090000_pair/migration.sql",
  sha256: "d".repeat(64),
});
const notFoundForNewKey = () => {
  const handler = (sql) => {
    if (sql.includes("reattemptOfId") || sql.includes("reattemptPair"))
      throw Object.assign(new Error("column does not exist"), { code: "42703" });
  };
  return fakeClient(handler);
};

test("MATCH FULL with one column that already exists is NOT waved through: the clone is queried", async () => {
  // A row with companyId set and reattemptOfId NULL violates MATCH FULL, and an existing
  // row can have companyId set. So the query must run, and it cannot be recorded as safe.
  const m = pairMigration(`ALTER TABLE "Widget" ADD COLUMN "reattemptOfId" TEXT;
ALTER TABLE "Widget" ADD CONSTRAINT "Widget_pair_fkey" FOREIGN KEY ("companyId", "reattemptOfId") REFERENCES "Widget"("companyId", "id") MATCH FULL ON DELETE RESTRICT ON UPDATE CASCADE;`);
  const i = pairClone();
  const c = compareInventory(m, i);
  assert.equal(c.foreignKeysOnlyInMigration.length, 1);
  assert.match(c.foreignKeysOnlyInMigration[0].actions, /MATCH FULL/);

  const client = notFoundForNewKey();
  const findings = await safetyChecks(client, m, c, i, []);
  assert.ok(client.calls.some((sql) => sql.includes("reattemptOfId")), "MATCH FULL must run the query");
  assert.ok(findings.some((f) => f.kind === "foreign-key" && f.severity === "unknown"));
});

test("MATCH FULL where every key column is new with no DEFAULT is verified without querying the clone", async () => {
  const m = pairMigration(`ALTER TABLE "Widget" ADD COLUMN "reattemptPair" TEXT;
ALTER TABLE "Widget" ADD COLUMN "reattemptOfId" TEXT;
ALTER TABLE "Widget" ADD CONSTRAINT "Widget_pair_fkey" FOREIGN KEY ("reattemptPair", "reattemptOfId") REFERENCES "Widget"("id", "id") MATCH FULL ON DELETE RESTRICT ON UPDATE CASCADE;`);
  const i = pairClone();
  const c = compareInventory(m, i);
  const client = notFoundForNewKey();
  const findings = await safetyChecks(client, m, c, i, []);
  assert.equal(findings.filter((f) => f.kind === "foreign-key").length, 0);
  assert.equal(client.calls.filter((sql) => sql.includes("reattemptPair") || sql.includes("reattemptOfId")).length, 0);
});

// A key on two columns the clone already has. Each row is either fully NULL (fine under both
// match types) or partly NULL, which MATCH FULL rejects and MATCH SIMPLE skips.
const EXISTING_PAIR_SQL = (match) => `ALTER TABLE "Widget" ADD CONSTRAINT "Widget_pair_fkey" FOREIGN KEY ("companyId", "id") REFERENCES "Widget"("companyId", "id") ${match} ON DELETE RESTRICT ON UPDATE CASCADE;`;
const PARTIAL_NULL = (sql) => /\(child\."companyId" IS NULL OR child\."id" IS NULL\) AND/.test(sql);

test("MATCH FULL: a row with SOME key columns NULL is blocking, not skipped", async () => {
  // REGRESSION: the NULL-excluding query missed these rows, so the rehearsal passed a migration
  // whose constraint would fail on them.
  const m = pairMigration(EXISTING_PAIR_SQL('MATCH FULL'));
  const i = pairClone();
  const c = compareInventory(m, i);
  assert.equal(c.foreignKeysOnlyInMigration.length, 1);
  const client = fakeClient((sql) => (PARTIAL_NULL(sql) ? [{ count: "2" }] : undefined));
  const findings = await safetyChecks(client, m, c, i, []);

  assert.ok(client.calls.some(PARTIAL_NULL), "MATCH FULL must count partially NULL rows");
  const partial = findings.filter((f) => f.kind === "foreign-key" && f.severity === "blocking");
  assert.equal(partial.length, 1);
  assert.match(partial[0].detail, /some but not all of the key columns NULL/);
  assert.match(partial[0].detail, /MATCH FULL rejects/);
});

test("MATCH SIMPLE: a partly NULL key is skipped, as the default requires, and no partial query runs", async () => {
  const m = pairMigration(EXISTING_PAIR_SQL('MATCH SIMPLE'));
  const i = pairClone();
  const c = compareInventory(m, i);
  const client = fakeClient((sql) => (PARTIAL_NULL(sql) ? [{ count: "2" }] : undefined));
  const findings = await safetyChecks(client, m, c, i, []);

  assert.equal(client.calls.filter(PARTIAL_NULL).length, 0, "SIMPLE must not count partially NULL rows");
  assert.equal(findings.filter((f) => f.kind === "foreign-key" && /some but not all/.test(f.detail)).length, 0);
});

// A UNIQUE index on a column this migration adds. The clone does not have the column until the
// migration applies, so a query on it throws 42703. The existing rows hold NULL (no DEFAULT), and
// a default UNIQUE index admits any number of NULLs, so the check is recorded without querying.
const newUniqueMigration = (addColumn, index) =>
  pairMigration(`ALTER TABLE "Widget" ADD COLUMN ${addColumn};\nCREATE UNIQUE INDEX "Widget_ref_key" ON "Widget"("ref")${index};`);
const notFoundForRef = () =>
  fakeClient((sql) => {
    if (sql.includes('"ref"')) throw Object.assign(new Error("column does not exist"), { code: "42703" });
  });

test("a UNIQUE index on a new column with no DEFAULT is verified without querying the clone", async () => {
  // REGRESSION: the rehearsal queried the column before it existed, threw 42703, and reported an
  // unverifiable finding. That blocked the migration (CI run 48486686028).
  const m = newUniqueMigration('"ref" TEXT', "");
  const i = pairClone();
  const c = compareInventory(m, i);
  assert.equal(c.indexesOnlyInMigration.length, 1);
  const client = notFoundForRef();
  const findings = await safetyChecks(client, m, c, i, []);

  assert.equal(client.calls.filter((sql) => sql.includes('"ref"')).length, 0, "no query on the new column");
  assert.equal(findings.filter((f) => f.kind === "unique-index" || f.kind === "unique-index-unknown").length, 0);
  assert.equal(findings.filter((f) => f.severity !== "blocking" && f.severity !== "info").length, 0);
});

test("a UNIQUE index on a new column WITH a DEFAULT still queries, since existing rows hold that value", async () => {
  const m = newUniqueMigration(`"ref" TEXT DEFAULT 'x'`, "");
  const i = pairClone();
  const c = compareInventory(m, i);
  const client = notFoundForRef();
  const findings = await safetyChecks(client, m, c, i, []);

  assert.ok(client.calls.some((sql) => sql.includes('"ref"')), "a DEFAULT must run the query");
  assert.ok(findings.length > 0, "the failed query must surface, not pass silently");
});

test("a UNIQUE index NULLS NOT DISTINCT on a new column still queries, since NULLs collide", async () => {
  const m = newUniqueMigration('"ref" TEXT', " NULLS NOT DISTINCT");
  const i = pairClone();
  const c = compareInventory(m, i);
  assert.equal(c.indexesOnlyInMigration[0].nullsNotDistinct, true);
  const client = notFoundForRef();
  await safetyChecks(client, m, c, i, []);

  assert.ok(client.calls.some((sql) => sql.includes('"ref"')), "NULLS NOT DISTINCT must run the query");
});

test("a column added WITH a DEFAULT that a later DROP DEFAULT clears still runs the query", async () => {
  // The rows written at ADD COLUMN time hold 'missing'. Dropping the default later does not change them.
  const m = newKeyMigration(
    NEW_KEY_SQL.replace(
      'ADD COLUMN "reattemptOfId" TEXT;',
      `ADD COLUMN "reattemptOfId" TEXT DEFAULT 'missing';\nALTER TABLE "Widget" ALTER COLUMN "reattemptOfId" DROP DEFAULT;`,
    ),
  ),
    i = cloneWithoutNewKey(),
    c = compareInventory(m, i);
  const client = fakeClient((sql) => {
    if (sql.includes("reattemptOfId"))
      throw Object.assign(new Error("column does not exist"), { code: "42703" });
  });
  const findings = await safetyChecks(client, m, c, i, []);
  assert.ok(client.calls.some((sql) => sql.includes("reattemptOfId")), "a dropped default must not skip the query");
  assert.ok(findings.some((f) => f.kind === "foreign-key" && f.severity === "unknown"));
});

test("a repeated ADD COLUMN IF NOT EXISTS keeps the USING transform's provenance, so the clone is still queried", async () => {
  // PostgreSQL keeps the column and the value 'missing' written by the USING retype. The repeated
  // IF NOT EXISTS does nothing, so the model must not replace the column with an unmarked one.
  const m = newKeyMigration(
    NEW_KEY_SQL.replace(
      'ADD COLUMN "reattemptOfId" TEXT;',
      `ADD COLUMN "reattemptOfId" TEXT;\nALTER TABLE "Widget" ALTER COLUMN "reattemptOfId" TYPE TEXT USING 'missing'::text;\nALTER TABLE "Widget" ADD COLUMN IF NOT EXISTS "reattemptOfId" TEXT;`,
    ),
  );
  const i = cloneWithoutNewKey();
  const c = compareInventory(m, i);
  const client = fakeClient((sql) => {
    if (sql.includes("reattemptOfId"))
      throw Object.assign(new Error("column does not exist"), { code: "42703" });
  });
  const findings = await safetyChecks(client, m, c, i, []);
  assert.ok(client.calls.some((sql) => sql.includes("reattemptOfId")), "a repeated ADD must not erase the transform");
  assert.ok(findings.some((f) => f.kind === "foreign-key" && f.severity === "unknown"));
});

test("the key is validated in the NEXT migration folder: the history holds it validated with no drift", () => {
  // Production shape: the key is added NOT VALID in one file and validated in the next.
  const entries = [
    { name: "20261209090000_pair", sql: `${PAIR_BASE_SQL}
ALTER TABLE "Widget" ADD COLUMN "reattemptOfId" TEXT;
ALTER TABLE "Widget" ADD CONSTRAINT "Widget_reattemptOfId_fkey" FOREIGN KEY ("reattemptOfId") REFERENCES "Widget"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;` },
    { name: "20261209090100_pair_validate", sql: `ALTER TABLE "Widget" VALIDATE CONSTRAINT "Widget_reattemptOfId_fkey";` },
  ];
  const parsed = parseHistory(entries, { pendingName: "20261209090100_pair_validate" });
  assert.deepEqual(parsed.unsupported, []);
  assert.equal(parsed.foreignKeys.length, 1);
  assert.equal(parsed.foreignKeys[0].actions, "ON DELETE RESTRICT ON UPDATE CASCADE");
});

test("validated in a later file but the NOT VALID key is in no file: still unsupported", () => {
  const entries = [
    { name: "20261209090000_pair", sql: PAIR_BASE_SQL },
    { name: "20261209090100_pair_validate", sql: `ALTER TABLE "Widget" VALIDATE CONSTRAINT "Widget_reattemptOfId_fkey";` },
  ];
  const parsed = parseHistory(entries, { pendingName: "20261209090100_pair_validate" });
  assert.ok(parsed.unsupported.some((message) => /does not follow a NOT VALID foreign key/.test(message)));
});

test("a new column retyped with USING may hold a value in existing rows, so the clone is queried", async () => {
  const m = newKeyMigration(
    NEW_KEY_SQL.replace(
      'ADD COLUMN "reattemptOfId" TEXT;',
      `ADD COLUMN "reattemptOfId" TEXT;\nALTER TABLE "Widget" ALTER COLUMN "reattemptOfId" TYPE TEXT USING 'missing'::text;`,
    ),
  );
  const i = cloneWithoutNewKey();
  const c = compareInventory(m, i);
  const client = fakeClient((sql) => {
    if (sql.includes("reattemptOfId"))
      throw Object.assign(new Error("column does not exist"), { code: "42703" });
  });
  const findings = await safetyChecks(client, m, c, i, []);
  assert.ok(client.calls.some((sql) => sql.includes("reattemptOfId")), "a USING retype must not skip the query");
  assert.ok(findings.some((f) => f.kind === "foreign-key" && f.severity === "unknown"));
});

test("a new generated column holds a value in every existing row, so the clone is queried", async () => {
  const m = newKeyMigration(
    NEW_KEY_SQL.replace(
      'ADD COLUMN "reattemptOfId" TEXT;',
      'ADD COLUMN "reattemptOfId" TEXT GENERATED ALWAYS AS (999) STORED;',
    ),
  );
  const i = cloneWithoutNewKey();
  const c = compareInventory(m, i);
  const client = fakeClient((sql) => {
    if (sql.includes("reattemptOfId"))
      throw Object.assign(new Error("column does not exist"), { code: "42703" });
  });
  const findings = await safetyChecks(client, m, c, i, []);
  assert.ok(client.calls.some((sql) => sql.includes("reattemptOfId")), "a generated column must not skip the query");
  assert.ok(findings.some((f) => f.kind === "foreign-key" && f.severity === "unknown"));
});

test("a new column retyped WITHOUT USING keeps its NULLs, so the shortcut still applies", async () => {
  const m = newKeyMigration(
    NEW_KEY_SQL.replace(
      'ADD COLUMN "reattemptOfId" TEXT;',
      `ADD COLUMN "reattemptOfId" TEXT;\nALTER TABLE "Widget" ALTER COLUMN "reattemptOfId" TYPE TEXT;`,
    ),
  );
  const i = cloneWithoutNewKey();
  const c = compareInventory(m, i);
  const client = fakeClient();
  const findings = await safetyChecks(client, m, c, i, []);
  assert.equal(client.calls.filter((sql) => sql.includes("reattemptOfId")).length, 0);
  assert.equal(findings.filter((f) => f.kind === "foreign-key").length, 0);
});

test("the reattempt link as shipped parses with no unsupported statement, and its key is recorded on the new column", () => {
  const dir = new URL("../prisma/migrations/", import.meta.url);
  const entries = [
    { name: "20261209090000_shipment_reattempt_link", sql: readFileSync(new URL("20261209090000_shipment_reattempt_link/migration.sql", dir), "utf8") },
    { name: "20261209090100_shipment_reattempt_link_validate", sql: readFileSync(new URL("20261209090100_shipment_reattempt_link_validate/migration.sql", dir), "utf8") },
  ];
  const parsed = parseHistory(entries, { pendingName: "20261209090100_shipment_reattempt_link_validate" });
  assert.deepEqual(parsed.unsupported, []);
  const fk = parsed.foreignKeys.find((k) => k.name === "shipments_reattemptOfId_fkey");
  assert.ok(fk, "the reattempt key is recorded");
  assert.deepEqual(fk.columns, ["reattemptOfId"]);
  assert.deepEqual(fk.refColumns, ["id"]);
});

// A clone that already holds the key. `validated` is what pg_constraint.convalidated says.
const cloneWithKey = (validated) => {
  const i = cloneWithoutNewKey();
  i.tables[0].columns.push({ name: "reattemptOfId", type: "text", notNull: false, default: null });
  i.foreignKeys = [
    {
      name: "Widget_reattemptOfId_fkey",
      table: "Widget",
      columns: ["reattemptOfId"],
      refTable: "Widget",
      refColumns: ["id"],
      actions: "ON DELETE RESTRICT ON UPDATE CASCADE",
      validated,
    },
  ];
  return i;
};
// The history's key, as the pending migration declares it: the same key the clone holds.
const keyInClone = () => newKeyMigration();

test("a key the clone holds NOT VALID is checked for existing orphans before it is validated", async () => {
  const m = keyInClone(), i = cloneWithKey(false), c = compareInventory(m, i);
  // Two child rows point at a parent that does not exist.
  const client = fakeClient((sql) => {
    if (sql.includes("NOT EXISTS")) return [{ count: "2" }];
  });
  const findings = await safetyChecks(client, m, c, i, []);
  assert.ok(client.calls.some((sql) => sql.includes("NOT EXISTS")), "a NOT VALID key must be checked for orphans");
  assert.ok(
    findings.some((f) => f.kind === "foreign-key" && f.severity === "blocking" && /reference a parent that does not exist/.test(f.detail)),
    "orphans behind a NOT VALID key must block, not pass as already validated",
  );
});

test("a key the clone holds NOT VALID with no orphans passes the check: nothing blocking", async () => {
  const m = keyInClone(), i = cloneWithKey(false), c = compareInventory(m, i);
  const client = fakeClient((sql) => {
    if (sql.includes("NOT EXISTS")) return [{ count: "0" }];
    if (sql.includes("IS NOT NULL")) return [{ count: "5" }];
  });
  const findings = await safetyChecks(client, m, c, i, []);
  assert.ok(client.calls.some((sql) => sql.includes("NOT EXISTS")));
  assert.equal(findings.filter((f) => f.severity === "blocking").length, 0);
});

test("a key the clone already validates is not re-queried for orphans", async () => {
  const m = keyInClone(), i = cloneWithKey(true), c = compareInventory(m, i);
  const client = fakeClient();
  await safetyChecks(client, m, c, i, []);
  assert.equal(client.calls.filter((sql) => sql.includes("NOT EXISTS")).length, 0);
});

// REGRESSION (review of 94e4652f): a column first added WITH a DEFAULT, then redeclared by
// CREATE TABLE IF NOT EXISTS on the external table, must still count as possibly holding values.
// The record used to be keyed by column object, and the redeclaration replaces those objects,
// so the NULL-only shortcut wrongly skipped the query.
test("a column that once had a DEFAULT stays 'may hold values' after its table is redeclared", async () => {
  const history = parseHistory([
    {
      name: "20261209000000_earlier",
      sql: `ALTER TABLE "Widget" ADD COLUMN "ref" TEXT DEFAULT 'x';\nCREATE TABLE IF NOT EXISTS "Widget" ("id" TEXT NOT NULL, "ref" TEXT);`,
    },
  ]);
  assert.ok(history.mayHoldValues.includes(JSON.stringify(["Widget", "ref"])), "the record must survive the redeclaration");
});

test("a history without the may-hold record never proves a new column NULL-only", async () => {
  const m = newUniqueMigration('"ref" TEXT', "");
  delete m.mayHoldValues;
  const i = pairClone();
  const c = compareInventory(m, i);
  const client = notFoundForRef();
  await safetyChecks(client, m, c, i, []);
  assert.ok(client.calls.some((sql) => sql.includes('"ref"')), "an unknown history must query, not skip");
});

// REVIEW (40b8ae05): SERIAL carries an implicit nextval() default, so existing rows hold values.
test("a UNIQUE index on a new SERIAL column still queries, since its rows hold sequence values", async () => {
  const m = newUniqueMigration('"ref" SERIAL', "");
  const i = pairClone();
  const c = compareInventory(m, i);
  const client = notFoundForRef();
  const findings = await safetyChecks(client, m, c, i, []);

  assert.ok(client.calls.some((sql) => sql.includes('"ref"')), "a SERIAL column must run the query");
  assert.ok(findings.length > 0, "the failed query must surface, not pass silently");
});

// REVIEW (40b8ae05): the shortcut needs a positive record that the history added the column
// NULL-only, not merely the absence of a mark.
test("a UNIQUE index is not certified without the history's record that it adds the column NULL-only", async () => {
  const m = newUniqueMigration('"ref" TEXT', "");
  delete m.nullOnlyAdds;
  const i = pairClone();
  const c = compareInventory(m, i);
  const client = notFoundForRef();
  await safetyChecks(client, m, c, i, []);
  assert.ok(client.calls.some((sql) => sql.includes('"ref"')), "no positive record means the query runs");
});
