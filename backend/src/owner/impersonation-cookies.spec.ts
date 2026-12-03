/**
 * Impersonation over cookies.
 *
 * The privilege boundary is the point of these tests. An impersonation flow has
 * two identities in flight at once, and every bug in it is an escalation:
 *
 *  - a tenant token that can restore an owner session;
 *  - an owner token left in a place JavaScript can read;
 *  - a tenant session that survives the exit;
 *  - a refresh token that stays valid after it has been used to restore.
 *
 * NOTE ON THE RESTORE CREDENTIAL
 * ------------------------------
 * The first design parked the owner's access token in a third cookie and
 * re-verified the JWT on exit. That was replaced: the credential is now the
 * owner's REFRESH token, which lives in a row (so it can be revoked), is already
 * rotated on every use, and needs no extra cookie to carry it. The tests below
 * assert the properties that mattered under the old design — revalidation,
 * revocation, no escalation — against the one that ships.
 */

import { UnauthorizedException } from '@nestjs/common';
import { OwnerService } from './owner.service';
import {
  ACCESS_COOKIE,
  OWNER_ACCESS_COOKIE,
  OWNER_REFRESH_COOKIE,
} from '../auth/cookies/auth-cookie.policy';

function fakeRes() {
  const cookies: Array<{ name: string; value: string; options: any }> = [];
  const cleared: Array<{ name: string; path?: string }> = [];
  const res: any = {
    cookie: (name: string, value: string, options: any) => {
      cookies.push({ name, value, options });
      return res;
    },
    clearCookie: (name: string, pathOrOptions: any) => {
      cleared.push({ name, path: pathOrOptions?.path });
      return res;
    },
  };
  return { res, cookies, cleared };
}

const FUTURE = new Date(Date.now() + 86_400_000);
const PAST = new Date(Date.now() - 1_000);

function buildService(over: {
  stored?: any;
  owner?: any;
} = {}) {
  const created: any[] = [];
  const deleted: string[] = [];
  const svc: any = Object.create(OwnerService.prototype);
  svc.jwt = { sign: () => 'fresh-owner-token' };
  svc.config = { get: (k: string) => (k === 'JWT_SECRET' ? 'secret' : undefined) };
  svc.platformPrisma = {
    ownerRefreshToken: {
      findUnique: async () =>
        over.stored === undefined
          ? {
              id: 'rt-1',
              token: 'rt-presented',
              expiresAt: FUTURE,
              owner: { id: 'owner-1', email: 'o@x.y', name: 'O' },
            }
          : over.stored,
      delete: async (args: any) => {
        deleted.push(args.where.id);
        return {};
      },
      create: async (args: any) => {
        created.push(args.data);
        return args.data;
      },
    },
  };
  svc.audit = { record: async () => undefined };
  return { svc, created, deleted };
}

