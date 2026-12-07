import { readFileSync } from 'fs';
import { join } from 'path';
import { Body, Controller, INestApplication, Post, Req } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHmac } from 'crypto';
import { HTTP_BOOTSTRAP_OPTIONS } from './http-bootstrap-options';

/**
 * Webhook signature checks depend on `req.rawBody` being the exact bytes the
 * provider signed. These tests boot a real Nest HTTP server and send a body
 * whose re-serialised form differs from the original bytes, which is the case
 * the signature check must get right.
 */

// Escaped unicode, an escaped slash, and irregular whitespace. JSON.stringify
// of the parsed object does not reproduce these bytes.
const PROVIDER_BODY =
  '{"event": "charge.success",  "data": {"reference": "ref\\u00e9\\/1", "amount":  50000}}';

@Controller('probe')
class ProbeController {
  @Post('echo')
  echo(@Req() req: any, @Body() _body: unknown) {
    const raw: unknown = req.rawBody;
    return {
      hasRaw: Buffer.isBuffer(raw),
      rawBase64: Buffer.isBuffer(raw) ? raw.toString('base64') : null,
    };
  }
}

async function boot(options: Record<string, unknown>): Promise<{ app: INestApplication; url: string }> {
  const moduleRef = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
  const app = moduleRef.createNestApplication(options);
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  return { app, url: `http://127.0.0.1:${address.port}/probe/echo` };
}

async function post(url: string, body: string): Promise<{ hasRaw: boolean; rawBase64: string | null }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { hasRaw: boolean; rawBase64: string | null };
}

describe('raw request body for webhook signature verification', () => {
  it('control: without rawBody the provider bytes are not available (current production gap)', async () => {
    const { app, url } = await boot({});
    try {
      const out = await post(url, PROVIDER_BODY);
      expect(out.hasRaw).toBe(false);
      expect(out.rawBase64).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('the re-serialised fallback does not reproduce the provider bytes', () => {
    const reserialised = JSON.stringify(JSON.parse(PROVIDER_BODY));
    expect(reserialised).not.toBe(PROVIDER_BODY);
  });

  it('bootstrap options keep the exact bytes on req.rawBody', async () => {
    expect(HTTP_BOOTSTRAP_OPTIONS.rawBody).toBe(true);
    const { app, url } = await boot({ ...HTTP_BOOTSTRAP_OPTIONS });
    try {
      const out = await post(url, PROVIDER_BODY);
      expect(out.hasRaw).toBe(true);
      expect(Buffer.from(out.rawBase64 as string, 'base64').toString('utf8')).toBe(PROVIDER_BODY);
    } finally {
      await app.close();
    }
  });

  it('an HMAC over req.rawBody matches the provider signature for the same bytes', async () => {
    const secret = 'test-secret-not-real';
    const providerSignature = createHmac('sha512', secret).update(PROVIDER_BODY).digest('hex');
    const { app, url } = await boot({ ...HTTP_BOOTSTRAP_OPTIONS });
    try {
      const out = await post(url, PROVIDER_BODY);
      const raw = Buffer.from(out.rawBase64 as string, 'base64');
      const computed = createHmac('sha512', secret).update(raw).digest('hex');
      expect(computed).toBe(providerSignature);
    } finally {
      await app.close();
    }
  });
});

describe('production bootstrap uses the shared options', () => {
  it('main.ts boots the app with HTTP_BOOTSTRAP_OPTIONS (guards against silently dropping rawBody)', () => {
    // Source guard: the behavioural tests above cannot see main.ts. This fails
    // if someone reverts the bootstrap to inline options without rawBody.
    const src = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8');
    expect(src).toMatch(/NestFactory\.create[^;]*HTTP_BOOTSTRAP_OPTIONS/s);
    expect(src).toMatch(/import\s*\{[^}]*HTTP_BOOTSTRAP_OPTIONS[^}]*\}\s*from\s*'\.\/common\/http-bootstrap-options'/);
  });
});
