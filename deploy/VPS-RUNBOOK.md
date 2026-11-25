# FlowOps — VPS Runbook (Webway / any Ubuntu VPS)

The single source of truth for deploying and operating FlowOps on one VPS.
Standardises on **one Docker Compose stack** — one backend, one database,
one frontend. No PM2-on-host + compose mixing (that caused parallel
backends/DBs in dev).

---

## 1. Architecture

```
                        ┌──────────────────────────────────────────┐
 Internet ──Cloudflare──┤  cloudflared tunnel on the VPS           │
                        └──────────────────────────────────────────┘
   app.flowop.work      ─────────────────►  http://frontend:80
   platform.flowop.work ─────────────────►  http://frontend:80
   api.flowop.work       (optional/direct) ► http://frontend:80    (same nginx; /api/* proxied)
   driver.flowop.work   ─────────────────►  http://driver-portal:80

   ┌──────────── docker compose: project "flowops" ────────────┐
   │  frontend (nginx + SPA)   no host port (compose network)   │
   │     location /         -> SPA                              │
   │     location /api/      -> http://api:3000   (same-origin) │
   │     location /socket.io/-> http://api:3000                 │
   │  api (NestJS)           internal :3000  (no host port)     │
   │  postgres               internal :5432  vol: postgres-data │
   │  redis                  internal :6379  vol: redis-data    │
   └────────────────────────────────────────────────────────────┘
```

**Key invariant:** the browser only ever talks to the **frontend** origin.
The SPA calls **`/api/v1/*`** (relative, same-origin); nginx proxies it to the
`api` container. No cross-origin, no CORS headaches, no second backend.

**Second invariant — no host ports.** The VPS overlay (`deploy/docker-compose.vps.yml`)
unbinds every host port with `ports: !reset []`, so the ONLY way in is the
tunnel, which must target **Docker service names** (`http://frontend:80`,
`http://driver-portal:80`) — never `localhost:8080`. Compose merges port lists
by *appending*, so a plain `ports: []` in an overlay is a no-op; that bug is
what made the app reachable on `http://<VPS_IP>:8080`. Requires **Compose
v2.24.4+**. Details and rollout plan: [`VPS-PORT-RESET-ROLLOUT.md`](VPS-PORT-RESET-ROLLOUT.md).

**Third invariant — exactly one tunnel agent.** The compose `cloudflared`
service is the **only** agent; never run a host-level `cloudflared.service`
beside it (older guides in this repo created one — that bug caused the
2026-09-28 incident: two agents on one tunnel registration split Cloudflare's
traffic, and the host one could only 502). Check any time you touch the
tunnel: `systemctl is-active cloudflared` must print `inactive`, and
`docker ps --format '{{.Names}}' | grep cloudflared` must show the compose
container. `vps-deploy.sh` refuses to deploy while a host-level unit is
active or enabled.

---

## 2. One-time VPS setup

### Fast path (recommended) — one bootstrap script

```bash
git clone https://github.com/flowopsaas-glitch/Flowops.git ~/FlowOps && cd ~/FlowOps
./deploy/vps-bootstrap.sh app.flowop.work   # installs Docker, creates .env,
                                            # generates secrets, wires the domain
nano .env                                   # fill OWNER_SEED_*, GROQ_API_KEY, etc.
# point the Cloudflare tunnel:  <domain> -> http://frontend:80
./deploy/vps-deploy.sh --seed               # first deploy (with demo data)
```

`vps-bootstrap.sh` auto-generates `POSTGRES_PASSWORD` / `JWT_SECRET` /
`JWT_REFRESH_SECRET`, sets `APP_URL` / `CORS_ORIGINS` / `API_PUBLIC_URL` /
`VITE_CANONICAL_HOSTS` from the domain, and keeps `VITE_API_URL=/api/v1`. You
only fill in the API keys it lists. It never overwrites an existing `.env`.

> **GROQ_API_KEY matters:** it unlocks *all* AI — copilot, CLAW chat, the
> competitive-intel sweep, the **AI Support Agent** and **Courier
> orchestration**. The compose `api` service now forwards it (and Tavily,
> GitHub, accounting, geocoding keys) into the container, so these work under
> compose — not just on a PM2-on-host backend.

### Manual path (equivalent, step by step)

```bash
# 2.1 Docker + Compose v2
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"     # log out/in after this

# 2.2 Clone the repo
git clone https://github.com/flowopsaas-glitch/Flowops.git ~/FlowOps
cd ~/FlowOps

# 2.3 Create the real .env (root) from the template and fill in secrets
cp .env.production.example .env
#   Generate strong secrets:
#     openssl rand -hex 32   # for JWT_SECRET / JWT_REFRESH_SECRET / POSTGRES_PASSWORD
#   IMPORTANT: the API REFUSES TO START while JWT_SECRET / JWT_REFRESH_SECRET still
#   contain the template's CHANGE_ME... placeholders, and it refuses to create the
#   owner account while OWNER_SEED_PASSWORD does. Those values are published in
#   this repository, so a deployment booted on them can be forged into by anyone
#   who reads it. That is deliberate, not a bug — fill the three in before 2.5.
#   It also refuses the published .env.local.example JWT values in production.
#   MUST set: POSTGRES_PASSWORD, JWT_SECRET, JWT_REFRESH_SECRET,
#             OWNER_SEED_EMAIL, OWNER_SEED_PASSWORD,
#             (OWNER_SEED_EMAIL ships BLANK on purpose — this public repo used to
#              publish a real personal address there. Leave it blank and no
#              owner account is created, and you cannot sign in as platform
#              owner. setup-vps.sh warns loudly if you skip it.)
#             CORS_ORIGINS + APP_URL + API_PUBLIC_URL (your domain),
#             GROQ_API_KEY (unlocks all AI features),
#             RBAC_STRICT=true   <- deploy refuses to run without this; production
#                                   runs non-strict otherwise. Set it HERE and never
#                                   in deploy/docker-compose.vps.yml (CI rejects it).
#                                   See docs/DEPLOY-HANDOVER-RBAC-STRICT-2026-10-28.md
#   Optional: OTP_HMAC_SECRET=$(openssl rand -hex 32) for an independent OTP hash key;
#             if omitted/blank, the API derives a domain-separated key from JWT_SECRET.
#   For a NON-flowop.work domain also set VITE_CANONICAL_HOSTS=<your-domain>
#             and VITE_INTEGRITY_BEACON_URL=https://<your-domain>/api/v1
#   MUST keep: VITE_API_URL=/api/v1   (NOT /api — see §6)

# 2.4 Cloudflare tunnel (if not already running)
#   cloudflared tunnel route dns <tunnel> app.flowop.work
#   Ingress: app.flowop.work -> http://frontend:80
nano ~/.cloudflared/config.yml

# 2.5 First deploy WITH demo seed
./deploy/vps-deploy.sh --seed
```

