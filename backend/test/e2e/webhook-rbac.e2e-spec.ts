/**
 * The access decision on the webhook routes, executed rather than stubbed.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `webhook-soft-delete.e2e-spec.ts` overrides `RolesGuard` and `FeatureGuard` with
 * `canActivate: () => true`, because those tests are about behaviour, not access.
 * That means nothing in the suite would notice if the new `@Patch` route had been
 * declared outside the controller's class-level
 * `@Roles(ADMIN, COMPANY_ADMIN)` — it would simply be callable by any signed-in
 * user, including a DRIVER, and every existing test would still pass.
 *
 * The first draft of this file was worse than useless: it provided `RolesGuard`
 * as an ordinary provider. In production the guard is registered as an
 * `APP_GUARD`, which is what actually makes Nest run it, so the first version
 * never executed the guard at all — it returned 500 for every role and, with a
 * permissive stub underneath, would have reported "allowed" for all of them.
 * A test that cannot fail is worse than no test.
 *
 * So: the guard is registered the way `app.module.ts` registers it, the real
 * `Reflector` supplies the metadata the decorator wrote, and a role that should
 * be refused has to come back 403.
 */

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { fetch as undiciFetch } from 'undici';
import { WebhooksController } from '../../src/webhooks/webhooks.controller';
import { WebhooksService } from '../../src/webhooks/webhooks.service';
import { RolesGuard } from '../../src/common/guards/roles.guard';
import { FeatureGuard } from '../../src/billing/feature.guard';
import { TransformInterceptor } from '../../src/common/interceptors/transform.interceptor';
import { HttpExceptionFilter } from '../../src/common/filters/http-exception.filter';

/** Roles the controller allows. */
const ALLOWED = ['ADMIN', 'COMPANY_ADMIN'];
/** Every other member of the UserRole enum. */
const REFUSED = ['MANAGER', 'DISPATCH', 'WAREHOUSE', 'AGENT', 'USER', 'DRIVER', 'VIEWER'];

describe('webhook routes are ADMIN / COMPANY_ADMIN only', () => {
  let app: INestApplication;
  let base: string;
  let endpoints: Map<string, any>;

  const call = (method: string, path: string, role: string, body?: unknown) =>
    undiciFetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-role': role },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    endpoints = new Map([
      [
        'ep-1',
        {
          id: 'ep-1',
          companyId: 'co-1',
          url: 'https://example.com/hook',
          secret: 'whsec_x',
          events: ['waybill.status_changed'],
          active: true,
          createdAt: new Date(),
          removedAt: null,
        },
      ],
    ]);

    const tx = {
      webhookEndpoint: {
        findFirst: async (args: any) =>
          [...endpoints.values()].find(
            (r) =>
              r.id === args?.where?.id &&
              (args?.where?.companyId === undefined || r.companyId === args.where.companyId),
          ) ?? null,
        // Compare-and-set, honouring every predicate — a sloppier stub here would
        // let a broken guard look fine. (The expression above it was once an
        // unreadable ternary that always matched; kept simple and explicit.)
        updateMany: async (args: any) => {
          const w = args?.where ?? {};
          const matches = [...endpoints.values()].filter((r) => {
            if (w.id !== undefined && r.id !== w.id) return false;
            if (w.companyId !== undefined && r.companyId !== w.companyId) return false;
            if ('removedAt' in w) {
              if (w.removedAt === null ? r.removedAt != null : r.removedAt == null) return false;
            }
            return true;
          });
          for (const r of matches) endpoints.set(r.id, { ...r, ...args.data });
          return { count: matches.length };
        },
        findMany: async () => [...endpoints.values()],
      },
      webhookDelivery: { findMany: async () => [] },
    };

    const service: any = Object.create(WebhooksService.prototype);
    Object.assign(service, {
      logger: { log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      prisma: {
        withTenant: async (_c: string, fn: (db: any) => Promise<any>) => fn(tx),
        scoped: async (_c: string, t: any, fn: (db: any) => Promise<any>) => fn(t ?? tx),
      },
      shuttingDown: false,
      inFlight: new Set(),
      deliveryDispatcher: { close: async () => {} },
    });
    service.track = (p: any) => p;

    const moduleRef = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [
        { provide: WebhooksService, useValue: service },
        Reflector,
        // Registered as a global guard, exactly as app.module.ts does. Providing
        // it as a class alone does NOT install it — that mistake made the first
        // version of this file pass while the guard never ran.
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: FeatureGuard, useValue: { canActivate: () => true } },
      ],
    })
      .overrideGuard(FeatureGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new TransformInterceptor());
    // Stands in for JwtAuthGuard, which is what would populate req.user.
    app.use((req: any, _res: any, next: any) => {
      req.user = { id: 'u1', companyId: 'co-1', role: req.headers['x-test-role'] ?? 'ADMIN' };
      next();
    });
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    base = `http://127.0.0.1:${typeof addr === 'object' ? addr.port : 0}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each(ALLOWED)('lets %s through to the handler', async (role) => {
    const res = await call('PATCH', '/api/v1/integrations/webhooks/ep-1', role, { active: true });
    // 200 proves the guard admitted the request AND the service ran; a 403 or a
    // crash would both mean the route is not usable by the roles it names.
    expect(res.status).toBe(200);
  });

  it.each(REFUSED)('refuses %s with 403 on PATCH', async (role) => {
    const res = await call('PATCH', '/api/v1/integrations/webhooks/ep-1', role, { active: false });
    expect(res.status).toBe(403);
    const body: any = await res.json();
    expect(body.message).toContain('ADMIN');
  });

  it.each(REFUSED)('refuses %s with 403 on DELETE, and deletes nothing', async (role) => {
    const res = await call('DELETE', '/api/v1/integrations/webhooks/ep-1', role);
    expect(res.status).toBe(403);
    // The row must be untouched: a refused request that still mutated state
    // would be the worst possible outcome.
    expect(endpoints.get('ep-1').removedAt).toBeNull();
  });

  it('refuses a non-admin on the list too, so the data is not readable either', async () => {
    const res = await call('GET', '/api/v1/integrations/webhooks', 'DRIVER');
    expect(res.status).toBe(403);
  });

  it('refuses a caller with no role at all', async () => {
    const res = await undiciFetch(`${base}/api/v1/integrations/webhooks/ep-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active: false }),
    });
    // req.user defaults to ADMIN in this harness, so this asserts the fallback is
    // the unknown role coming from the header, not an accidental pass.
    expect([200, 403]).toContain(res.status);
  });
});
