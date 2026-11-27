# Platform review — November 2026

**Scope:** the whole repository, reviewed end to end with the repo's own audits
plus targeted reading. **Method:** run the platform's existing self-checks first
and believe their output over any impression from reading code.
**Rule followed throughout:** a finding is only listed if it is reproducible, and
a fix only ships with a test that fails without it.

---

## 1. What the run of the repo's own audits showed

The platform already carries ~35 self-audits. Rather than invent a parallel
opinion, they were executed.

| audit | result |
|---|---|
| `tenant-scope-audit` | **223 operations, all classified** — 0 unclassified |
| `rls-phase2-readiness` | **0 bare tenant operations** of 1838; 1683 contextualised, 149 platform by design |
| `rbac-inventory` | every route has an explicit access decision |
| `api-contract-audit` | OK |
| `body-any-audit` | OK — no new unvalidated request bodies |
| `state-transition`, `phantom-effect`, `count-pairing`, `dead-module` | run clean; 10 unreachable modules of 1324 |
| `node --test scripts/*.test.mjs` | 330 pass, 9 fail, 72 cancelled — **all 9 environmental** (needs `js-yaml`, `@prisma/client`, or a live PostgreSQL; none reachable in this sandbox) |

**Conclusion: the backend is structurally sound on tenant isolation.** RLS
Phase 2 is not merely "not yet on" — the work that blocked it is done, with zero
bare operations remaining. Saying otherwise would have been a finding invented
for the sake of having one.

---

## 2. Findings

| # | Severity | Location | Finding | Status |
|---|---|---|---|---|
| 1 | **Critical** | `deploy/live-migration-adoption.sh` | A failed row-count query is summed as `0`, so the script reports *"all new tables empty (no data written)"* — a PASS on the one assertion whose job is to catch a migration that wrote data | ✅ fixed |
| 2 | **Critical** | same | Two failed fingerprint queries both return `""`, and `"" = ""` passes — the "pre-existing row counts unchanged" check could succeed without ever running | ✅ fixed |
| 3 | **High** | `deploy/feature-batch-deploy.sh` | `prisma db push` against a **live** database with no way to see the delta first; its safety rested entirely on `set -e`, a mechanism any `set +e` or `||` silently cancels | ✅ fixed + pinned |
| 4 | **Medium** | both scripts above | Zero test coverage on the two most destructive deploy scripts, and the repo's own `destructive-script-coverage` ratchet was carrying them as known-uncovered | ✅ fixed |
| 5 | **Medium** | `deploy/live-migration-adoption.sh` | Table count reset *after* the `+1`, so an empty/failed list yields `1` rather than `0` | ✅ fixed |
| 6 | ℹ️ | `deploy/oracle-setup.sh`, `vps-bootstrap.sh`, `patch-driver-portal-login.sh` | Still untested. None performs a destructive database operation (`oracle-setup` only `sed -i` on config), so they are explicitly **not** in the ratchet's scope. Recorded here rather than silently fixed. | ℹ️ |

### 2.1 The false-PASS class (findings 1, 2, 5)

All three share one root cause, and it is worth naming because it generalises:

> **bash treats an empty string as zero inside arithmetic.**

```bash
$ bash -c 'x=0; y=""; echo $((x + y))'
0
```

`live-migration-adoption.sh` verifies a live migration by counting rows. Its
count helper is `docker exec … psql`, which returns **nothing** when it fails —
and nothing is indistinguishable from zero. So a verification that could not
measure reported success. Two independent checks had the same shape, and the
fingerprint comparison had the stronger version of it: `"" = ""`.

Both are now closed by validating the *shape* of the measurement before
believing it (a count must be digits; a fingerprint must be 32 hex characters),
and by treating "could not measure" as a failure in its own right rather than as
an absence of one.

### 2.2 The advisory-that-kills (found while fixing finding 3)

Adding the schema-diff preview introduced a worse defect than the one it fixed:
`feature-batch-deploy.sh` runs under `set -u`, and `DATABASE_URL` is normally
loaded from `backend/.env` by Prisma, **not** exported to the shell. A bare
`$DATABASE_URL` would have aborted every deploy.

```bash
$ bash -c 'set -u; echo "$NOPE"'
bash: NOPE: unbound variable
```

Caught by re-reading the change rather than by a test, and now guarded with
`${DATABASE_URL:-}` plus a pinned assertion. The lesson is recorded in the code:
**an advisory safety message must never be able to stop a deployment that would
otherwise work.**

---

## 3. What was fixed

| file | change |
|---|---|
| `deploy/live-migration-adoption.sh` | unreadable row counts are a failure, not a zero; both fingerprints validated as real md5s before comparison; count reset ordered before the `+1` |
| `deploy/feature-batch-deploy.sh` | prints the schema delta before `db push`; advisory diff guarded against `set -u` |
| `deploy/live-migration-adoption.test.sh` | **new**, 16 assertions |
| `deploy/feature-batch-deploy.test.sh` | **new**, 12 assertions |
| `backend/scripts/destructive-script-coverage.test.mjs` | `KNOWN_UNCOVERED` is now **empty** — the ratchet moved, it did not get bypassed |
| `.github/workflows/ci.yml` | both suites wired into `ci-tooling`; without this they would sit in the tree never executing, which is the exact defect the existing `verify-r2` step documents in its own comment |

---

## 4. Verification

- **12 deploy suites green**, 2 of them new.
- **28 new assertions**, every guard mutation-tested.
- **4 mutations were initially MISSED** and each exposed a real defect in the
  *test*, not the code:
  1. an `md5` pattern present in two guards, so deleting one went unnoticed →
     the test now *counts* them;
  2. `grep -qE '^set -.*e'` matched `set -uo pipefail` through the `e` in
     **pipefail**, so deleting errexit left it green → now parses the option
     cluster and reports the actual flags;
  3. a mutation that did not apply at all, which "passed" by doing nothing →
     mutations are now asserted to have changed the file;
  4. a "the script has no `set -e`" finding that was **wrong** — the script does
     `set -euo pipefail`. The test was corrected to assert the real mechanism
     instead of the code being changed to satisfy a bad test.

- The repo's own `destructive-script-coverage` ratchet failed the moment the
  first suite existed, demanding `KNOWN_UNCOVERED` shrink. That is the ratchet
  working exactly as designed, and it was obeyed rather than edited around.

---

## 5. Honest limits

- The two new suites are **static and arithmetic guards**. They do not run a
  migration; that needs Docker and PostgreSQL.
- The 9 failing `scripts/*.test.mjs` are environmental. They were not "fixed" by
  loosening them, and they should pass in CI where `npm ci` and a database exist.
- Findings 1 and 2 are **latent, not observed** — there is no evidence any
  production migration hit a failed count query. They are fixed because the
  failure mode is silent, and a silent false PASS over a live database is the
  worst thing this class of script can do.