---

## 3. Deploying updates (every time)

```bash
cd ~/FlowOps
./deploy/vps-deploy.sh                 # standard update (auto-enforces RLS if Phase 2 URLs are set)
./deploy/vps-deploy.sh --enforce-rls   # first-time Phase 2 RLS cutover (provisions flowops_app + flowops_platform, updates .env, verifies app.rls_strict=on)
```

That script performs the Compose/tunnel/host-port/RLS preflights, pulls the source,
builds images, starts Postgres & Redis, provisions/syncs Phase 2 PostgreSQL RLS roles (`flowops_app` / `flowops_platform`), runs `prisma migrate deploy` as the schema owner, re-applies table grants, starts the stack, applies the plan-limit preflight, and verifies live container posture + health. **Always rebuilds
the frontend image**, so SPA changes actually ship (a baked-in stale `dist` was
a recurring dev gotcha).

To audit or re-provision the Phase-2 RLS role split independently:

```bash
./deploy/rls-provision.sh --check        # assert flowops_app (strict=on, no bypass) & flowops_platform (strict=off, no bypass)
./deploy/post-deploy-check.sh --require-rls
```

### Checking that the deploy actually shipped

A container reports healthy as soon as nginx answers `/healthz`, and that file never changes — so a
frontend-only merge can deploy "successfully" while the browser is still being served the previous
bundle. `vps-deploy.sh` therefore ends with a bundle check, and the same check can be run on its own:

```bash
./deploy/post-deploy-check.sh          # every route in App.tsx vs the bundle being served
./deploy/vps-deploy.sh                 # runs it automatically (SKIP_POST_DEPLOY_CHECK=1 to bypass)
```

It reads the route paths out of `frontend/src/App.tsx`, fetches the entry chunk the running frontend
is actually serving, and fails if any route is missing. Exit code 0 means the deployed bundle is the
one built from this checkout. Route paths survive minification, so this is a real equality check on
the artifact — not a guess from timestamps.

It also checks the API through the same proxy the browser uses, because there are two health
endpoints and only one of them is reachable from outside:

| URL | Reached from | Purpose |
|---|---|---|
| `api:3000/health` (no prefix) | inside the compose network only | Docker `HEALTHCHECK`, compose healthcheck, deploy script, CI |
| `<domain>/api/v1/health` | the internet, through nginx | uptime monitors, external status pages |

nginx proxies only `/api/` and `/socket.io/`, so `/health` is invisible through the tunnel. And its
SPA fallback (`try_files $uri $uri/ /index.html`) means **`https://<domain>/health` returns
index.html with a 200** — a monitor pointed there reports the site healthy forever, including while
the API is down. Always monitor `/api/v1/health`.

What its status code means — and what it deliberately does not mean:

| Response | Meaning |
|---|---|
| `200`, `{"status":"ok"}` | serving, nothing to report |
| `200`, `{"status":"degraded"}` | **serving**, under pressure (disk 80–89%, heap high, slow database). Alert on it if you want, but do not page as an outage |
| `503`, `{"status":"down"}` | cannot serve: database unreachable, or disk past the critical line |

`503` used to mean "any issue at all", which made a disk at 80% look like an outage: on 2026-11-20 a
host at 86% answered 503 for hours, so an uptime monitor would have called a working site down —
and `vps-deploy.sh` refused to deploy, which is the only mechanism that clears the disk. A warning is
not an outage. The body never carries diagnostics (no heap, no percentages, no error strings); the
issues are on the internal probe only:

```bash
docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml \
  exec -T api wget -qO- http://localhost:3000/health   # {"status":"degraded","issues":["Disk: warning (86% used)"],…}
```

Disk pressure at this size is usually the Docker build cache, and `vps-deploy.sh` now reclaims it
before every build (`deploy/disk-guard.sh --safe-only`: dangling images + builder cache, never `-a`,
never volumes). To reclaim by hand:

```bash
docker system df                 # what is actually using the space
./deploy/disk-guard.sh           # soft prune, then aggressive prune if still above the hard line
```

Verifying from the host:

```bash
# the bundle the world is served — must match what post-deploy-check reported
curl -fsS https://app.flowop.work/ | grep -oE '/assets/index-[^"]+\.js'

# a deep link, straight into the SPA (not a Cloudflare 404)
curl -sS -o /dev/null -w '%{http_code}\n' https://app.flowop.work/rail/coverage   # expect 200

# the API through the ingress — expect {"status":"ok"|"degraded","db":"connected","ts":"…"}
# `-f` turns a 503 into a non-zero exit, which is the point: 503 means cannot serve.
curl -fsS https://app.flowop.work/api/v1/health
```

