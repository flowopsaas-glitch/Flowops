# Deploy approval: main @ 8d438fc3, production

**Status:** approved in scope by the operator on 2026-12-06 (selection: "deploy all of main").
**Not yet run.** Running it is a production action, and it is done by the operator on the server.

## What is approved

| Item | Value |
| --- | --- |
| Target commit | `8d438fc3ddac3364fd3316ce5b39df4e99cdc4dd` (`origin/main`) |
| Server commit before deploy | `faf338fc99d21f975bd694b5752907d9d4a1f9d1` |
| Scope | 46 commits, 129 files, including the auth cookie migration (P0 #13), the webhook PATCH route, and frontend changes |
| Migrations added | `20261203120000_webhook_endpoint_soft_delete` only. SHA-256 `59102ba3b09a40a2669ba2e227d6f32791aa01e1a424ccbf388c3703ca33f649` |
| CI on target | `47634665291`, success |
| Environment | No new required variables. `AUTH_COOKIE_MODE` is added with default `off`, so behaviour does not change until an operator sets it |
| Ledger before deploy | 48 of 48 released migrations `MATCH` (checked against the server export) |

## What is not covered by this approval

- The 46 commits were not reviewed line by line by the reviewer of this document. Their evidence is CI on the target commit and the operator's acceptance of the scope.
- Flags: no `--seed` (demo data). No `--enforce-rls`. No `--yes` (the operator answers the prompts).
- No reverse migration exists. Data rollback is by restore only (see Rollback).

## Gate: stop unless every line holds

- [ ] `git -C ~/FlowOps branch --show-current` prints `main`, and `git -C ~/FlowOps status --short` is empty. If not, stop.
- [ ] Disk: `df -h /` shows room for a full dump (the host was at 78.5% on 2026-12-06). If not, stop.
- [ ] `SELECT count(*) FROM webhook_endpoints;` is recorded. The migration's `CREATE INDEX` is not concurrent, so writes to that table are blocked while it builds. Run in a quiet window.

## Steps

1. **Back up first.** The deploy script has no backup step.
   ```bash
   cd ~/FlowOps
   COMPOSE="docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml"
   mkdir -p /root/backups
   DUMP=/root/backups/pre-8d438fc3-$(date +%F-%H%M).dump
   $COMPOSE exec -T postgres pg_dump -U flowops -d flowops -Fc > "$DUMP"
   $COMPOSE exec -T postgres pg_restore --list < "$DUMP" > /dev/null && echo "dump is readable"
   ls -l "$DUMP"
   ```
   Stop if the dump is empty or unreadable.

2. **Pin the code to the target commit.** The script's own `git pull` takes the branch tip at run time, so the pin must be done by hand.
   ```bash
   git fetch origin
   git checkout main && git pull --ff-only
   test "$(git rev-parse HEAD)" = 8d438fc3ddac3364fd3316ce5b39df4e99cdc4dd || { echo "not the approved commit"; exit 1; }
   ```
   If `origin/main` has moved, stop and ask for a new approval.

3. **Deploy.** `SKIP_GIT_PULL=1` keeps the pin from step 2. Do not pass `--seed`, `--enforce-rls` or `--yes`.
   ```bash
   SKIP_GIT_PULL=1 ./deploy/vps-deploy.sh
   ```
   The script runs `prisma migrate deploy` before it restarts the API (migrate at about line 469, API start at about line 494). If the migration fails, stop. Do not re-run with `--force`. Follow the deploy handover, section 8: a failed migration leaves a row with `finished_at` NULL, and it has to be resolved deliberately.

4. **Verify.**
   - `SELECT migration_name, finished_at IS NOT NULL, rolled_back_at IS NOT NULL FROM _prisma_migrations WHERE migration_name = '20261203120000_webhook_endpoint_soft_delete';` returns `t | f`.
   - `\d webhook_endpoints` shows `removedAt`.
   - Re-export the ledger (same SELECT as the runbook) and run `scripts/check-ledger-checksums.mjs` on a workstation at `8d438fc3`. Expect 49 `MATCH`, exit 0. The checker lives on PR #676 until that PR is merged.
   - `deploy/post-deploy-check.sh` passes, and the API answers `/health`.
   - Smoke test: sign in; open the webhook endpoints page; as ADMIN, delete and PATCH an endpoint.

5. **Clean up.** Remove any ledger export from `/tmp` on the host.

## Rollback

- **Code:** redeploy `faf338fc` with the same pin and `SKIP_GIT_PULL=1`. The earlier review found the old code works against the new schema. The migration is additive, and the dropped index is covered by the composite index.
- **Data:** there is no reverse migration. Restoring the dump from step 1 discards every write made after the dump. Restore only as a last resort, and only with the operator's decision.

## Approval

- Operator: ______________________  Date/time: ______________
- Pinned commit confirmed by the operator at step 2: ______________________
