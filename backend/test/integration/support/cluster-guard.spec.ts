import type { Client } from 'pg';
import { assertDisposableCluster, nonDisposableDatabases } from './env';

/**
 * The cluster guard decides whether the RLS role suite may change cluster-wide
 * roles. These tests run without a database. They pin the rule itself: which
 * names count as disposable, which are ignored, and what the refusal says.
 */

function fakeClient(names: string[]) {
  const query = jest.fn(async (_sql: string) => ({ rows: names.map((datname) => ({ datname })) }));
  return { query, client: { query } as unknown as Pick<Client, 'query'> };
}

describe('nonDisposableDatabases', () => {
  it('ignores the maintenance database and every disposable suffix', () => {
    expect(
      nonDisposableDatabases(['postgres', 'flowops_test', 'flowops_shadow_test', 'x_ci', 'y_ephemeral']),
    ).toEqual([]);
  });

  it('flags a database that is not disposable, even next to disposable ones', () => {
    expect(nonDisposableDatabases(['postgres', 'flowops', 'flowops_test'])).toEqual(['flowops']);
  });

  it('does not treat a name that only contains a suffix as disposable', () => {
    expect(nonDisposableDatabases(['flowops_test_backup'])).toEqual(['flowops_test_backup']);
  });
});

describe('assertDisposableCluster', () => {
  it('passes when every user database is disposable', async () => {
    const fake = fakeClient(['postgres', 'flowops_test', 'flowops_shadow_test']);
    await expect(assertDisposableCluster(fake.client)).resolves.toBeUndefined();
    // Templates are excluded in the query itself, not in JavaScript.
    expect(fake.query.mock.calls[0][0]).toContain('NOT datistemplate');
  });

  it('refuses, and names the non-disposable database, before any role change could run', async () => {
    const fake = fakeClient(['postgres', 'flowops', 'flowops_test']);
    await expect(assertDisposableCluster(fake.client)).rejects.toThrow(/Refusing to set up the RLS role suite/);
    await expect(assertDisposableCluster(fake.client)).rejects.toThrow(/"flowops"/);
  });
});