If the asset hash differs from the deploy output, Cloudflare is serving cached HTML — purge it.

The script's migration invocation is not a replacement for an approved
production release procedure. Before applying a migration to an existing
database, take and verify a backup, rehearse against a clone, and follow the
release-specific migration checklist. A legacy database built with `db push`
or with missing/unknown `_prisma_migrations` history requires the reviewed
baseline-adoption procedure first; `migrate deploy` is not that procedure. In
particular, do not treat `db push` as an upgrade or adoption mechanism.

---

## 4. Common operations

```bash
C="docker compose -f docker-compose.yml -f docker-compose.prod.yml"

$C ps                       # status of all 4 services
$C logs -f api              # tail backend logs
$C logs -f frontend         # tail nginx logs
$C restart api              # restart just the backend
$C exec api sh              # shell into the backend container
$C exec -T api ./node_modules/.bin/prisma migrate status  # inspect registered migration state
# Apply migrations only in an approved release after verified backup/rehearsal:
$C exec -T api ./node_modules/.bin/prisma migrate deploy
$C exec -T api node prisma/seed-demo-company.js   # re-run a seed

# Backup / restore the database (named volume postgres-data)
$C exec -T postgres pg_dump -U flowops flowops > backup_$(date +%F).sql
cat backup_2026-06-25.sql | $C exec -T postgres psql -U flowops flowops
```

---

## 5. Driver PWA (separate container)

The standalone driver portal (`driver.flowop.work` → `http://driver-portal:80`
on the compose network) is **not** part
of this compose stack and has **no build tooling** in the repo — it ships as a
prebuilt `dist/`. It must call the API at **`https://api.flowop.work/api/v1`**
(absolute, cross-origin), so:

- `api.flowop.work` must reach the same backend (tunnel → `http://frontend:80`, nginx
  proxies `/api/`), **and**
- `CORS_ORIGINS` in `.env` **must include** `https://driver.flowop.work`.

If the driver app shows CORS errors, that missing origin is the cause.

---

## 6. Troubleshooting (lessons learned)

| Symptom | Root cause | Fix |
|---|---|---|
| **502 on `api.flowop.work`** | Backend not running | `docker compose ... ps`; `... up -d`; check `... logs api` |
| **SPA loads but every API call 404s** | `VITE_API_URL=/api` instead of `/api/v1` | Set `/api/v1` in `.env`, rebuild frontend |
| **New UI changes don't appear** | Browser/SW cache **or** frontend image not rebuilt | `./deploy/vps-deploy.sh` (rebuilds image); hard-reload; or unregister SW (§7) |
| **Owner login works but data is empty / tenant logins fail** | Two parallel DBs (host vs docker) | This runbook uses **one** compose Postgres — never start a second backend on the host |
| **Owner "Intel" tab empty / sweep does nothing** | Calling tenant-guarded `/ai/intel/*` with an owner token | Fixed in PR #119 — owner uses `/owner/intel/*`; ensure backend image is current |
| **Driver app CORS error** | `driver.flowop.work` not in `CORS_ORIGINS` | Add it, `restart api` |
| **AI features dead (Support Agent, Courier orchestrate, copilot, intel) — only fallback replies** | `GROQ_API_KEY` not reaching the container | Set it in `.env`; the compose `api` service forwards it — rebuild/`up -d`. Confirm with `docker compose ... exec api printenv GROQ_API_KEY` |
| **Fresh instance flags a "clone" in Observatory** | New domain not in `VITE_CANONICAL_HOSTS` (tripwire false-fire) | Set `VITE_CANONICAL_HOSTS=<your-domain>` + rebuild frontend |
| **Site 502s (or vps-deploy.sh refuses to start) after the port-reset change** | Tunnel ingress still targets `http://127.0.0.1:8080` / `http://localhost:8080`, and nothing listens there any more | Point ingress at `http://frontend:80` / `http://driver-portal:80`, then `docker compose ... restart cloudflared` |
| **Intermittent 502s — some requests fine, some fail instantly (incident 2026-09-28)** | Two cloudflared agents on one tunnel: a host-level `cloudflared.service` running beside the compose agent. Cloudflare splits traffic between them; the host one cannot reach any origin and 502s its share | `sudo systemctl stop cloudflared && sudo systemctl disable cloudflared`, keep only the compose container. Verify: `for i in $(seq 1 20); do curl -sS -o /dev/null -w "%{http_code} " https://app.flowop.work/; done` → expect 200 × 20. Prevention: `vps-deploy.sh` check 0e refuses to deploy in this state |
| **`curl http://<VPS_IP>:8080` still returns 200 after the fix** | Overlay ran on Compose < 2.24.4, so `!reset` was ignored and the base binding survived | `docker compose version` → upgrade the plugin; re-run `./scripts/check-compose-ports.sh -f docker-compose.yml -f deploy/docker-compose.vps.yml` |
| **`prisma` errors about a missing table/column** | The image and database migration state are out of sync | Check `prisma migrate status` and logs; do not run `db push`. Follow the approved, backed-up release migration procedure for this database. |
| **R2 uploads return `NotImplemented 501` from apt rclone 1.60.1** | Ubuntu-packaged rclone 1.60 uploads objects but mis-handles post-upload checks against current R2 | Use `/usr/local/bin/rclone` v1.66+ (installed by `item2-r2-runner.sh`); the cron job hard-codes that binary |
| **Intermittent 502s / tunnel split-brain** | A host `cloudflared.service` is running alongside the Compose cloudflared sidecar against the same tunnel ID, creating two connectors | Stop/disable/mask the host service; only the Compose `cloudflared` service should own the tunnel (`deploy/vps-deploy.sh` now refuses to deploy if a host service is active) |

