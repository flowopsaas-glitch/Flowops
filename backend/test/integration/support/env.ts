import type { Client } from 'pg';

/**
 * Environment handling for the database-backed integration suite.
 *
 * These tests TRUNCATE tables between cases, so they must never be pointed at
 * anything but a disposable database. The guard below is deliberately the same
 * shape as `scripts/ephemeral-db.mjs`: an explicit opt-in plus a name/host
 * check, so a copied shell or a stray `.env` cannot aim the suite at
 * production.
 */

export const ALLOWED_DB_SUFFIXES = ['_test', '_ci', '_ephemeral', '_shadow'];
/** Databases every cluster has. They hold no application data, so they never count against the cluster guard. */
const MAINTENANCE_DATABASES = ['postgres'];
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];

/**
 * Reduce a host (and optional port) to its name: `localhost:5432` → `localhost`,
 * `[::1]:5432` → `::1`, `/var/run/postgresql` → itself, bare IPv6 untouched.
 *
 * Without this, a perfectly ordinary CI URL —
 * `postgresql://user:pass@localhost:5432/flowops_test` — was refused as
 * "non-local host localhost:5432", failing every test in the suite.
 */
function hostName(host: string): string {
  if (host.startsWith('/')) return host; // unix socket directory
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(1, end);
  }
  const first = host.indexOf(':');
  const last = host.lastIndexOf(':');
  if (first !== -1 && first === last) return host.slice(0, last); // name:port
  return host; // bare IPv6 literal or plain name
}

export function resolveIntegrationDatabaseUrl(): string {
  const url = process.env.INTEGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'The integration suite needs a database. Set INTEGRATION_DATABASE_URL (or DATABASE_URL) ' +
        'to a disposable PostgreSQL, e.g. postgresql://user:pass@localhost:5432/flowops_test',
    );
  }

  // Parse by hand: `new URL()` rejects the unix-socket form
  // (`postgresql://user@/db?host=/dir`) local PostgreSQL uses.
  const match =
    /^postgres(?:ql)?:\/\/(?<userinfo>[^@]*)@?(?<hostport>[^/?]*)\/(?<db>[^?]*)(?:\?(?<query>.*))?$/.exec(
      url,
    );
  if (!match?.groups) {
    throw new Error('INTEGRATION_DATABASE_URL is not a valid postgres connection string.');
  }

  const query = new URLSearchParams(match.groups.query ?? '');
  const dbName = decodeURIComponent(match.groups.db || '');
  const host = hostName(query.get('host') || match.groups.hostport || '');
  const isLocal =
    host === '' ||
    LOCAL_HOSTS.includes(host) ||
    host.startsWith('/') ||
    host.endsWith('.local');

  if (!ALLOWED_DB_SUFFIXES.some((suffix) => dbName.endsWith(suffix))) {
    throw new Error(
      `Refusing to run the integration suite against database "${dbName}": the name must end in ` +
        `one of ${ALLOWED_DB_SUFFIXES.join(', ')} so it is unmistakably disposable.`,
    );
  }
  if (!isLocal) {
    throw new Error(
      `Refusing to run the integration suite against non-local host "${host}".`,
    );
  }

  return url;
}

/** True when the suite is explicitly allowed to wipe the target database. */
export function integrationTruncateEnabled(): boolean {
  return process.env.INTEGRATION_ALLOW_TRUNCATE !== 'false';
}

/**
 * Names in `names` that are neither maintenance databases nor disposable.
 * Pure, so the rule can be tested without a database.
 */
export function nonDisposableDatabases(names: readonly string[]): string[] {
  return names.filter(
    (n) => !MAINTENANCE_DATABASES.includes(n) && !ALLOWED_DB_SUFFIXES.some((s) => n.endsWith(s)),
  );
}

/**
 * Refuse to run when the cluster also holds a database that is not disposable.
 *
 * The database-name guard above checks only the database the suite connects
 * to. Roles are cluster-wide. The RLS role suite sets the password of
 * `flowops_app` and changes the attributes of `flowops_app` and
 * `flowops_platform`, and those changes reach every database on the cluster,
 * including a production database that shares it. So this check runs before
 * any role change, and the suite stops unless every user database here is
 * disposable.
 */
export async function assertDisposableCluster(client: Pick<Client, 'query'>): Promise<void> {
  const r = await client.query<{ datname: string }>(
    'SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname',
  );
  const foreign = nonDisposableDatabases(r.rows.map((row) => row.datname));
  if (foreign.length > 0) {
    throw new Error(
      `Refusing to set up the RLS role suite: this PostgreSQL cluster also holds non-disposable ` +
        `database(s) ${foreign.map((n) => `"${n}"`).join(', ')}. The suite changes cluster-wide roles ` +
        `(flowops_app, flowops_platform), which would affect those databases too. Run it on a cluster ` +
        `that holds only disposable databases (names ending in ${ALLOWED_DB_SUFFIXES.join(', ')}).`,
    );
  }
}
