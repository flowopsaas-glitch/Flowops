# FlowOps cross-tenant isolation check

Run by an operator against a live environment. Nothing here runs in CI.

Two layers, both as the application's own identity. A superuser or BYPASSRLS connection is refused (D01).

- **HTTP** (`BASE_URL`): signs in as tenant A and tenant B, creates one `XT-TEST-*` client each, then proves each tenant cannot read, change, delete, create into, or enumerate the other's records. It deletes the test clients afterwards.
- **DB** (`DATABASE_URL_APP`): runs as `flowops_app` inside rolled-back transactions. It checks RLS on every tenant table, reused-connection context, child tables reached through a parent, and the app role's access to credential tables.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Every check passed, nothing skipped |
| 1 | At least one isolation check failed |
| 2 | Configuration or setup error. Nothing is claimed |
| 3 | No failures, but some checks skipped. Isolation is NOT proven for those paths |

SKIP is never a pass. `STRICT=1` makes skips exit 1.

## Checks

| ID | Check |
|---|---|
| C01 | Control: each owner reads its own client |
| C02, C03 | Lists contain no record or company from the other tenant |
| C04, C05 | Cross-tenant read is denied (401/403/404), and the body does not echo the record |
| C06 to C09 | Cross-tenant update and delete are denied, and the record is unchanged afterwards |
| C10, C11 | A `companyId` in the request body cannot place a record in the other company |
| C12 | A foreign id and a nonexistent id return the same status and body |
| C13, C14 | Anonymous and forged-token requests get no data |
| P:path:A/B | Probe endpoints show only owned rows. SKIP when no owned rows can be seen |
| D01, D02 | Role is not a superuser and not BYPASSRLS. `app.rls_strict` is on |
| D03 to D10 | Fail-closed without context; cross-tenant read, write, WITH CHECK, update, delete |
| D11 | Every table with `companyId` has RLS enabled, forced, and a policy |
| D12, D13 | Context does not survive COMMIT on a reused connection, and is transaction-local |
| D14 | Every table with no `companyId` and no RLS is classified in `table-classification.json` (categories `child`, `reference`, `platform`, `credential`), or it fails. A `gap` entry always fails |
| D15 | Child tables reached through a tenant parent (one hop, or two hops through an unprotected table): no rows visible whose parent belongs to another tenant. Passes trivially for a child table with no rows |
| D16 | The application role cannot read any `platform` or `credential` table in the classification file, plus any named in `CREDENTIAL_TABLES` |

## Environment

| Variable | Used by | Notes |
|---|---|---|
| `BASE_URL` | HTTP | Full API base, for example `https://app.flowop.work/<api-prefix>`. HTTPS is required unless localhost |
| `WRITE_TEST_DATA=1` | HTTP | Required. Creates and deletes test clients |
| `TENANT_A_EMAIL`, `TENANT_A_PASSWORD` | HTTP | Owner or admin of tenant A |
| `TENANT_B_EMAIL`, `TENANT_B_PASSWORD` | HTTP | Owner or admin of tenant B. Must be a different company from A |
| `DATABASE_URL_APP` | DB | Connection string for the application role |
| `DB_APP_ROLE` | DB | Default `flowops_app` |
| `XT_CLIENT_A`, `XT_CLIENT_B`, `XT_COMPANY_A`, `XT_COMPANY_B` | DB only | Required when there is no HTTP layer |
| `PROBE_PATHS` | HTTP | Comma-separated list paths. Default `/clients,/drivers,/shipments,/invoices,/safety-incidents,/trip-documents` |
| `RLS_EXEMPT_TABLES` | DB | Extra tables treated as classified, for tables missing from `table-classification.json`. Cannot clear a `gap` entry |
| `CREDENTIAL_TABLES` | DB | Adds tables to the D16 list. It cannot narrow the list: every `platform` and `credential` entry in `table-classification.json` (8 tables) is always checked |
| `REPORT` | both | Path for a JSON report. Contains no secrets |
| `STRICT` | both | `1` makes skips exit 1 |

Secrets come only from the environment. They never reach output or `REPORT`.

## Running it on the host (operator runbook)