describe('restoreOwnerSession', () => {
  it('rejects a missing refresh token', async () => {
    const { svc } = buildService();
    await expect(svc.restoreOwnerSession(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a token that is not in the database', async () => {
    // An unknown token is a forged or already-revoked one. Deleted rows are how
    // revocation is expressed here, so "not found" must mean "no session".
    const { svc } = buildService({ stored: null });
    await expect(svc.restoreOwnerSession('forged')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects an expired refresh token', async () => {
    const { svc } = buildService({
      stored: {
        id: 'rt-1',
        expiresAt: PAST,
        owner: { id: 'owner-1', email: 'o@x.y', name: 'O' },
      },
    });
    await expect(svc.restoreOwnerSession('stale')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a row whose owner no longer exists', async () => {
    const { svc } = buildService({ stored: { id: 'rt-1', expiresAt: FUTURE, owner: null } });
    await expect(svc.restoreOwnerSession('orphan')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('CONSUMES the presented refresh token, so it cannot be replayed', async () => {
    // Reuse of a consumed refresh token is the signal that something is wrong.
    // The exit path must not be the one place that leaves one valid.
    const { svc, deleted } = buildService();
    await svc.restoreOwnerSession('rt-presented');
    expect(deleted).toEqual(['rt-1']);
  });

  it('issues a fresh access AND a rotated refresh token', async () => {
    const { svc, created } = buildService();
    const session = await svc.restoreOwnerSession('rt-presented');

    expect(session.access_token).toBe('fresh-owner-token');
    expect(session.refresh_token).toBeTruthy();
    // Not the one presented: that row was just deleted, so returning it would
    // hand back a dead credential and the restored session would fail at its
    // first refresh.
    expect(session.refresh_token).not.toBe('rt-presented');
    expect(session.user.role).toBe('OWNER');
    expect(created).toHaveLength(1);
    expect(created[0].ownerId).toBe('owner-1');
  });

  it('records the exit in the audit log', async () => {
    const { svc } = buildService();
    const recorded: any[] = [];
    svc.audit = { record: async (r: any) => recorded.push(r) };
    await svc.restoreOwnerSession('rt-presented');
    expect(recorded[0].action).toBe('tenant.impersonation.exit');
  });
});

describe('impersonate endpoint cookie behaviour', () => {
  function buildController(mode: string | undefined) {
    const { res, cookies, cleared } = fakeRes();
    const impersonateResult = {
      access_token: 'tenant-token',
      expiresInMinutes: 15,
      tenant: { id: 't1', name: 'Acme' },
      impersonatedUser: { id: 'u1', email: 'a@b.c', role: 'ADMIN' },
    };
    const svc: any = { impersonate: async () => impersonateResult };
    const { OwnerController } = require('./owner.controller');
    const controller: any = Object.create(OwnerController.prototype);
    Object.assign(controller, {
      svc,
      config: {
        get: (k: string) =>
          k === 'AUTH_COOKIE_MODE' ? mode : k === 'NODE_ENV' ? 'production' : undefined,
      },
      env: OwnerController.prototype.env,
      cookieModeOn: OwnerController.prototype.cookieModeOn,
    });
    return { controller, res, cookies, cleared };
  }

  it('returns the token and sets no cookies when cookies are off', async () => {
    const { controller, res, cookies } = buildController('off');
    const out: any = await controller.impersonate(
      't1',
      { id: 'owner-1' },
      { headers: { authorization: 'Bearer owner-token' }, cookies: {} },
      res,
    );
    expect(out.access_token).toBe('tenant-token');
    expect(cookies).toHaveLength(0);
  });

  it('installs the tenant session cookie and hides the token from the body', async () => {
    const { controller, res, cookies } = buildController('on');
    const out: any = await controller.impersonate(
      't1',
      { id: 'owner-1' },
      { headers: { authorization: 'Bearer owner-token' }, cookies: {} },
      res,
    );

    const access = cookies.find((c) => c.name === ACCESS_COOKIE);
    expect(access!.value).toBe('tenant-token');
    expect(access!.options.httpOnly).toBe(true);

    expect(out.access_token).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('tenant-token');
    expect(JSON.stringify(out)).not.toContain('owner-token');
  });

  it('does not put the owner token in the tenant cookie', async () => {
    const { controller, res, cookies } = buildController('on');
    await controller.impersonate(
      't1',
      {},
      { headers: { authorization: 'Bearer owner-token' }, cookies: {} },
      res,
    );
    expect(cookies.find((c) => c.name === ACCESS_COOKIE)!.value).not.toBe('owner-token');
  });

  it('LEAVES the owner cookies in place — they are the restore state', async () => {
    // Clearing them would log the operator out of their own account the moment
    // they viewed a tenant, and would leave the exit endpoint nothing to restore
    // from.
    const { controller, res, cleared, cookies } = buildController('on');
    await controller.impersonate(
      't1',
      {},
      { headers: { authorization: 'Bearer o' }, cookies: {} },
      res,
    );
    const clearedNames = cleared.map((c) => c.name);
    expect(clearedNames).toContain(ACCESS_COOKIE);
    expect(clearedNames).not.toContain(OWNER_ACCESS_COOKIE);
    expect(clearedNames).not.toContain(OWNER_REFRESH_COOKIE);
    expect(cookies.find((c) => c.name === OWNER_ACCESS_COOKIE)).toBeUndefined();
  });
});

describe('exit-impersonation endpoint', () => {
  function buildExit(mode: string | undefined, restore?: () => Promise<any>) {
    const { res, cookies, cleared } = fakeRes();
    const { OwnerController } = require('./owner.controller');
    const controller: any = Object.create(OwnerController.prototype);
    const restoreSpy = restore ?? (async () => ({
      access_token: 'restored-owner',
      refresh_token: 'restored-refresh',
      user: { id: 'owner-1', role: 'OWNER' },
    }));
    Object.assign(controller, {
      svc: { restoreOwnerSession: jest.fn(restoreSpy) },
      config: {
        get: (k: string) =>
          k === 'AUTH_COOKIE_MODE' ? mode : k === 'NODE_ENV' ? 'production' : undefined,
      },
      env: OwnerController.prototype.env,
      cookieModeOn: OwnerController.prototype.cookieModeOn,
    });
    return { controller, res, cookies, cleared };
  }

  it('does nothing when cookies are off', async () => {
    const { controller, res } = buildExit('off');
    const out: any = await controller.exitImpersonation({ cookies: {} }, res);
    expect(out.restored).toBe(false);
  });

  it('restores from the OWNER REFRESH cookie', async () => {
    const { controller, res } = buildExit('on');
    await controller.exitImpersonation({ cookies: { [OWNER_REFRESH_COOKIE]: 'owner-rt' } }, res);
    expect(controller.svc.restoreOwnerSession).toHaveBeenCalledWith('owner-rt');
  });

  it('ignores the tenant refresh cookie', async () => {
    // A tenant session must never be able to drive the owner restore.
    const { controller, res } = buildExit('on');
    await controller.exitImpersonation({ cookies: { flowops_rt: 'tenant-rt' } }, res);
    expect(controller.svc.restoreOwnerSession).toHaveBeenCalledWith(undefined);
  });

  it('replaces the tenant cookies with the restored owner session', async () => {
    const { controller, res, cookies, cleared } = buildExit('on');
    const out: any = await controller.exitImpersonation(
      { cookies: { [OWNER_REFRESH_COOKIE]: 'owner-rt' } },
      res,
    );
    expect(out.restored).toBe(true);
    expect(cookies.find((c) => c.name === ACCESS_COOKIE)!.value).toBe('restored-owner');
    expect(cleared.map((c) => c.name)).toContain(ACCESS_COOKIE);
  });

  it('never returns a token in the body', async () => {
    const { controller, res } = buildExit('on');
    const out: any = await controller.exitImpersonation({ cookies: {} }, res);
    expect(out.access_token).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('restored-owner');
  });

  it('propagates a rejected restore rather than installing a half-session', async () => {
    const { controller, res, cookies } = buildExit('on', async () => {
      throw new UnauthorizedException('expired');
    });
    await expect(
      controller.exitImpersonation({ cookies: { [OWNER_REFRESH_COOKIE]: 'x' } }, res),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    // And nothing was written: a failed restore must not leave the browser with
    // a tenant cookie cleared and no owner session.
    expect(cookies.find((c) => c.name === ACCESS_COOKIE)).toBeUndefined();
  });
});
