import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { TransformInterceptor } from '../common/interceptors/transform.interceptor';
import { PublicToolsModule } from './public-tools.module';

/**
 * The wire contract for the public freight tools.
 *
 * WHY THIS EXISTS
 *
 * The landed-cost calculator and the HS-code lookup were dead on
 * app.flowop.work while every test was green. The cause: `main.ts` installs
 * `TransformInterceptor` globally, so every successful response is
 *
 *     { "data": <payload>, "statusCode": 200, "message": "success" }
 *
 * and `frontend/src/api/publicToolsApi.ts` — which uses plain `fetch` rather
 * than the shared axios client, because these endpoints must never attach a
 * bearer token — read the payload straight off the body. `body.lines` and
 * `body.results` were therefore always `undefined`: the calculator rendered
 * nothing at all after "Calculate", and the lookup told every prospect
 * "Nothing matched".
 *
 * Nothing in the suite pinned what the server actually puts on the wire. The
 * frontend spec fed itself bare bodies; the page specs mocked the API module;
 * the deploy check only asserted a 2xx. So both halves were individually
 * "correct" and disagreed.
 *
 * This boots the REAL controller with the REAL interceptor and the REAL global
 * prefix — no Prisma, no database, so it runs in milliseconds — and asserts the
 * exact shape the browser receives.
 *
 * IF YOU CHANGE THE ENVELOPE
 *
 * Then `frontend/src/api/publicToolsApi.ts` must change with it, and the
 * envelope cases in `frontend/src/api/publicToolsApi.test.ts` will tell you.
 * That is the point of asserting the wrapper and the payload separately below.
 */

describe('public tools — the response envelope the browser receives', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [PublicToolsModule],
    }).compile();

    app = moduleRef.createNestApplication();
    // Mirrors main.ts: global interceptor, then the api/v1 prefix.
    app.useGlobalInterceptors(new TransformInterceptor());
    app.setGlobalPrefix('api/v1');
    await app.listen(0);
    base = await app.getUrl();
  }, 30_000);

  afterAll(async () => {
    await app?.close();
  });

  const get = (path: string) => fetch(`${base}/api/v1${path}`);

  const postDuty = () =>
    fetch(`${base}/api/v1/public/tools/import-duty`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      // Exactly what the page sends on "Calculate duty & VAT" with its defaults.
      body: JSON.stringify({ lines: [{ customsValue: 100000, dutyRatePct: 0 }] }),
    });

  it('wraps the duty estimate, and the arithmetic is SARS-shaped', async () => {
    const res = await postDuty();
    const body = (await res.json()) as any;

    // 201: it is a POST. The smoke test asserts the 2xx family for this reason.
    expect(res.status).toBe(201);
    expect(res.headers.get('content-type')).toContain('application/json');

    // The envelope.
    expect(Object.keys(body).sort()).toEqual(['data', 'message', 'statusCode']);
    expect(body.statusCode).toBe(201);
    expect(body.message).toBe('success');

    // The payload, where the client must look for it.
    const data = body.data;
    expect(data.currency).toBe('ZAR');
    expect(data.vatRatePct).toBe(15);
    expect(data.upliftmentPct).toBe(10);
    expect(data.lines).toHaveLength(1);
    // R100,000 at 0% duty: ATV = 100,000 + 10% upliftment; VAT = 15% of ATV.
    expect(data.lines[0].atv).toBe(110_000);
    expect(data.lines[0].vat).toBe(16_500);
    expect(data.lines[0].totalPayable).toBe(16_500);
    expect(data.totals.totalPayable).toBe(16_500);
    expect(typeof data.disclaimer).toBe('string');
    expect(data.disclaimer.length).toBeGreaterThan(0);

    // And NOT at the top level — the fact the client got wrong. If this ever
    // becomes true, the envelope changed and the frontend must be updated.
    expect(body.lines).toBeUndefined();
  });

  it('wraps the HS-code search, with real rows inside', async () => {
    const res = await get('/public/tools/hs-codes?q=8517&limit=5');
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(['data', 'message', 'statusCode']);
    expect(Array.isArray(body.data.results)).toBe(true);
    // The reference set is static and non-empty, so an empty page here is a
    // bug, not an empty catalogue — which is why the browser smoke asserts
    // rows rather than accepting "Nothing matched".
    expect(body.data.results.length).toBeGreaterThan(0);
    expect(body.data.results[0].code).toMatch(/^8517/);
    expect(typeof body.data.results[0].description).toBe('string');
    expect(typeof body.data.results[0].indicativeRatePct).toBe('number');
    expect(body.results).toBeUndefined();
  });

  it('wraps the rates the page labels itself with', async () => {
    const res = await get('/public/tools/rates');
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.data.vatRatePct).toBe(15);
    expect(body.data.upliftmentPct).toBe(10);
    expect(typeof body.data.disclaimer).toBe('string');
    expect(body.vatRatePct).toBeUndefined();
  });
});
