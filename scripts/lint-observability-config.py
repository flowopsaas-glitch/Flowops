#!/usr/bin/env python3
"""Static checks for the observability configuration.

WHY THIS EXISTS

On 2026-11-20 the VPS brought the observability stack up for the first time and
two of its three services never started:

    flowops-prometheus     Exited (2)
      Error loading rule file patterns: /etc/prometheus/flowops-alerts.yml:
      136:15: group "flowops-queues", rule 3, "FlowOpsWebhookRetriesExhausted":
      could not parse expression: 1:92: parse error: ranges only allowed for
      vector selectors

    flowops-otel-collector Exited (1)
      cannot start pipelines: failed to start "prometheus" exporter:
      listen tcp 0.0.0.0:8888: bind: address already in use

Both files had been in the repository for weeks, reviewed by hand, and neither
had ever been parsed by the program that has to load it. Nothing in CI read them:
there is no promtool and no collector binary in the pipeline, and the compose
config step only proves the YAML composes.

So this script reads them the way the real programs would, for the class of
mistake that actually happened:

  * every rule expression is present and structurally sane, with a range
    selector only where the grammar allows one;
  * two components of the collector never claim the same port (the collector's
    own telemetry holds 8888 — that is the default, and an exporter asking for
    8888 kills the whole process);
  * every scrape target in prometheus-config.yaml names a port the target
    actually listens on;
  * every published observability port is bound to loopback.

It is deliberately structural, not a PromQL implementation: it catches the
mistakes a human makes in a config file, in under a second, with no images to
pull. `--self-test` runs the checker against known-bad fixtures so the checker
itself is not taken on faith.

Usage:
    python3 scripts/lint-observability-config.py
    python3 scripts/lint-observability-config.py --self-test
"""

from __future__ import annotations

import re
import sys
from pathlib import Path
from typing import Any, Callable

try:
    import yaml
except ImportError:  # pragma: no cover - CI installs pyyaml for the run-block linter
    print("lint-observability-config: pyyaml is required (python3 -m pip install pyyaml)")
    sys.exit(2)

ROOT = Path(__file__).resolve().parent.parent
ALERTS = ROOT / "flowops-alerts.yml"
PROM_CONFIG = ROOT / "prometheus-config.yaml"
OTEL_CONFIG = ROOT / "otel-collector-config.yaml"
OTEL_COMPOSE = ROOT / "docker-compose.otel.yml"
DRIVER = ROOT / "deploy" / "staging-rehearsal.sh"

# Prometheus's own rules take durations in these units.
DURATION = r"(?:\d+(?:ms|s|m|h|d|w|y))+"
RANGE = re.compile(r"\[" + DURATION + r"\]")

# The collector's internal telemetry server binds this unless the config moves
# it. An exporter that asks for the same port cannot start, and takes the whole
# process with it.
COLLECTOR_TELEMETRY_PORT = 8888


class Findings:
    def __init__(self) -> None:
        self.errors: list[str] = []

    def error(self, where: str, message: str) -> None:
        self.errors.append(f"{where}: {message}")

    def __bool__(self) -> bool:
        return bool(self.errors)


