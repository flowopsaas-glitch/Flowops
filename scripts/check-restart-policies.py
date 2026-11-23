#!/usr/bin/env python3
"""
Print every service in the MERGED compose model that declares no restart policy.

WHY THIS EXISTS
---------------
Docker's default restart policy is `no`. A service that omits `restart:` is
started by `compose up` and then NOT restored when the host reboots.

On 2026-11-23 jaeger, otel-collector and prometheus declared no policy at all,
while every service in docker-compose.yml and the vps overlay declared `always`
or `unless-stopped`. Docker is enabled at boot (`systemctl enable docker` in
deploy/setup-vps.sh), so a reboot would have restored the application and
silently left the whole observability stack dead — with no error, because a
container that never started cannot log a failure. The stack had been up for
weeks, so the containers were merely old rather than restarted, and nothing
asserted this.

WHY MERGE
---------
The files cannot be judged independently. docker-compose.otel.yml contains an
`api:` block that overrides a single key and inherits `restart: always` from
docker-compose.yml. Reading that file alone reports a missing policy for a
container that has one — a false failure, which teaches people to ignore the
check. Same for top-level `volumes:` / `networks:` keys, which are not
containers at all.

WHY NOT `docker compose config`
-------------------------------
CI runners have no Docker daemon, and this must run there. A check that only
works on a host with a daemon is a check that does not run where it matters.

The parser below understands exactly the subset these files use: two-space
service keys under `services:`, a `restart:` key at four-space indent, and
YAML comments. It does not attempt to be a YAML implementation.
"""
import re
import sys

FILES = [
    "docker-compose.yml",
    "deploy/docker-compose.vps.yml",
    "docker-compose.otel.yml",
]


def services_with_restart(path):
    """Return {service: restart_value_or_None} for one file."""
    out = {}
    in_services = False
    current = None
    try:
        lines = open(path, encoding="utf-8").read().split("\n")
    except OSError as exc:
        print(f"cannot read {path}: {exc}", file=sys.stderr)
        raise SystemExit(2)

    for raw in lines:
        line = raw.split(" #")[0].rstrip() if " #" in raw else raw.rstrip()
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        # A top-level key starts at column 0 and ends the services block.
        if re.match(r"^[A-Za-z]", line):
            in_services = line.strip() == "services:"
            current = None
            continue
        if not in_services:
            continue
        # Service names sit at exactly two spaces.
        m = re.match(r"^  ([A-Za-z0-9_.-]+):\s*$", line)
        if m:
            current = m.group(1)
            out.setdefault(current, None)
            continue
        if current:
            m = re.match(r"^    restart:\s*(\S+)\s*$", line)
            if m:
                out[current] = m.group(1).strip("\"'")
    return out


def main():
    merged = {}
    for path in FILES:
        for name, restart in services_with_restart(path).items():
            # Later files override earlier ones, key by key — Compose's rule.
            merged.setdefault(name, None)
            if restart is not None:
                merged[name] = restart
    missing = [n for n, r in merged.items() if not r]
    if missing:
        sys.stdout.write(" ".join(missing))
    return 0


if __name__ == "__main__":
    sys.exit(main())