---

## Site-down triage order (read-only first)

Work top-down; stop at the first confirmed cause. Change nothing until the
cause is named, and then one change at a time with its rollback command ready.

1. **Everyone or just you?** Check from a phone on 4G/5G (wifi off) and note
   the Cloudflare error page: error number + Ray ID. `Cloudflare: Working /
   Host: Error` means the fault is between the edge and the origin.
2. **Host alive?** `uptime; df -h; free -m` — reboot? disk full? OOM?
3. **Containers:** `docker ps -a` — anything not `Up`? Note `STATUS`
   (healthy/Restarting), `restart`, `exit` codes (137 = OOM).
4. **Tunnel first** (the component that can take the site down while
   everything else is green):
   - `systemctl is-active cloudflared` must print `inactive` — a host-level
     agent beside the compose one is the 2026-09-28 incident;
   - `grep -n service: /etc/cloudflared/config.yml` must show Docker service
     names (`http://frontend:80`), never `localhost`/`127.0.0.1`;
   - `docker logs --tail 30 $(docker ps -aqf name=cloudflared | head -1)`.
5. **In-stack smoke:** `docker exec $(docker ps -qf name=api | head -1) node
   -e "fetch('http://frontend:80/').then(r=>console.log(r.status))"` — 200
   means the app is fine and the fault is tunnel/edge.
6. **Reality check through the public URL** (from the VPS; its egress is
   unfiltered): `for i in $(seq 1 20); do curl -sS -o /dev/null -w
   "%{http_code} " https://app.flowop.work/; done` — mixed 200/502 = a split
   path (two agents / flapping connection); all 502 = tunnel or origin down.
7. **Traffic truth:** `docker logs --since 30m flowops-frontend-1 | tail` —
   real requests with 200s? Then it's not fully down. Silence + external 502s
   = requests dying in front of nginx.
8. **Postgres:** `docker logs --tail 20 flowops-postgres-1` and a connection
   count via `psql`; look for restart loops and full disks.
9. **What changed?** `git log --oneline -3` in `~/FlowOps`; per-container
   `docker inspect -f '{{.State.StartedAt}}'`; `journalctl -b -1` if rebooted.
10. **Fix one thing, verify (the curl loop), keep the rollback command.**
    Never `docker system prune`. Never deploy a new release mid-incident —
    releases go through the gate sequence. Confirm a backup exists before any
    state-changing fix.

Deeper incident record: [`docs/INCIDENT-POSTMORTEM-2026-09-28.md`](../docs/INCIDENT-POSTMORTEM-2026-09-28.md).

---

## 7. Clear a stuck PWA service worker (browser side)

```js
navigator.serviceWorker.getRegistrations().then(rs => rs.forEach(r => r.unregister()));
caches.keys().then(ks => ks.forEach(k => caches.delete(k)));
location.reload(true);
```

---

## 8. Why pure compose (not PM2 + compose)

Mixing a host PM2 backend with a half-started compose stack created **two
backends and two databases**: the SPA hit the empty/stale one while the real
data lived in the other. Keeping everything in **one** compose project means
there is exactly one backend and one Postgres volume — the failure mode simply
cannot happen.

---

## Reliability & Disaster Recovery (added 2026-09)

Everything below is **operational hardening** for running on one VPS. The app
already dumps the DB every 6h into a Docker volume; these steps make backups
survivable off-box, provable, and add disk self-healing.

### A. Off-box R2 backups (current) — `deploy/item2-r2-runner.sh`

The production backup path is the fail-closed runner committed at
`deploy/item2-r2-runner.sh`. It stages files under `/root` (not `/tmp`, which
is a 1 GiB tmpfs on this VPS), requires modern rclone at
`/usr/local/bin/rclone` (v1.66+; apt rclone 1.60 returns `NotImplemented 501`
against current Cloudflare R2), and only installs itself / schedules cron
**after** all five proof steps pass:

1. Restores the newest local dump into a throwaway Postgres DB.
2. gzip + SHA-256 verifies the local copy before upload.
3. Uploads to `flowops-r2:flowops-backups/backups/YYYY/MM/flowops_*.sql.gz`.
4. Round-trip downloads from R2 and SHA-256 matches against local.
5. Restores the R2 copy into a second throwaway DB and counts core tables.

Bucket layout is checked; unexpected root objects or unexpected files under
`backups/` abort before writes. 30-day retention is pruned only under the
dedicated `backups/` prefix.

Verified live state after the 2026-09-30 rollout (and the A.5 rotation recorded below):

- Installed binary: `/usr/local/bin/flowops-backup-r2`
- Rclone binary: `/usr/local/bin/rclone` (v1.75.1)
- Rclone remote: `flowops-r2` (config `/root/.config/rclone/rclone.conf`, mode 600)
- R2 bucket: `flowops-backups`, prefix `backups/`; public access disabled
- Root cron:
  - `15 * * * *` hourly R2 backup → `/var/log/flowops-backup.log`
  - `0 3 * * 0` local restore proof → `/var/log/flowops-restore-verify.log`