def load(path: Path, f: Findings) -> Any:
    try:
        return yaml.safe_load(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        f.error(str(path.relative_to(ROOT)), "file is missing")
    except yaml.YAMLError as exc:
        f.error(str(path.relative_to(ROOT)), f"does not parse as YAML: {exc}")
    return None


# ── PromQL, structurally ─────────────────────────────────────────────────────
def check_promql(expr: str, where: str, f: Findings) -> None:
    """The grammar rules a hand-written expression actually gets wrong."""
    if not expr.strip():
        f.error(where, "expression is empty")
        return

    masked = _mask_strings(expr)

    # 1. A range selector may only follow a vector selector: `foo{…}[5m]` yes,
    #    `(sum(foo))[5m]` and `increase(foo)[5m]` no. This is the exact error
    #    Prometheus reported on flowops-alerts.yml:136.
    for match in re.finditer(r"\[", masked):
        before = masked[: match.start()].rstrip()
        if not before:
            f.error(where, "range selector at the start of an expression")
            continue
        prev = before[-1]
        if prev in ")]":
            f.error(
                where,
                "range selector follows "
                f"'{prev}' — 'ranges only allowed for vector selectors'. "
                "Wrap the selector, not the function: `max_over_time(x[1h])`, not "
                "`max_over_time(max(x))[1h]`",
            )
        elif not (prev.isalnum() or prev in "_}"):
            f.error(where, f"range selector follows '{prev}'")

    # 2. Brackets and braces balance. A stray one is a parse error at load.
    for opener, closer in (("(", ")"), ("[", "]"), ("{", "}")):
        depth = 0
        for char in masked:
            if char == opener:
                depth += 1
            elif char == closer:
                depth -= 1
                if depth < 0:
                    f.error(where, f"unbalanced '{opener}{closer}'")
                    break
        if depth > 0:
            f.error(where, f"unclosed '{opener}'")

    # 3. A range selector with a non-duration inside it.
    for match in re.finditer(r"\[([^\]]*)\]", masked):
        if not re.fullmatch(DURATION, match.group(1).strip()):
            f.error(where, f"[{match.group(1)}] is not a duration")


def _mask_strings(expr: str) -> str:
    """Replace string literals with spaces so their contents are not parsed."""
    out = []
    in_string = False
    quote = ""
    for char in expr:
        if in_string:
            out.append(" ")
            if char == quote:
                in_string = False
            continue
        if char in "\"'":
            in_string = True
            quote = char
            out.append(" ")
            continue
        out.append(char)
    return "".join(out)


def check_alerts(doc: Any, f: Findings) -> None:
    if not isinstance(doc, dict) or "groups" not in doc:
        f.error(ALERTS.name, "no 'groups' key — Prometheus would load no rules")
        return

    seen: dict[str, str] = {}
    for group in doc.get("groups") or []:
        gname = group.get("name", "<unnamed group>")
        if not group.get("name"):
            f.error(ALERTS.name, "a group has no name")
        if not group.get("rules"):
            f.error(f"{ALERTS.name}:{gname}", "group has no rules")
        for rule in group.get("rules") or []:
            has_alert = "alert" in rule
            has_record = "record" in rule
            name = rule.get("alert") or rule.get("record") or "<unnamed>"
            where = f"{ALERTS.name}:{gname}:{name}"
            if has_alert == has_record:
                f.error(where, "exactly one of 'alert' or 'record' is required")
            if name in seen:
                f.error(where, f"duplicate name, also defined in {seen[name]}")
            else:
                seen[name] = gname
            if "expr" not in rule:
                f.error(where, "no 'expr'")
                continue
            check_promql(str(rule["expr"]), where, f)
            if has_alert:
                for_f = rule.get("for")
                if for_f is not None and not re.fullmatch(DURATION, str(for_f)):
                    f.error(where, f"'for: {for_f}' is not a duration")
                labels = rule.get("labels") or {}
                if not labels.get("severity"):
                    f.error(where, "alert has no severity label")
                if not (rule.get("annotations") or {}).get("summary"):
                    f.error(where, "alert has no annotations.summary")


# ── Listener bookkeeping ────────────────────────────────────────────────────
def _port_of(endpoint: str) -> str | None:
    match = re.search(r":(\d+)$", str(endpoint))
    return match.group(1) if match else None


def collector_listeners(doc: Any, f: Findings) -> dict[str, str]:
    """Every host:port the collector process will bind, with who binds it."""
    listeners: dict[str, str] = {}

    def add(endpoint: str, who: str) -> None:
        port = _port_of(endpoint)
        if port is None:
            f.error(OTEL_CONFIG.name, f"{who}: '{endpoint}' has no port")
            return
        if port in listeners:
            f.error(
                OTEL_CONFIG.name,
                f"port {port} is claimed twice: {listeners[port]} and {who}. "
                "Two components cannot bind one port; the second one takes the "
                "whole collector down at startup",
            )
            return
        listeners[port] = who

    for name, recv in (doc.get("receivers") or {}).items():
        protocols = (recv or {}).get("protocols") or {}
        for proto, cfg in protocols.items():
            endpoint = (cfg or {}).get("endpoint")
            if endpoint:
                add(endpoint, f"receiver {name}/{proto}")

    # Only the prometheus exporter opens a port. otlp/otlphttp/jaeger endpoints
    # are destinations the collector dials, not listeners — counting them would
    # invent a collision with the OTLP receiver on 4317 every time.
    for name, exp in (doc.get("exporters") or {}).items():
        if name == "prometheus" and isinstance(exp, dict) and exp.get("endpoint"):
            add(exp["endpoint"], f"exporter {name}")

    for name, ext in (doc.get("extensions") or {}).items():
        if isinstance(ext, dict) and ext.get("endpoint"):
            add(ext["endpoint"], f"extension {name}")

    # The internal telemetry server, unless the config moves it.
    telemetry = ((doc.get("service") or {}).get("telemetry") or {}).get("metrics") or {}
    metrics_level = telemetry.get("level")
    address = telemetry.get("address") or f"0.0.0.0:{COLLECTOR_TELEMETRY_PORT}"
    if metrics_level is None or str(metrics_level).lower() != "none":
        port = _port_of(address)
        if port is not None:
            if port in listeners:
                f.error(
                    OTEL_CONFIG.name,
                    f"port {port} is claimed twice: the collector's own telemetry "
                    f"({address}) and {listeners[port]}. The telemetry server binds "
                    "first and the other component then fails with "
                    "'bind: address already in use'",
                )
            else:
                listeners[port] = "service.telemetry.metrics"

    # Anything referenced by a pipeline must exist.
    service = doc.get("service") or {}
    for kind, used in (
        ("receivers", {n for p in (service.get("pipelines") or {}).values() for n in (p.get("receivers") or [])}),
        ("exporters", {n for p in (service.get("pipelines") or {}).values() for n in (p.get("exporters") or [])}),
        ("extensions", set(service.get("extensions") or [])),
    ):
        declared = set((doc.get(kind) or {}).keys())
        for name in sorted(used - declared):
            f.error(OTEL_CONFIG.name, f"pipeline references undeclared {kind[:-1]} '{name}'")

    return listeners


def check_prometheus_config(doc: Any, listeners: dict[str, str], f: Findings) -> None:
    if not isinstance(doc, dict):
        return

    jobs = set()
    for job in doc.get("scrape_configs") or []:
        name = job.get("job_name")
        where = f"{PROM_CONFIG.name}:{name or '<unnamed job>'}"
        if not name:
            f.error(PROM_CONFIG.name, "a scrape job has no job_name")
            continue
        if name in jobs:
            f.error(where, "duplicate job_name")
        jobs.add(name)
        for static in job.get("static_configs") or []:
            for target in static.get("targets") or []:
                if _port_of(target) is None:
                    f.error(where, f"target '{target}' has no port")
                    continue
                host, port = str(target).rsplit(":", 1)
                # A scrape target that names the collector must name a port the
                # collector actually listens on. This is the drift that made
                # `otel-collector:8888` point at telemetry instead of the
                # exporter.
                if host == "otel-collector" and port not in listeners:
                    f.error(
                        where,
                        f"target {target} is not a port the collector listens on "
                        f"(it binds {sorted(listeners, key=int)})",
                    )

    rules = doc.get("rule_files") or []
    if not rules:
        f.error(PROM_CONFIG.name, "no rule_files — the alert rules would never load")
    for entry in rules:
        candidate = ROOT / Path(str(entry)).name
        if not candidate.exists():
            f.error(PROM_CONFIG.name, f"rule_files entry '{entry}' has no file in the repo")


def check_compose(doc: Any, listeners: dict[str, str], f: Findings) -> None:
    if not isinstance(doc, dict):
        return
    services = doc.get("services") or {}
    collector = services.get("otel-collector") or {}
    published: dict[str, str] = {}

    for svc_name, svc in services.items():
        for mapping in (svc or {}).get("ports") or []:
            text = str(mapping)
            parts = text.split(":")
            if len(parts) < 2:
                continue
            host_ip, host_port, container_port = (
                parts if len(parts) == 3 else ("", parts[0], parts[1])
            )
            if host_port in published:
                f.error(
                    OTEL_COMPOSE.name,
                    f"host port {host_port} is published by {published[host_port]} and {svc_name}",
                )
            published[host_port] = svc_name
            # None of these endpoints has authentication; loopback or nothing.
            if host_ip not in ("127.0.0.1", "[::1]"):
                f.error(
                    OTEL_COMPOSE.name,
                    f"{svc_name} publishes {host_port} on '{host_ip or '0.0.0.0'}' — "
                    "an unauthenticated endpoint on a public interface",
                )

    for mapping in (collector or {}).get("ports") or []:
        parts = str(mapping).split(":")
        if len(parts) == 3 and parts[2] not in listeners:
            f.error(
                OTEL_COMPOSE.name,
                f"otel-collector publishes container port {parts[2]}, which the "
                f"collector never binds (it binds {sorted(listeners, key=int)})",
            )


# ── the run ─────────────────────────────────────────────────────────────────
VPS_DEPLOY = ROOT / "deploy" / "vps-deploy.sh"


def check_deploy_uses_overlay(text: str, where: str, f: Findings) -> None:
    """The deploy script must build/start the SAME compose model as production.

    On 2026-11-21 the host deploy ran without docker-compose.otel.yml, recreated
    the api container with OTEL_EXPORTER_OTLP_ENDPOINT empty (the base file
    defaults it to empty), and left the collector/prometheus/jaeger containers
    as "orphans" — so tracing switched off silently. The deploy still printed
    "no container publishes a port on 0.0.0.0" because the port check had been
    run against the narrower file set. The stack that was validated was not the
    stack that shipped, and §1.10 then failed 40 minutes later with an empty
    Jaeger, three steps away from the cause.

    Two properties, both cheap to check statically:
      1. the file set the deploy builds/starts includes the observability
         overlay;
      2. the port check receives the same file set (so the loopback bindings it
         is told to expect are in scope), rather than a hand-written pair.
    """
    overlay = "docker-compose.otel.yml"
    file_set = re.search(r"^COMPOSE_FILES=\(([^)]*)\)", text, re.MULTILINE)
    if not file_set:
        f.error(where, "no COMPOSE_FILES array — the deploy has more than one compose invocation, and they can drift")
        return
    if overlay not in file_set.group(1):
        f.error(where, f"the deploy never references {overlay} — the api it starts would have an empty OTEL endpoint")
    if "ALLOWED_LOOPBACK_SERVICES" not in text:
        f.error(where, "the port check is not told which services may bind loopback (ALLOWED_LOOPBACK_SERVICES)")
    if not re.search(r'"\$\{COMPOSE_FILES\[@\]\}"', text):
        f.error(where, "the port check does not consume the same compose file set the deploy uses")


def run() -> Findings:
    f = Findings()
    otel = load(OTEL_CONFIG, f)
    listeners = collector_listeners(otel, f) if isinstance(otel, dict) else {}
    check_alerts(load(ALERTS, f), f)
    check_prometheus_config(load(PROM_CONFIG, f), listeners, f)
    check_compose(load(OTEL_COMPOSE, f), listeners, f)
    try:
        check_deploy_uses_overlay(VPS_DEPLOY.read_text(encoding="utf-8"), str(VPS_DEPLOY.name), f)
    except OSError as exc:  # pragma: no cover
        f.error("vps-deploy.sh", f"cannot read it: {exc}")
    return f


# ── self-test ───────────────────────────────────────────────────────────────
_DEPLOY_GOOD = """
COMPOSE_FILES=(-f docker-compose.yml -f deploy/docker-compose.vps.yml -f docker-compose.otel.yml)
COMPOSE="${FLOWOPS_COMPOSE_CMD:-docker compose ${COMPOSE_FILES[*]}}"
OBS_SERVICES="prometheus,jaeger,otel-collector"
ALLOWED_LOOPBACK_SERVICES="$OBS_SERVICES" ./scripts/check-compose-ports.sh "${COMPOSE_FILES[@]}"
"""
_DEPLOY_NO_OVERLAY = _DEPLOY_GOOD.replace(" -f docker-compose.otel.yml", "")
_DEPLOY_LOOSE = _DEPLOY_GOOD.replace(
    'ALLOWED_LOOPBACK_SERVICES="$OBS_SERVICES" ./scripts/check-compose-ports.sh "${COMPOSE_FILES[@]}"',
    "./scripts/check-compose-ports.sh -f docker-compose.yml -f deploy/docker-compose.vps.yml",
)

SELF_TESTS: list[tuple[str, Callable[[Findings], None], bool]] = [
    (
        "a deploy that omits the observability overlay is rejected (the 2026-11-21 bug)",
        lambda f: check_deploy_uses_overlay(_DEPLOY_NO_OVERLAY, "self-test", f),
        True,
    ),
    (
        "a port check run on a narrower file set is rejected",
        lambda f: check_deploy_uses_overlay(_DEPLOY_LOOSE, "self-test", f),
        True,
    ),
    (
        "the deploy that includes the overlay and the same file set is accepted",
        lambda f: check_deploy_uses_overlay(_DEPLOY_GOOD, "self-test", f),
        False,
    ),
    (
        "range selector after a closing paren is rejected (the 2026-11-20 bug)",
        lambda f: check_promql(
            'increase(max by (state) (flowops_queue_depth{queue="w",state="EXHAUSTED"})[1h]) > 10',
            "self-test",
            f,
        ),
        True,
    ),
    (
        "range selector after a function call is rejected",
        lambda f: check_promql("rate(flowops_http_requests_total)[5m] > 1", "self-test", f),
        True,
    ),
    (
        "a range on a real selector is accepted",
        lambda f: check_promql(
            'max_over_time(flowops_queue_depth{queue="w",state="EXHAUSTED"}[1h]) > 10',
            "self-test",
            f,
        ),
        False,
    ),
    (
        "a histogram with a bucket range is accepted",
        lambda f: check_promql(
            "histogram_quantile(0.95, sum by (le) (rate(flowops_http_request_duration_seconds_bucket[5m]))) > 2",
            "self-test",
            f,
        ),
        False,
    ),
    (
        "a range with a label match containing a bracket is fine",
        lambda f: check_promql('rate(x{path=~"/a[0-9]"}[5m]) > 0', "self-test", f),
        False,
    ),
    (
        "an unbalanced paren is rejected",
        lambda f: check_promql("sum(rate(x[5m]) > 1", "self-test", f),
        True,
    ),
    (
        "the collector telemetry port colliding with an exporter is rejected",
        lambda f: collector_listeners(
            {
                "receivers": {"otlp": {"protocols": {"http": {"endpoint": "0.0.0.0:4318"}}}},
                "exporters": {"prometheus": {"endpoint": "0.0.0.0:8888"}},
                "service": {"pipelines": {"metrics": {"receivers": ["otlp"], "exporters": ["prometheus"]}}},
            },
            f,
        ),
        True,
    ),
    (
        "moving the exporter off 8888 is accepted",
        lambda f: collector_listeners(
            {
                "receivers": {"otlp": {"protocols": {"http": {"endpoint": "0.0.0.0:4318"}}}},
                "exporters": {"prometheus": {"endpoint": "0.0.0.0:8889"}},
                "service": {"pipelines": {"metrics": {"receivers": ["otlp"], "exporters": ["prometheus"]}}},
            },
            f,
        ),
        False,
    ),
]


def self_test() -> int:
    failures = 0
    for name, fn, should_fail in SELF_TESTS:
        f = Findings()
        fn(f)
        if bool(f) == should_fail:
            print(f"  PASS  {name}")
        else:
            failures += 1
            verdict = "found nothing" if should_fail else f"wrongly rejected: {f.errors}"
            print(f"  FAIL  {name} — {verdict}")
    print(f"\nself-test: {len(SELF_TESTS) - failures} passed, {failures} failed")
    return 1 if failures else 0


def main() -> int:
    if "--self-test" in sys.argv:
        return self_test()
    findings = run()
    if not findings:
        print("observability config: OK (rules parse, no port collisions, loopback only)")
        return 0
    for error in findings.errors:
        print(f"::error title=observability config::{error}")
        print(f"  {error}")
    print(f"\nobservability config: {len(findings.errors)} problem(s)")
    return 1


if __name__ == "__main__":
    sys.exit(main())
