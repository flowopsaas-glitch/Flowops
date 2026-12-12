# P0-01: SSH deploy key exposed in git history: rotation runbook

Scope: rotation and verification. History rewrite is **not** part of this runbook and is not authorised.

## What is known

- Key files `ssh-key-2026-07-01.key` and `ssh-key-2026-07-01.key.pub` are **not** in HEAD. The CI guard `scripts/secret-material-guard.mjs` fails the build if tracked files contain key material again.
- The key material is still in history. A search of all refs finds PEM private-key blocks and the key file names in these commits: `beaab862` (added 2026-08-01), `71bf6f98`, `9f5c22b6`, `c41d76fe`, `460679ea`.
- The public-key fingerprint, as recorded in the evidence matrix, is `SHA256:U67CWB5MlHYWsJRdyYfnnvZWIRAQjFHYt0q39psCw0g`. Match on this value. Do not paste private key material anywhere.
- No workflow uses the key. `.github/workflows/deploy.yml` deploys by SSH with the steps in `deploy/VPS-RUNBOOK.md`. The sandbox cannot reach the VPS, so every step below is for the operator.

## Why rotation, not rewrite

GitHub's guidance: revoke or rotate a leaked secret first. Once it cannot be used, rewriting history "may not be warranted". A rewrite changes every SHA after the leak, breaks open PR diffs, strips signatures, forces every clone to re-clone, and does not remove copies in forks, caches or CI logs. Source: [GitHub Docs, Removing sensitive data from a repository](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository).

## Operator steps

1. **Freeze the exposure window.** On the VPS, find the public key with the fingerprint above in `~/.ssh/authorized_keys` of each deploy user. Note the account and the line number. Do not delete it yet.
2. **Review use while exposed.** From 2026-08-01 to now, read the SSH auth log (`journalctl -u ssh` or `/var/log/auth.log`) for `Accepted publickey` lines that match the fingerprint. Record every source IP, user and time. Any login from an address you do not recognise is an incident: escalate before continuing.
3. **Issue a new key.** Generate a new Ed25519 pair on a trusted workstation. Keep the private key only in the GitHub Actions secret or your secrets manager. Never commit it.
4. **Install the new key with limits.** Add the new public key to the deploy user's `authorized_keys`, with `from="<GitHub Actions egress or your bastion>"` and, if deploys run one command, `command="..."` or `restrict`.
5. **Test the new key** with one deploy dry run before removing the old key.
6. **Revoke the old key.** Remove the old line from every `authorized_keys`. Then test the old key once from a trusted machine: it must be rejected. If it still works, the leak is open.
7. **Check other places** the old key may have been copied: other VPS users, backup hosts, CI secrets named like `SSH_*`, and developer laptops.
8. **Record** the date, the new fingerprint (public), the number of log lines reviewed, and the result in the evidence matrix row P0-01. Set the status to CLOSED only when steps 2 and 6 are both done.

## Prevention (already in place, plus one operator setting)

- Done: `scripts/secret-material-guard.mjs` runs first in CI and fails on tracked key blocks, key file names and live-format tokens.
- Operator setting: enable GitHub secret scanning and push protection for the repository. Repository admins set this; the sandbox cannot.

## Decisions still open

- History rewrite: not authorised. If you choose it later, it needs a separate approval, a freeze on pushes and PRs, and a re-clone notice for everyone who has the repository.
