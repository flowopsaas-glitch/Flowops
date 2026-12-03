/**
 * Real-HTTP proof that removing a webhook endpoint does not destroy its history.
 *
 * WHY THIS IS AN E2E AND NOT ANOTHER UNIT TEST
 * -------------------------------------------
 * The unit test (`src/webhooks/webhooks.soft-delete.spec.ts`) calls the service
 * with hand-built `tx` objects. That is enough to prove the *logic*, but it cannot
 * prove the route exists, that `PATCH` reaches it, that the DTO validates, or that
 * the response shape is what the frontend expects. On the cookie work the same gap
 * let a `400` ship on the primary path while ten unit tests passed.
 *
 * So this boots a real Nest application with the real `ValidationPipe` and real
 * prefix, and drives it over HTTP.
 *
 * A note on status codes: the controller declares no `@HttpCode`, so POST is 201
 * and PATCH/DELETE are 200. Asserting 201 for everything was the first draft's
 * mistake on the cookie e2e, and the real HTTP layer corrected it.
 */

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { fetch as undiciFetch } from 'undici';
import { WebhooksController } from '../../src/webhooks/webhooks.controller';
import { WebhooksService } from '../../src/webhooks/webhooks.service';
import { FeatureGuard } from '../../src/billing/feature.guard';
import { RolesGuard } from '../../src/common/guards/roles.guard';
import { Reflector } from '@nestjs/core';
import { TransformInterceptor } from '../../src/common/interceptors/transform.interceptor';
import { HttpExceptionFilter } from '../../src/common/filters/http-exception.filter';

const KNOWN_EVENT = 'waybill.status_changed';

/** In-memory double of the tenant-scoped Prisma surface. */
function makeStore() {
  const endpoints = new Map<string, any>();
  const deliveries: any[] = [];

  const tx = {
    webhookEndpoint: {
      findMany: async (args: any) => {
        let rows = [...endpoints.values()];
        const w = args?.where ?? {};
        if (w.companyId !== undefined) rows = rows.filter((r) => r.companyId === w.companyId);
        if (w.active !== undefined) rows = rows.filter((r) => r.active === w.active);
        if ('removedAt' in w) {
          rows = rows.filter((r) =>
            w.removedAt === null ? r.removedAt == null : r.removedAt != null,
          );
        }
        if (w.events?.has) rows = rows.filter((r) => r.events.includes(w.events.has));
        return rows;
      },
      findFirst: async (args: any) => {
        const w = args?.where ?? {};
        return (
          [...endpoints.values()].find(
            (r) => r.id === w.id && (w.companyId === undefined || r.companyId === w.companyId),
          ) ?? null
        );
      },
      create: async (args: any) => {
        const row = {
          id: `ep-${endpoints.size + 1}`,
          companyId: args.data.companyId,
          url: args.data.url,
          secret: args.data.secret,
          events: args.data.events,
          active: true,
          createdAt: new Date(),
          removedAt: null,
          ...args.data,
        };
        endpoints.set(row.id, row);
        return row;
      },
      update: async (args: any) => {
        const next = { ...endpoints.get(args.where.id), ...args.data };
        endpoints.set(args.where.id, next);
        return next;
      },
      // Compare-and-set, honouring every predicate — see the unit double.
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
      delete: jest.fn(async (args: any) => {
        endpoints.delete(args.where.id);
        return {};
      }),
    },
    webhookDelivery: {
      findMany: async (args: any) => {
        const tenant = args?.where?.endpoint?.companyId;
        return deliveries.filter((d) => {
          const ep = endpoints.get(d.endpointId);
          return tenant === undefined || ep?.companyId === tenant;
        });
      },
    },
  };

  return { endpoints, deliveries, tx };
}

