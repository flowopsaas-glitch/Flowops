import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHmac } from 'crypto';
import { HTTP_BOOTSTRAP_OPTIONS } from '../common/http-bootstrap-options';
import { PaystackController } from './paystack.controller';
import { PaystackService } from './paystack.service';

/**
 * Drives the real Paystack webhook controller over HTTP and the real
 * PaystackService signature and IP checks (verifyWebhookSignature and
 * verifyWebhookIp). Only the downstream event handler is stubbed, and the
 * Prisma and config dependencies are minimal stubs. So a change to the
 * production verifier fails these tests, not a copy of it.
 */

const SECRET = 'whsec-test-not-real';
const EVENT_BODY =
  '{"event": "charge.success",  "data": {"reference": "ref\\u00e9\\/1", "amount":  50000}}';

function sign(bytes: string | Buffer): string {
  return createHmac('sha512', SECRET).update(bytes).digest('hex');
}

async function boot(options: Record<string, unknown>, allowedIps = '127.0.0.1') {
  // The test client connects from loopback, so loopback is the allowlist here. Production uses
  // Paystack's published addresses (see PAYSTACK_WEBHOOK_SOURCE_IPS).
  const config = {
    get: (key: string, fallback?: unknown) =>
      key === 'PAYSTACK_SECRET_KEY' ? SECRET : key === 'PAYSTACK_WEBHOOK_IPS' ? allowedIps : fallback,
  };
  const realService = new PaystackService({} as any, config as any);
  const handleWebhookEvent = jest
    .spyOn(realService, 'handleWebhookEvent')
    .mockResolvedValue(undefined as any);

  const moduleRef = await Test.createTestingModule({
    controllers: [PaystackController],
    providers: [{ provide: PaystackService, useValue: realService }],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication(options);
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as { port: number };
  const post = (body: string, signature: string) =>
    fetch(`http://127.0.0.1:${port}/paystack/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-paystack-signature': signature },
      body,
    });
  return { app, post, handleWebhookEvent };
}

describe('Paystack webhook signature over the raw body', () => {
  it('accepts a signature computed over the exact bytes the provider sent', async () => {
    const { app, post, handleWebhookEvent } = await boot({ ...HTTP_BOOTSTRAP_OPTIONS });
    try {
      const res = await post(EVENT_BODY, sign(EVENT_BODY));
      expect(res.status).toBe(200);
      expect(handleWebhookEvent).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('rejects a signature computed over a re-serialised body (the old fallback signed this)', async () => {
    const reserialised = JSON.stringify(JSON.parse(EVENT_BODY));
    const { app, post, handleWebhookEvent } = await boot({ ...HTTP_BOOTSTRAP_OPTIONS });
    try {
      const res = await post(EVENT_BODY, sign(reserialised));
      expect(res.status).toBe(401);
      expect(handleWebhookEvent).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('rejects a forged signature', async () => {
    const { app, post, handleWebhookEvent } = await boot({ ...HTTP_BOOTSTRAP_OPTIONS });
    try {
      const res = await post(EVENT_BODY, 'ab'.repeat(64));
      expect(res.status).toBe(401);
      expect(handleWebhookEvent).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('rejects a signature of the wrong length without throwing', async () => {
    const { app, post, handleWebhookEvent } = await boot({ ...HTTP_BOOTSTRAP_OPTIONS });
    try {
      const res = await post(EVENT_BODY, 'short');
      expect(res.status).toBe(401);
      expect(handleWebhookEvent).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('fails closed when the raw body is not available, even with a valid signature', async () => {
    // No rawBody option: the controller must refuse rather than verify a re-serialised body.
    const { app, post, handleWebhookEvent } = await boot({});
    try {
      const res = await post(EVENT_BODY, sign(EVENT_BODY));
      expect(res.status).toBe(401);
      expect(handleWebhookEvent).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('refuses a correctly signed event from a source address that is not on the allowlist', async () => {
    const { app, post, handleWebhookEvent } = await boot({ ...HTTP_BOOTSTRAP_OPTIONS }, '52.31.139.75');
    try {
      // A valid signature proves a secret, not a sender. The address is checked first.
      const res = await post(EVENT_BODY, sign(EVENT_BODY));
      expect(res.status).toBe(401);
      expect(handleWebhookEvent).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
