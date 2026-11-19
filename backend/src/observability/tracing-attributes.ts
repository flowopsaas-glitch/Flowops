/**
 * Resource attribute keys.
 *
 * `@opentelemetry/semantic-conventions` v1.45 dropped
 * `ATTR_DEPLOYMENT_ENVIRONMENT` in favour of the dotted
 * `deployment.environment.name`. Hard-coding the three keys here keeps the
 * call site readable and makes the rename a one-line change instead of a
 * scavenger hunt across the tracing layer.
 */
export const ATTR_SERVICE_NAME = 'service.name';
export const ATTR_SERVICE_VERSION = 'service.version';
export const ATTR_DEPLOYMENT_ENVIRONMENT = 'deployment.environment.name';