describe('webhook endpoint lifecycle over real HTTP', () => {
  let app: INestApplication;
  let base: string;
  let store: ReturnType<typeof makeStore>;

  const request = (method: string, path: string, body?: unknown) =>
    undiciFetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    store = makeStore();

    const service = Object.create(WebhooksService.prototype);
    Object.assign(service, {
      logger: { log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      prisma: {
        withTenant: async (_c: string, fn: (db: any) => Promise<any>) => fn(store.tx),

        // See the note in webhooks.soft-delete.spec.ts — the double-parity guard
        // requires `scoped` beside `withTenant`.
        scoped: async (_c: string, externalTx: any, fn: (db: any) => Promise<any>) =>
          fn(externalTx ?? store.tx),
      },
      shuttingDown: false,
      inFlight: new Set(),
      // `close` is required: the module destroy hook calls it, and a stub
      // without it turns teardown into "test suite failed to run" — which reads
      // like a code defect and is actually a missing stub.
      deliveryDispatcher: { close: async () => {} },
    });
    service.track = (p: any) => p;

    const moduleRef = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [
        { provide: WebhooksService, useValue: service },
        // Real guards, stubbed dependencies: these tests are about the route, and
        // a tenant context has to come from somewhere.
        Reflector,
        { provide: FeatureGuard, useValue: { canActivate: () => true } },
        { provide: RolesGuard, useValue: { canActivate: () => true } },
      ],
    })
      .overrideGuard(FeatureGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }),
    );
    // Both shape the response a real client sees. Omitting them means asserting
    // against an envelope that does not exist in production — the same mistake the
    // cookie e2e made on its first draft.
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new TransformInterceptor());
    // The controller reads `@CurrentUser()`, which reads `req.user`.
    app.use((req: any, _res: any, next: any) => {
      req.user = { id: 'u1', companyId: 'co-1', role: 'ADMIN' };
      next();
    });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    base = `http://127.0.0.1:${typeof address === 'object' ? address.port : 0}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  async function seed(): Promise<string> {
    const res = await request('POST', '/api/v1/integrations/webhooks', {
      url: 'https://example.com/hook',
      events: [KNOWN_EVENT],
    });
    expect(res.status).toBe(201);
    const body: any = await res.json();
    return body.data.id;
  }

  it('DELETE keeps the endpoint row and its delivery history', async () => {
    const id = await seed();
    store.deliveries.push({ id: 'd-1', endpointId: id, status: 'DELIVERED' });
    store.deliveries.push({ id: 'd-2', endpointId: id, status: 'FAILED' });

    const res = await request('DELETE', `/api/v1/integrations/webhooks/${id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { deleted: true } });

    // The row survives...
    expect(store.endpoints.has(id)).toBe(true);
    expect(store.endpoints.get(id).removedAt).toBeTruthy();
    // ...no DELETE was issued...
    expect(store.tx.webhookEndpoint.delete).not.toHaveBeenCalled();
    // ...and the history is still there.
    const log = await request('GET', '/api/v1/integrations/webhooks/deliveries');
    const logBody: any = await log.json();
    expect(logBody.data.length).toBeGreaterThanOrEqual(2);
  });

  it('hides the removed endpoint from the list', async () => {
    const id = await seed();
    await request('DELETE', `/api/v1/integrations/webhooks/${id}`);
    const res = await request('GET', '/api/v1/integrations/webhooks');
    const body: any = await res.json();
    expect(body.data.some((e: any) => e.id === id)).toBe(false);
  });

  it('DELETE is idempotent over HTTP', async () => {
    const id = await seed();
    const first = await request('DELETE', `/api/v1/integrations/webhooks/${id}`);
    const second = await request('DELETE', `/api/v1/integrations/webhooks/${id}`);
    expect(first.status).toBe(200);
    // A retry after a dropped connection must not 404.
    expect(second.status).toBe(200);
  });

  it('PATCH pauses and resumes without rotating the secret', async () => {
    const id = await seed();
    const before = store.endpoints.get(id).secret;

    const pause = await request('PATCH', `/api/v1/integrations/webhooks/${id}`, { active: false });
    expect(pause.status).toBe(200);
    expect(store.endpoints.get(id).active).toBe(false);
    // The secret must survive, or every receiver the tenant configured breaks.
    expect(store.endpoints.get(id).secret).toBe(before);

    const resume = await request('PATCH', `/api/v1/integrations/webhooks/${id}`, { active: true });
    expect(resume.status).toBe(200);
    expect(store.endpoints.get(id).active).toBe(true);
  });

  it('PATCH rejects an unsafe URL through the real service', async () => {
    // The DTO only bounds the string; `assertSafeOutboundUrl` decides. Both run
    // here, which is the whole reason this is an e2e.
    const id = await seed();
    const res = await request('PATCH', `/api/v1/integrations/webhooks/${id}`, {
      url: 'http://169.254.169.254/latest/meta-data/',
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(store.endpoints.get(id).url).toBe('https://example.com/hook');
  });

  it('PATCH rejects an unknown field type at the DTO', async () => {
    const id = await seed();
    const res = await request('PATCH', `/api/v1/integrations/webhooks/${id}`, { active: 'yes' });
    expect(res.status).toBe(400);
  });

  it('rejects `active: null` instead of storing it', async () => {
    // `@IsOptional()` skips validators for `null` as well as `undefined`, so this
    // reached Prisma and wrote a null into `active` — a column the schema treats
    // as a boolean. Measured through a real app, not a unit stub.
    const id = await seed();
    const res = await request('PATCH', `/api/v1/integrations/webhooks/${id}`, { active: null });
    expect(res.status).toBe(400);
    expect(store.endpoints.get(id).active).toBe(true);
  });

  it('rejects `events: null` as a 400, not a 500', async () => {
    // This one used to throw `dto.events.filter is not a function` and surface as
    // "Internal server error" — a caller's mistake reported as our fault.
    const id = await seed();
    const res = await request('PATCH', `/api/v1/integrations/webhooks/${id}`, { events: null });
    expect(res.status).toBe(400);
    expect(store.endpoints.get(id).events).toEqual([KNOWN_EVENT]);
  });

  it('rejects `url: null` at the DTO', async () => {
    const id = await seed();
    const res = await request('PATCH', `/api/v1/integrations/webhooks/${id}`, { url: null });
    expect(res.status).toBe(400);
    expect(store.endpoints.get(id).url).toBe('https://example.com/hook');
  });

  it('an empty body is a no-op that reports the real current state', async () => {
    // Not `active: null` — the response must describe the endpoint as it is.
    const id = await seed();
    const res = await request('PATCH', `/api/v1/integrations/webhooks/${id}`, {});
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.data).toMatchObject({ id, active: true });
    expect(body.data.active).not.toBeNull();
  });

  it('a body-less PATCH is a no-op, not a crash', async () => {
    // No `content-type`/body at all: the DTO is absent rather than `{}`, and the
    // service used to dereference it directly.
    const id = await seed();
    const res = await undiciFetch(`${base}/api/v1/integrations/webhooks/${id}`, {
      method: 'PATCH',
    });
    expect(res.status).toBe(200);
    expect(store.endpoints.get(id).active).toBe(true);
  });

  it('PATCH on another tenant’s endpoint is a 404, not a 403 that confirms it exists', async () => {
    const id = await seed();
    store.endpoints.get(id).companyId = 'co-other';
    const res = await request('PATCH', `/api/v1/integrations/webhooks/${id}`, { active: false });
    expect(res.status).toBe(404);
  });

  it('PATCH cannot resurrect a removed endpoint', async () => {
    const id = await seed();
    await request('DELETE', `/api/v1/integrations/webhooks/${id}`);
    const res = await request('PATCH', `/api/v1/integrations/webhooks/${id}`, { active: true });
    expect(res.status).toBe(404);
    expect(store.endpoints.get(id).active).toBe(false);
  });
});