- **Why the upload is hourly when dumps are only 6-hourly.** The backup
  container dumps on a `sleep 21600` loop that starts when the *container*
  starts, so dump times drift by up to 6 hours every time it restarts. A cron
  schedule aligned to today's dump times would therefore silently degrade after
  a restart: a 6-hourly cron that lands just before each dump ships a snapshot
  up to ~12 h old instead of ~6 h, and nothing fails while it does. Uploading
  hourly makes the guarantee independent of that drift — the newest dump is
  always ≤6 h old and cron lags it by at most 1 h, bounding the worst case at
  ~7 h. It costs nothing extra because the runner skips any dump R2 already
  holds, so only 4 new objects land per day, one per dump.
- **Worst-case RPO, measured not assumed:**
  | Failure | Worst-case data loss |
  | --- | --- |
  | VPS lost (disk/host/provider) — off-box R2 snapshot | **~7 h** |
  | Logical corruption, box healthy — local dumps, 6-hourly, 7 days retained | **~6 h** |
- Retention: R2 keeps 30 days; the container keeps 28 files (~7 days) locally.
- Proof counts from the most recent verified run (local and R2 round-trip identical):
  collections=33, companies=2, drivers=20, users=10, waybills=81.

**To rotate / reconfigure rclone credentials**, use `rclone config` as root
and edit only the `flowops-r2` remote; never paste keys into chat. If cron or
the installed binary appears altered, verify the committed copy against the
hash in the table below and reinstall it:

```sh
cd /opt/flowops
sha256sum deploy/item2-r2-runner.sh          # must equal the hash in the table below
install -o root -g root -m 0750 deploy/item2-r2-runner.sh /usr/local/bin/flowops-backup-r2
sha256sum /usr/local/bin/flowops-backup-r2   # and now equal the same hash
/usr/local/bin/flowops-backup-r2 --backup-only
```

The last line is the acceptance test: preflight, upload, R2 round-trip (gzip +
SHA-256) and the retention prune. Do not skip it — a file with the right hash
that cannot complete a run is still a broken backup.

#### A.5 credential least-privilege (verified 2026-09-30, closed 2026-10-01)

The credential that performed the first rollout was **Admin Read & Write** — account-wide,
not bucket-scoped — and two earlier key pairs had been pasted into chat, so they were
burned. The rotation removed all of that; the evidence, all measured on the VPS:

