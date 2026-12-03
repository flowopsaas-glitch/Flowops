/**
 * Impersonation over cookies.
 *
 * The privilege boundary is the point of these tests. An impersonation flow has
 * two identities in flight at once, and every bug in it is an escalation:
 *
 *  - a tenant token that can restore an owner session;
 *  - an owner token left in a place JavaScript can read;
 *  - a tenant session that survives the exit.
 */

import { UnauthorizedException } from '@nestjs/common';
import { OwnerService } from './owner.service';
import {
  ACCESS_COOKIE,
  IMPERSONATION_BACKUP_COOKIE,
  OWNER_ACCESS_COOKIE,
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

function buildService(over: {
  verifyResult?: any;
  verifyThrows?: boolean;
  owner?: any;
} = {}) {
  const created: any[] = [];
  const svc: any = Object.create(OwnerService.prototype);
  svc.jwt = {
    verify: () => {
      if (over.verifyThrows) throw new Error('jwt expired');
      return over.verifyResult ?? { sub: 'owner-1', type: 'owner' };
    },
    sign: () => 'fresh-owner-token',
  };
  svc.config = { get: (k: string) => (k === 'JWT_SECRET' ? 'secret' : undefined) };
  // `platform` is a private getter over `platformPrisma ?? prisma`, so the
  // double has to be installed behind it rather than replacing it.
  svc.platformPrisma = {
    ownerUser: {
      findUnique: async () => (over.owner === undefined ? { id: 'owner-1', email: 'o@x.y', name: 'O' } : over.owner),
    },
    ownerRefreshToken: {
      create: async (args: any) => {
        created.push(args.data);
        return args.data;
      },
    },
  };
  svc.audit = { record: async () => undefined };
  return { svc, created };
}

describe('restoreOwnerSession', () => {
  it('rejects a missing backup cookie', async () => {
    const { svc } = buildService();
    await expect(svc.restoreOwnerSession(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects an expired or forged cookie', async () => {
    const { svc } = buildService({ verifyThrows: true });
    await expect(svc.restoreOwnerSession('bad')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a TENANT token — restoring it would be a privilege escalation', async () => {
    // The single most important assertion in this file. A tenant JWT is a valid
    // JWT; only the `type` claim separates the two identities.
    const { svc } = buildService({ verifyResult: { sub: 'user-1', type: 'tenant' } });
    await expect(svc.restoreOwnerSession('tenant-token')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects an owner that no longer exists', async () => {
    const { svc } = buildService({ owner: null });
    await expect(svc.restoreOwnerSession('tok')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('issues a fresh access AND refresh token', async () => {
    // Fresh, not the parked one: the parked owner token may be seconds from
    // expiry, and handing it back turns "exit impersonation" into a logout.
    const { svc, created } = buildService();
    const session = await svc.restoreOwnerSession('tok');

    expect(session.access_token).toBe('fresh-owner-token');
    expect(session.refresh_token).toBeTruthy();
    expect(session.refresh_token).not.toBe('tok');
    expect(session.user.role).toBe('OWNER');
    expect(created).toHaveLength(1);
    expect(created[0].ownerId).toBe('owner-1');
  });

  it('records the exit in the audit log', async () => {
    const { svc } = buildService();
    const recorded: any[] = [];
    svc.audit = { record: async (r: any) => recorded.push(r) };
    await svc.restoreOwnerSession('tok');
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
    // Pull in the real controller so the wiring is exercised, not a copy of it.
    const { OwnerController } = require('./owner.controller');
    const controller: any = Object.create(OwnerController.prototype);
    Object.assign(controller, {
      svc,
      config: { get: (k: string) => (k === 'AUTH_COOKIE_MODE' ? mode : k === 'NODE_ENV' ? 'production' : undefined) },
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

  it('parks the owner token in an HttpOnly cookie and hides it from the body', async () => {
    const { controller, res, cookies } = buildController('on');
    const out: any = await controller.impersonate(
      't1',
      { id: 'owner-1' },
      { headers: { authorization: 'Bearer owner-token' }, cookies: {} },
      res,
    );

    const backup = cookies.find((c) => c.name === IMPERSONATION_BACKUP_COOKIE);
    expect(backup).toBeDefined();
    expect(backup!.value).toBe('owner-token');
    // A JS-readable owner token would be a worse exposure than the one this
    // feature removes.
    expect(backup!.options.httpOnly).toBe(true);
    expect(backup!.options.path).toBe('/api/v1/owner');
    expect(backup!.options.sameSite).toBe('strict');

    // The tenant token goes into the session cookie, not the body.
    expect(cookies.find((c) => c.name === ACCESS_COOKIE)!.value).toBe('tenant-token');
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
    // And the owner cookie is left alone — the owner session must survive.
    expect(cookies.find((c) => c.name === OWNER_ACCESS_COOKIE)).toBeUndefined();
  });

  it('falls back to the owner cookie in dual mode', async () => {
    const { controller, res, cookies } = buildController('dual');
    await controller.impersonate('t1', {}, { headers: {}, cookies: { flowops_owner_at: 'owner-cookie-token' } }, res);
    expect(cookies.find((c) => c.name === IMPERSONATION_BACKUP_COOKIE)!.value).toBe(
      'owner-cookie-token',
    );
  });

  it('clears the previous tenant session before installing the new one', async () => {
    // A stale tenant cookie from a previous impersonation must not be presented
    // alongside the new one.
    const { controller, res, cleared } = buildController('on');
    await controller.impersonate(
      't1',
      {},
      { headers: { authorization: 'Bearer o' }, cookies: {} },
      res,
    );
    const clearedNames = cleared.map((c) => c.name);
    expect(clearedNames).toContain(ACCESS_COOKIE);
    // But NOT the owner cookies — clearing those would log the operator out of
    // their own account the moment they viewed a tenant.
    expect(clearedNames).not.toContain(OWNER_ACCESS_COOKIE);
  });
});

describe('exit-impersonation endpoint', () => {
  function buildExit(mode: string | undefined, restore?: () => Promise<any>) {
    const { res, cookies, cleared } = fakeRes();
    const { OwnerController } = require('./owner.controller');
    const controller: any = Object.create(OwnerController.prototype);
    Object.assign(controller, {
      svc: {
        restoreOwnerSession:
          restore ??
          (async () => ({
            access_token: 'restored-owner',
            refresh_token: 'restored-refresh',
            user: { id: 'owner-1', role: 'OWNER' },
          })),
      },
      config: { get: (k: string) => (k === 'AUTH_COOKIE_MODE' ? mode : k === 'NODE_ENV' ? 'production' : undefined) },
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

  it('restores the owner session and replaces the tenant cookies', async () => {
    const { controller, res, cookies, cleared } = buildExit('on');
    const out: any = await controller.exitImpersonation(
      { cookies: { [IMPERSONATION_BACKUP_COOKIE]: 'backup' } },
      res,
    );
    expect(out.restored).toBe(true);
    expect(cookies.find((c) => c.name === ACCESS_COOKIE)!.value).toBe('restored-owner');
    // Both halves of the impersonation are torn down.
    expect(cleared.map((c) => c.name)).toEqual(
      expect.arrayContaining([ACCESS_COOKIE, IMPERSONATION_BACKUP_COOKIE]),
    );
  });

  it('never returns the token in the body', async () => {
    const { controller, res } = buildExit('on');
    const out: any = await controller.exitImpersonation({ cookies: {} }, res);
    expect(out.access_token).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('restored-owner');
  });

  it('propagates a rejected backup rather than restoring a half-session', async () => {
    const { controller, res } = buildExit('on', async () => {
      throw new UnauthorizedException('expired');
    });
    await expect(controller.exitImpersonation({ cookies: {} }, res)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});
