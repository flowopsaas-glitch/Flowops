/**
 * OpenTelemetry collector configuration — structural guard.
 *
 * WHY THIS EXISTS
 *
 * `otel-collector-config.yaml` referenced the `jaeger` exporter, which the
 * collector distribution REMOVED (deprecated in v0.85, dropped afterwards).
 * With `image: otel/opentelemetry-collector:latest`, the container started,
 * read a pipeline naming a component that does not exist, and exited. The API
 * had no way to know: it exported spans to a socket that was not listening and
 * every one was dropped. That is the second bug of this shape in this repo —
 * the first was `prometheus-config.yaml` scraping an endpoint that never
 * existed, so `up` was permanently 0 and the alerting signal was meaningless.
 *
 * Both share a property worth guarding: the failure is entirely inside a
 * configuration file that no test reads. So this reads it.
 *
 * WHAT IT CHECKS
 *
 *   1. the file parses as YAML,
 *   2. every component named in a pipeline is defined in the same file —
 *      the exact error the collector reports as
 *      "references receiver/processor/exporter which is not configured",
 *   3. no pipeline references a component that has been REMOVED from the
 *      distribution, with the replacement named in the failure,
 *   4. the traces pipeline has at least one exporter, so spans go somewhere,
 *   5. the OTLP receiver accepts HTTP, because that is what the API sends.
 *
 * Run: node --test scripts/otel-config.test.mjs  (part of release:safety:test)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG_PATH = join(ROOT, 'otel-collector-config.yaml');

/**
 * Components removed from the collector distribution, with what to use instead.
 *
 * A name is only listed here once it is genuinely gone from the image this repo
 * runs; adding a live component would fail a working pipeline.
 */
const REMOVED_COMPONENTS = {
  jaeger: 'use the `otlp` exporter against Jaeger’s OTLP receiver (COLLECTOR_OTLP_ENABLED=true)',
  jaeger_grpc: 'use the `otlp` exporter against Jaeger’s OTLP receiver',
  'jaeger-remote-sampling': 'Jaeger remote sampling was removed; sample in the SDK instead',
};

function loadConfig() {
  assert.ok(existsSync(CONFIG_PATH), 'otel-collector-config.yaml is missing from the repo root');
  return yaml.load(readFileSync(CONFIG_PATH, 'utf8'));
}

test('the collector configuration parses', () => {
  const config = loadConfig();
  assert.equal(typeof config, 'object');
  assert.ok(config.service?.pipelines, 'service.pipelines must exist or the collector has no work');
});

test('every component named in a pipeline is defined', () => {
  const config = loadConfig();
  const problems = [];

  for (const [name, pipeline] of Object.entries(config.service.pipelines)) {
    for (const kind of ['receivers', 'processors', 'exporters']) {
      const defined = config[kind] ?? {};
      for (const ref of pipeline[kind] ?? []) {
        if (!(ref in defined)) problems.push(`${name}.${kind} references "${ref}", which is not defined`);
      }
    }
  }

  assert.deepEqual(problems, [], problems.join('\n'));
});

test('no pipeline references a component the distribution removed', () => {
  const config = loadConfig();
  const problems = [];

  for (const [name, pipeline] of Object.entries(config.service.pipelines)) {
    for (const kind of ['receivers', 'processors', 'exporters']) {
      for (const ref of pipeline[kind] ?? []) {
        if (ref in REMOVED_COMPONENTS) {
          problems.push(`${name}.${kind} uses removed component "${ref}" — ${REMOVED_COMPONENTS[ref]}`);
        }
      }
    }
  }

  // Also catch a stale definition left behind in the config, which reads as
  // configuration but can never be loaded.
  for (const kind of ['receivers', 'processors', 'exporters']) {
    for (const defined of Object.keys(config[kind] ?? {})) {
      if (defined in REMOVED_COMPONENTS) {
        problems.push(
          `${kind}.${defined} is a removed component still defined in the config — ${REMOVED_COMPONENTS[defined]}`,
        );
      }
    }
  }

  assert.deepEqual(problems, [], problems.join('\n'));
});

test('the traces pipeline exports spans somewhere', () => {
  const config = loadConfig();
  const traces = config.service.pipelines.traces;
  assert.ok(traces, 'there must be a traces pipeline, or the collector discards the API spans');
  assert.ok((traces.exporters ?? []).length > 0, 'the traces pipeline has no exporter');
  assert.ok((traces.receivers ?? []).includes('otlp'), 'the traces pipeline must receive OTLP');
});

test('the OTLP receiver accepts HTTP, which is what the API sends', () => {
  const config = loadConfig();
  const protocols = config.receivers?.otlp?.protocols ?? {};
  assert.ok(protocols.http, 'receivers.otlp.protocols.http is missing; the API exports OTLP/HTTP');
  assert.ok(protocols.grpc, 'receivers.otlp.protocols.grpc is missing');
});

test('the collector does not overwrite the service identity the API sends', () => {
  const config = loadConfig();
  // The old config inserted a hard-coded service.version, so every trace claimed
  // a version that had not been built for months.
  const attributes = config.processors?.attributes;
  assert.equal(attributes, undefined, 'do not stamp service.* attributes in the collector; the emitter owns them');
});