| Check | Command | Result |
| --- | --- | --- |
| Only one remote exists | `rclone listremotes` | `flowops-r2:` only — no remote left behind with the old keys |
| Bucket root is clean | `rclone lsf --max-depth 1 flowops-r2:flowops-backups` | `backups/` only (the backup runner's preflight rejects anything else) |
| Credential **cannot** list buckets | `rclone lsf flowops-r2:` | `403 AccessDenied` on `ListBuckets`, exit 1 — proof the token is scoped to one bucket, not the account |
| Read/write inside the bucket | `copyto` → `cat` → `deletefile` of `_probe-nc.txt` | write, read-back and delete all succeed; bucket left unchanged |
| Config permissions | `stat -c '%a %U' /root/.config/rclone/rclone.conf` | `600 root` |
| Scheduling intact | `crontab -l` | `15 * * * *` backup, `0 3 * * 0` restore proof, both still marked `FLOWOPS_ITEM2_R2_*` |
| Installed runner | `sha256sum /usr/local/bin/flowops-backup-r2` | Re-measure after every reinstall — the value recorded here on 2026-09-30 (hash `d9b84bd…`, then-sized 16222) went stale the next time the script changed, and a stale hash is worse than none because it invites a false all-clear. As of `0bfe0fd` (the probe-tolerant preflight): `c9374c42d0b355615e6402c1ce969b2331b86e07c9b0b0484b28ae8342d2ded8`, 18992 bytes on disk, mode `-rwxr-x--- root root`. **This value is now pinned by `deploy/item2-r2-schedule.test.sh` (TEST 2b) against the committed file** — it went stale once, between `5c7cce3` and `0bfe0fd`, and the drift is what makes an interrupted `backup-to-r2.sh --check` fatal on a host still running the older binary. Update the hash and this line together; the suite fails otherwise. Install with `install -o root -g root -m 0750` so the mode matches |
| The real job works with the new key | `/usr/local/bin/flowops-backup-r2 --backup-only` | preflight, upload, R2 round-trip (gzip + SHA-256) and 30-day prune all completed |

A token that cannot call `ListBuckets` cannot enumerate or write to any other bucket.

**Deletion record (2026-10-01).** The dashboard token list now shows exactly two tokens,
and the account-wide ones are gone:

| Action | Token | Scope it had | Evidence |
| --- | --- | --- | --- |
| **Deleted** | `flowops-r2` | Admin Read & Write, all buckets — the credential of the first rollout | No longer in the Cloudflare R2 API-token list (verified 2026-10-01) |
| **Deleted** | `FlowOps VPS Production` | Object Read & Write, all buckets (issued Aug 4) — earlier burned key pair | No longer in the list (verified 2026-10-01) |
| Kept | `flowops-backup-vps-scoped` | Object Read & Write → `flowops-backups` — the live backup credential | Active; `rclone lsf flowops-r2:flowops-backups` still lists `backups/` after the deletions |
| Open question | `flowops-pods-access` (user token) | Object Read & Write → `flowops-pods` | Still active; owner to confirm what uses it before the security review closes |

With the two account-wide tokens deleted, nothing outside the Cloudflare dashboard can
reach `old-pond-afc0`, and only `flowops-pods-access` reaches `flowops-pods`. The security
review still owes an answer on whether either bucket holds live data. **A.5 is closed.**

### A.6 Enabling file storage from an empty bucket

The bucket exists and is empty. That is not the same as working: an empty bucket
has no object anyone can read, so "the bucket is there" proves nothing about the
token, the public host, or whether the two are pointed at each other.

Two variables in `.env` decide it, and both must be set. `CLOUDFLARE_ACCOUNT_ID`,
`CLOUDFLARE_R2_ACCESS_KEY_ID` and `CLOUDFLARE_R2_SECRET_ACCESS_KEY` are separate
and are checked by section C.

| variable | value |
|---|---|
| `CLOUDFLARE_R2_BUCKET_NAME` | the bucket you created, exactly as named in the dashboard |
| `CLOUDFLARE_R2_PUBLIC_URL` | the bucket's public host, **bucket root only** |

No example host is written here on purpose. `*.r2.dev` is a wildcard DNS record:
every name under it resolves, including names that belong to nobody, and an
unclaimed name answers `401` — which looks exactly like a permissions problem and
has already cost a round trip on this box. Copy the string the dashboard shows you
under **R2 → the bucket → Settings → Public access**.

The public URL must not contain the bucket name. A custom domain and an r2.dev
host both map to one bucket at its **root**, while object keys already begin at
`pod/`, so appending the bucket produces `/<bucket>/pod/...` and a 404 on every
file.

Then prove the whole path, which is the step that was missing:

```bash
./deploy/verify-r2.sh
```

Section F uploads a 68-byte PNG, reads it back byte-for-byte, fetches that exact
key from the public host, and deletes it. It is the only check that can tell these
three apart, and all three pass every read-only test:

- the token is scoped to a different bucket → `PUT 403`
- the bucket has no public access → upload succeeds, public read `403`
- the public host is attached to a different bucket → upload succeeds, public read `404`

Expected on a correctly wired bucket: A–E green, F green, exit `0`, and no object
left behind. `--no-write` skips F; the verdict then states that the write path is
unproven rather than implying it passed.

Restarting the service is required for new values to reach the container — a plain
`docker compose restart` reuses the old environment and changes nothing.

### B. Cloudflared hardening (current)

Cloudflared runs as a Compose sidecar (service `cloudflared`) pinned to a dated
release tag, **not** `:latest`, and exposes a healthcheck that queries
`cloudflared tunnel --metrics 127.0.0.1:2000 ready`. Metrics are bound to
loopback inside the container and no host port is published.

- Image pin: `cloudflare/cloudflared:2026.9.3`
- Command: `tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:2000 --config /etc/cloudflared/config.yml run`
- Restart: `always`; depends on frontend/api `service_healthy`
- Healthcheck: interval 30s, timeout 5s, retries 3, start_period 15s
- Host unit guard: `deploy/vps-deploy.sh` refuses to start if
  `systemctl is-active cloudflared` reports active/activating, because a host
  + container connector against the same tunnel ID causes split-brain and 502s.
- Bootstrap hygiene: `deploy/setup-vps.sh` and `deploy/oracle-setup.sh` install
  only the cloudflared CLI for diagnostics, mask the host
  `cloudflared.service`, and no longer enable a host tunnel agent.

If the host service is ever active by accident:
```bash
systemctl stop cloudflared
systemctl disable cloudflared
systemctl mask cloudflared
docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml up -d cloudflared
docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml ps cloudflared
```
Rollback to the previous image tag is one
`CLOUDFLARED_IMAGE=cloudflare/cloudflared@sha256:<prior-digest> docker compose ... up -d cloudflared`
away; prior image remains in Docker until pruned.

### C. Legacy scripts (reference only) — `deploy/backup-to-r2.sh`, `deploy/restore-verify.sh`

The older `backup-to-r2.sh`/`restore-verify.sh` pair is kept for reference and
uses `awscli` with `.env` credentials. Do not install it alongside the
`item2-r2-runner.sh` cron lines — the runner preflight aborts if unmarked
FlowOps backup jobs already exist in root's crontab.

**`backup-to-r2.sh --check` proves the destination before anything else runs.**
It takes no dump and needs no database: it writes a small probe object, reads it
back byte for byte, and deletes it. It exits `0` when that round trip works and
`2` when it does not, printing the cause and the fix. §1.7 of the rehearsal runs
it during preflight, so an unusable bucket is caught in seconds instead of after
a six-minute deploy and a full dump.

The probe is `_flowops-probe.txt` at the **root** of the backup bucket, never
under `backups/`. That placement is a hard requirement, not a preference: the
hourly runner validates the layout before every upload and refuses to write while
any object under `backups/` is not a timestamped dump, so a probe left behind by
a killed check would stop the off-box backup. At the root it is inert — the
runner's allowlist names it (`deploy/item2-r2-schedule.test.sh` pins the two
files together). Two checks running in the same second can overwrite each
other's probe and report a byte mismatch; re-run and it settles.

Use it whenever a backup fails, and before any rehearsal on a new host:

```
sudo ./deploy/backup-to-r2.sh --check
```

**Reading the 2026-11-20 failure.** §1.7 died with

```
Failed to copy: failed to prepare upload: operation error S3: CreateBucket,
https response error StatusCode: 403 ... AccessDenied
```

`CreateBucket` does not mean "not allowed to back up". rclone asks whether the
bucket exists, and when these credentials cannot see it, it assumes the bucket is
absent and tries to create it — which R2's S3 API never permits. So a 403 there
means one of the following. The strings in the first column are what `--check`
prints, verbatim, so you can search the log for them:

| `--check` says | What it means | Fix |
| --- | --- | --- |
| `bucket 'X' is not in this account` and lists what the token can see | The token works; `X` is not one of its buckets | Create `X`, or set `R2_BACKUP_BUCKET` to a listed bucket |
| `does not exist in this R2 account` (listing was refused) | Bucket-scoped token, wrong bucket, or typo | Point `R2_BACKUP_BUCKET` at the real bucket name; create it if it is genuinely absent |
| `cannot write to bucket 'X'` | Token scoped to other buckets | Rotate a token with Object Read & Write on `X` |
| `could not be read back intact` | Writes allowed, reads denied or altered | Same token fix — a write-only bucket cannot restore |
| `the R2 endpoint is unreachable from this host` | DNS/egress | Fix outbound HTTPS from the host |
| `could not be executed` | Nothing ran — e.g. `timeout` or the script itself is missing | Fix the local host; **nothing has been proven about R2** |

The check also prints `rclone config:` — the config path and the user it ran as.
Cron runs as root (`/root/.config/rclone/rclone.conf`); a rehearsal run as another
user reads **that user's** config, which can name a remote `flowops-r2` pointing
at a different bucket. If the two disagree, run the rehearsal with `sudo`.

### D. Disk self-healing — `deploy/disk-guard.sh`

A full disk stops Postgres writes = total outage. This prunes dangling Docker
images/build-cache at 75% and gets aggressive at 85%. It **never** prunes
volumes, so DB data and backups are safe.

**A deploy runs it for you.** `vps-deploy.sh` calls `disk-guard.sh --safe-only`
before it builds, because the build cache is what fills the disk — on 2026-11-20
it held 6.2 GB of a 23 GB disk, and nothing had ever pruned it, because until
now the only "installation" was the cron line below. `--safe-only` never prunes
`-a` (that deletes the previous release, i.e. the rollback target) and exits 3
if cache reclaim alone cannot get under the hard line, so the deploy stops
*before* writing images onto a filesystem Postgres also writes to.

The cron line is still worth installing: it reclaims between deploys, at 04:17
rather than at deploy time.

```bash
sudo cp deploy/disk-guard.sh /usr/local/bin/flowops-disk-guard
sudo chmod +x /usr/local/bin/flowops-disk-guard
( crontab -l 2>/dev/null; echo '17 */4 * * * /usr/local/bin/flowops-disk-guard >> /var/log/flowops-disk.log 2>&1' ) | crontab -
# one-off manual reclaim any time:
flowops-disk-guard
```

### E. Disk + health visibility

`GET /health` now includes disk usage. The in-app Health Sentinel logs a
warning at 80% and an error at 90% (visible in `docker logs flowops-api-1` and
the CLAW Observatory). Quick check:
```bash
# No host port is published, so run it from inside the frontend container
# (nginx proxies /api/ to the backend):
docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml \
  exec -T frontend wget -qO- http://localhost/api/v1/health | jq
df -h /
```

### F. Pinned cloudflared + healthchecks (F-5 / F-9 — incident 2026-09-28)

`deploy/docker-compose.vps.yml` pins `cloudflare/cloudflared:2026.9.3` (F-5 —
`:latest` had left the box silently running an outdated `2026.6.1`) and adds
healthchecks (F-9):

- `cloudflared` — `["CMD", "cloudflared", "tunnel", "--metrics", "127.0.0.1:2000", "ready"]`.
  Exec-form is **required**: the official image is distroless (no shell, no
  wget/curl). The probe reads the `/ready` endpoint of the metrics server from
  `command:` and exits 0 only with ≥1 live Cloudflare edge connection.
- `postgres-backup` — healthy = a **validated** dump exists fresher than 6h40m
  (dump cycle is 6h + slack). Catches a dead dump loop or empty volume.

While the release gate holds the branch
(`docs/POST-MERGE-CI-VERIFICATION-2026-09-27.md`), do **NOT** `git pull` /
`vps-deploy.sh` on the VPS — they deploy app code. Apply only this delta with a
temporary overlay; it touches exactly two containers:

```bash
cat > /root/flowops-f5-f9.yml <<'EOF'
# TEMPORARY overlay (F-5/F-9, 2026-09-28). Remove once gate step 12 deploys
# the canonical deploy/docker-compose.vps.yml from arena/01a0e43b-flowops.
services:
  cloudflared:
    image: cloudflare/cloudflared:2026.9.3
    healthcheck:
      test: ["CMD", "cloudflared", "tunnel", "--metrics", "127.0.0.1:2000", "ready"]
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 15s
  postgres-backup:
    healthcheck:
      test: ["CMD-SHELL", "find /backups -name 'flowops_*.sql.gz' -mmin -400 | grep -q ."]
      interval: 5m
      timeout: 10s
      retries: 3
      start_period: 5m
EOF
cd /root/FlowOps
docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml \
  -f /root/flowops-f5-f9.yml up -d --no-deps cloudflared postgres-backup
```

**Blast radius:** recreates ONLY `cloudflared` + `postgres-backup`. The single
tunnel agent reconnects — expect a brief (seconds) site blip, then 200s resume;
`postgres-backup` takes a fresh dump immediately on restart. No other container
is touched. Never "smooth over" the blip by starting the host systemd unit —
exactly one tunnel agent (invariant 3).

**Rollback** (back to `:latest`, no healthchecks):
```bash
cd /root/FlowOps
docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml \
  up -d --no-deps cloudflared postgres-backup
sudo rm -f /root/flowops-f5-f9.yml
```

**Verify** (both should read `healthy` within ~1 min; `cloudflared` only flips
healthy with a live edge connection):
```bash
docker inspect flowops-cloudflared-1 --format 'cloudflared image={{.Config.Image}} health={{.State.Health.Status}}'
docker inspect flowops-postgres-backup-1 --format 'postgres-backup health={{.State.Health.Status}}'
```
At gate step 12, deploy the branch normally and delete `/root/flowops-f5-f9.yml`
— the canonical compose file carries the same pin + healthchecks.

