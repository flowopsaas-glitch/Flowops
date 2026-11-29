# Restore-path review — the disaster path

**Why this file exists:** the VPS disk sits at 77.7% with a reboot pending, and
off-box backups are not confirmed landing. The restore script is therefore the
one piece of code that matters right now, and it had not been reviewed end to
end. It has now.

**Method:** every finding below was reproduced with a stubbed `docker` before it
was fixed, and every fix is pinned by an assertion that fails when the fix is
removed.

---

## Findings

| # | Severity | Finding | Status |
|---|---|---|---|
| 1 | **Critical** | A restore that **never loaded the dump** reported `VERIFY PASSED` | ✅ fixed |
| 2 | **Critical** | `--restore-live` never queried the live database after restoring — "LIVE restore complete" was printed unconditionally | ✅ fixed |
| 3 | **High** | `--restore-live` could drop the live schema and restore nothing, exiting **0** | ✅ fixed |
| 4 | **Medium** | Test harness silently overrode caller-supplied paths, so a case designed to fail passed for the wrong reason | ✅ fixed |

---

## Finding 1 — the load could vanish and the run still passed

The dump load was:

```bash
if ! feed_dump | docker exec -i "$PG_CONTAINER" psql ... 2>"$VERIFY_ERR_FILE"; then
  log "psql reported issues during restore; tail of stderr:"
  tail -5 "$VERIFY_ERR_FILE" || true
fi
```

If `$VERIFY_ERR_FILE` cannot be opened — full disk, tightened `/tmp`, a bad
`TMPDIR`, a directory that vanished — **bash fails the whole pipeline without
running it** and returns 124. The error message goes to the file that could not
be opened, so the operator sees nothing. The `if !` treats this as "psql
reported issues" and continues.

The counts query then runs against an empty temp database. With all-zero counts
the script correctly dies. But with plausible counts it printed:

```
VERIFY PASSED: backup restored into a temp DB and core tables hold real data (3 companies).
```

Measured, with the stub recording stdin bytes:

```
--- A. writable err file:        rc=0   STDIN_BYTES=20491
--- B. UNWRITABLE err file:      rc=0   psql received NO bytes at all
                                → "VERIFY PASSED"
```

**This is the same false-PASS class as `live-migration-adoption.sh`: a check that
could not measure, reporting success.**

### Fix

1. The two capture files are proven writable **first**, with `: >"$f"`. The
   failure is reported on plain stderr, not into the file that cannot be opened.
2. `rc=124` is its own fatal case, worded so it cannot be mistaken for a bad
   backup: *"the restore pipeline could not be started (rc=124), so THE DUMP WAS
   NOT LOADED AT ALL."*

## Finding 2 — nothing checked the live database

`verify_dump_loadable` proves the dump loads into a **temp** database, then drops
it. Nothing afterwards looked at production. `--restore-live` ran:

```bash
feed_dump | docker exec -i ... psql -X -q -v ON_ERROR_STOP=1 ...   # live
log "LIVE restore complete. Restart the api container: ..."
```

A load that silently did nothing — or a database left with the schema and no
rows — was announced as a successful recovery. On the worst day this system has,
the script would have said "done" over an empty database and told the operator
to restart the api.

### Fix

The same core-table count now runs **against `${POSTGRES_DB}`** after the load,
and:
- an unqueryable live database is fatal ("has NO core tables");
- zero companies is fatal ("This is NOT a successful recovery");
- otherwise it logs the counts and says **VERIFIED on the live database**.

## Finding 3 — the compound failure

With findings 1 and 2 together, `--restore-live` could: skip the preflight
unnoticed (finding 1), drop the live schema, restore nothing, and exit **0**
having printed "LIVE restore complete" (finding 2). Measured before the fix:

```
rc=0
did it DROP the live schema?  yes
bytes that reached the live load?  0
"LIVE restore complete."
```

Both halves are now closed, so neither alone is sufficient and the pair cannot
combine.

## Finding 4 — the tests were lying too

`run_script` did:

```bash
export VERIFY_ERR_FILE="$d/tmp/verify_err"     # unconditional
```

so a case that deliberately pointed it at an unwritable path had its value
**overwritten** and never tested anything. Now `${VERIFY_ERR_FILE:-...}`.

Two further assertions were unprovable for mechanical reasons, both caught by
mutation testing rather than by reading:
- a `grep -c` on a pattern that could never be on one line (the SQL is a single
  multi-line argument), so it returned 0 regardless;
- an `rc` captured from `tail` instead of the script, because it was read after a
  pipe.

## Verification

- `deploy/restore-verify.test.sh`: **21 → 33 assertions**, 0 failures
- All 12 deploy suites green
- **4 mutations, all caught**: precheck removed, `rc=124` made non-fatal, live
  verification removed, live zero-companies check downgraded

Two mutations were **initially missed** and both gaps were closed with new cases
(see Finding 4). That is recorded because it is the useful part: a mutation that
is not caught means the assertion does not test what it claims.

## Honest limits

- This proves the script's **logic**, with a stubbed docker. It does not prove a
  real dump restores on the real VPS.
- The next action that actually de-risks the reboot is running
  `./deploy/restore-verify.sh --latest-local` **on the VPS**, where docker exists.
  That is a human step with a real database behind it.