The checker reads secrets from an env file, so they never go into chat or a shell history.

1. Fetch the tool without changing the host checkout:

   ```bash
   mkdir -p /root/xt && cd /root/FlowOps
   git fetch origin arena/21ba8359-flowops
   for f in cross-tenant-check.mjs cross-tenant-check.test.mjs cross-tenant-check.db.test.mjs table-classification.json; do
     git show FETCH_HEAD:tools/cross-tenant/$f > /root/xt/$f
   done
   ```

2. Create the env file. Keep it root-only:

   ```bash
   umask 077
   cat > /root/xt/xt.env <<'EOF'
   BASE_URL=https://app.flowop.work/<api-prefix>
   WRITE_TEST_DATA=1
   TENANT_A_EMAIL=
   TENANT_A_PASSWORD=
   TENANT_B_EMAIL=
   TENANT_B_PASSWORD=
   EOF
   ```

   Fill in the four tenant lines with an editor (`nano /root/xt/xt.env`). Do not paste them into chat. Then add the application role's connection string from the API container, without printing it:

   ```bash
   docker compose exec -T api printenv DATABASE_URL | sed 's/^/DATABASE_URL_APP=/' >> /root/xt/xt.env
   ```

3. Run it in a throwaway Node container on the compose network:

   ```bash
   NET=$(docker network ls --format '{{.Name}}' | grep -i flowops | grep default | head -1)
   docker run --rm --network "$NET" -v /root/xt:/xt -w /xt --env-file /root/xt/xt.env \
     -e REPORT=/xt/report.json node:22-alpine \
     sh -c 'npm i --no-save --silent pg@8 && node cross-tenant-check.mjs'
   echo "exit $?"
   ```

4. Clean up: `shred -u /root/xt/xt.env` and keep `report.json` for review.

## What to expect on the current schema

Some checks fail on the migrations as they stand. These are real findings, not checker faults. Exit code 1 is the expected result until they are resolved:

- **D14**: two gap tables with no `companyId` and no RLS: `companies` (the tenant root; any app-role session reads every company row, including the bank account number) and `audit_logs` (every tenant's audit rows; tenant reads filter on `metadata.companyId` in application code only). They cannot be cleared by `RLS_EXEMPT_TABLES`. The other 41 are classified.
- **D15**: `invoice_items` rows are visible across tenants through `invoices`. On a populated database, `warehouse_zones` rows of another tenant are visible too (zones have no RLS). The scratch run had no zone rows, so this showed only once a zone was planted.
- **D16**: `flowops_app` can read eight platform and credential tables: `owner_users`, `owner_refresh_tokens`, `refresh_tokens`, `driver_refresh_tokens`, `objectives`, `key_results`, `mrr_snapshots`, and `platform_alerts`.

Classification (`table-classification.json`): 32 `child` (tenant data through a parent), 1 `reference`, 4 `platform`, 4 `credential`, 2 `gap`. Each entry has a reason. Changing a `gap` to another category is a schema change, not a runbook edit. Revoking the app role's grant on a `platform` table can break a feature that still reads it through the app role. `objectives` and `key_results` are read that way today (okr.service.ts). `platform_alerts` and `mrr_snapshots` have no app-role code path.

The HTTP layer is expected to pass if the tenant API enforces scope. Setup errors (exit 2) stop the run before anything else.

## Known limits

- The HTTP layer assumes `POST /auth/login` returns `access_token`, and that client create returns `companyId`. A first run confirms both.
- Signing in ends any other live session on these accounts (single active session). Do not sign in to those accounts during a run.
- Cleanup deletes the test clients through the API. Soft-deleted rows are reported as residue; their DB state is not verified.
- The checker has been run only against a mock tenant API (HTTP) and a scratch PostgreSQL 16.16 built from the repository migrations (DB). It has not yet run against a live environment.

## Tests

```bash
node --test cross-tenant-check.test.mjs cross-tenant-check.db.test.mjs
```

60 tests, including the classification file's consistency, the loader's error paths, and the additive `CREDENTIAL_TABLES`. The DB tests use a fake pg that models RLS, WITH CHECK, rollback and the two-hop chain. They are not a substitute for the scratch-database run.