### G. Reboot survival (already configured — just verify)

All services use `restart: always` in `deploy/docker-compose.vps.yml`, so the
stack comes back after a reboot. Confirm Docker itself starts on boot:
```bash
sudo systemctl enable docker
docker ps            # after a test reboot, all flowops-* containers should be Up
```

### H. OS patching — `deploy/host-patch.sh` (added 2026-11-04)

The host login on 2026-11-04 read `35 updates can be applied immediately. / 5 of
these updates are standard security updates. / *** System restart required ***`.
That is not an emergency; it is a slope. This section is the whole policy, and
the timers enforce it.

**Install once.** Idempotent, safe to re-run.

```bash
cd ~/FlowOps
sudo ./deploy/host-patch.sh --install
```

That writes `/usr/local/bin/flowops-host-patch`, the two systemd timers, the
security-only apt config (`/etc/apt/apt.conf.d/52flowops-unattended-upgrades.conf`
plus `20auto-upgrades`) and `/etc/default/flowops-host-patch` with the thresholds
spelled out. It does **not** patch anything.

**What runs by itself afterwards**

| When | What | Does it change the host? |
|---|---|---|
| Daily, ~06:30 | `flowops-host-audit` → `--check` | No. Records backlog age, reports. |
| Daily, ~06:00 (apt) | unattended-upgrades | **Security pockets only.** Never reboots. |
| 1st of the month, 03:30 | `flowops-host-patch` → `--full` | Yes: backup, upgrade, verify. No reboot. |

**The alert is `systemctl --failed`.** `flowops-host-audit` exits 10 when it wants
attention, and that is deliberately not in `SuccessExitStatus`: a failed unit is
the reminder, and the first clean run clears it. Check it whenever you are on the
box; `journalctl -u flowops-host-audit -n 40` says why.

**Manual run, the normal case**

```bash
sudo flowops-host-patch --check     # what is pending, how old, is a reboot owed
sudo flowops-host-patch --full      # backup -> upgrade -> verify
sudo reboot                         # only if the check says one is required
sudo flowops-host-patch --check     # confirm clean after the reboot
```

**What it refuses to do, and why that matters.** Each of these aborts *before*
apt is asked to change anything:

- no verified database dump → it will not start. A 20-byte dump that restores
  nothing is worse than none, because it reads as protection.
- `dpkg --audit` non-empty → it stops and tells you `dpkg --configure -a`.
  Patching on top of a half-configured dpkg is how a broken package becomes an
  unbootable host.
- less than `MIN_FREE_MB` (1 GB) free → a kernel update writes a new initramfs
  and a half-written one is not recoverable.
- another apt process holding the lock (`unattended-upgrades` mid-run) → it says
  so instead of queueing behind it and timing out.
- `--reboot` with a degraded stack → it does **not** reboot. Fix the stack first,
  or the next boot's failure is unattributable.

**Reboot policy.** A kernel or libc fix installs and waits. Nothing reboots this
host unattended by default. To opt in — after you have watched one supervised
`--full` run — set `FLOWOPS_PATCH_REBOOT=1` in
`/etc/default/flowops-host-patch`; the monthly run will then reboot, but only
after the stack health gate passes.

**Docker is not covered by unattended-upgrades, deliberately.** `docker-ce` comes
from Docker's repo, which has no `-security` pocket, so apt's automatic path
cannot reach it. It is also the package whose update restarts the daemon and, for
a few seconds, every container. It is handled by the monthly `--full` in a window
with verification — not at 03:00 on a Tuesday by surprise.

**Do not patch and deploy in the same breath.** Patch → verify → reboot → verify,
then deploy. If something is wrong afterwards, you want to know which of the two
changed the box.

**Thresholds** live in `/etc/default/flowops-host-patch` and are read on every run:

```
SECURITY_WARN_DAYS=7    SECURITY_FAIL_DAYS=30
TOTAL_WARN=40           TOTAL_FAIL=80
REBOOT_WARN_DAYS=14     REBOOT_FAIL_DAYS=45
DISK_WARN_PCT=85        DISK_FAIL_PCT=92
MIN_FREE_MB=1024        MIN_DUMP_BYTES=10240
```

The audit is intentionally quiet: three security updates published an hour before
it runs are unattended-upgrades working, so it says so and exits 0. It only fails
once the backlog has *age* — which is the number that predicts an incident.

### Intermittent Cloudflare 502s

A 502 that appears and disappears on refresh while the internal origins remain
healthy indicates a tunnel connector problem, not an application deployment.
The VPS override uses HTTP/2 by default because it is less sensitive to UDP
path failures than QUIC. Keep the tunnel transport consistent across deploys;
override it only when the VPS network has been verified to support QUIC:

```bash
export CLOUDFLARED_PROTOCOL=http2
docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml up -d cloudflared
```

Check connector readiness and recent reconnects without restarting application
services:

```bash
docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml exec -T \
  frontend curl -fsS http://cloudflared:2000/ready
docker logs --since=15m flowops-cloudflared-1 2>&1 \
  | grep -Ei 'Registered tunnel connection|Serve tunnel|origin|error|failed'
```

Then verify all public routes repeatedly. One successful request is not enough
to clear an intermittent tunnel incident:

```bash
for i in 1 2 3 4 5 6; do
  curl -fsS -o /dev/null -w "app=%{http_code} " https://app.flowop.work/
  curl -fsS -o /dev/null -w "api=%{http_code} " https://api.flowop.work/health
  curl -fsS -o /dev/null -w "driver=%{http_code}\n" https://driver.flowop.work/
  sleep 10
done
```
