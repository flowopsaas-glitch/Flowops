import 'reflect-metadata';
import { BadRequestException, HttpException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'crypto';
import { makeInvoiceAccessRedis } from '../testing/invoice-access-redis-double';
import {
  INVOICE_CODE_REQUEST_RESPONSE,
  INVOICE_CODE_TTL_MS,
  INVOICE_MAX_CODE_REQUESTS,
  INVOICE_SESSION_TTL_MS,
  INVOICE_WINDOW_MS,
  InvoiceAccessService,
} from './invoice-access.service';

const CO_A = 'co-a';
const CO_B = 'co-b';
const SECRET = 'x'.repeat(40);
const ON_FILE = 'Client.Name@Example.com';

/** ILIKE as PostgreSQL runs it: case-insensitive, with _ and % as wildcards. */
function likeInsensitive(actual: unknown, pattern: string): boolean {
  let source = '^';
  for (const c of pattern) {
    if (c === '_') source += '.';
    else if (c === '%') source += '.*';
    else source += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${source}$`, 'i').test(String(actual ?? ''));
}

function makeHarness(seed: { invoices?: any[]; email?: { send: jest.Mock; isConfigured?: boolean } } = {}) {
  const invoices = (seed.invoices ?? [{ id: 'i1', companyId: CO_A, clientEmail: ON_FILE, invoiceNumber: 'INV-1' }]).map(
    (inv) => ({ ...inv }),
  );
  const tx: any = {
    invoice: {
      findMany: jest.fn(async ({ where, take }: any) =>
        invoices
          .filter((inv) => inv.companyId === where.companyId && likeInsensitive(inv.clientEmail, where.clientEmail.equals))
          .slice(0, take ?? undefined)
          .map((inv) => ({ ...inv })),
      ),
    },
  };
  const prisma: any = {
    withTenant: jest.fn(async (_companyId: string, fn: (db: any) => Promise<any>) => fn(tx)),
    scoped: jest.fn(async (_companyId: string, _tx: unknown, fn: (db: any) => Promise<any>) => fn(tx)),
  };
  const email = seed.email ?? { send: jest.fn(async () => true), isConfigured: true };
  const config: any = { get: (key: string) => (key === 'OTP_HMAC_SECRET' ? SECRET : undefined) };
  const store = makeInvoiceAccessRedis();
  const service = new InvoiceAccessService(config, email as any, prisma, store.redis);
  return { service, prisma, email, ...store };
}

/** The code that was mailed for this send, read from the mock. */
function mailedCode(email: { send: jest.Mock }, call = email.send.mock.calls.length - 1): string {
  const text: string = email.send.mock.calls[call][0].text;
  const match = text.match(/is: (\d{6})\n/);
  if (!match) throw new Error('no code in mail');
  return match[1];
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('InvoiceAccessService — code to the registered contact', () => {
  it('mails the code to the address on file, not the address typed', async () => {
    const h = makeHarness();

    const res = await h.service.requestCode(CO_A, '  CLIENT.name@example.COM ');
    await flush();

    expect(res).toEqual(INVOICE_CODE_REQUEST_RESPONSE);
    expect(h.email.send).toHaveBeenCalledTimes(1);
    expect(h.email.send.mock.calls[0][0].to).toBe(ON_FILE);
  });

  it('gives the same response, and the same stored state, when the email is not on file', async () => {
    const known = makeHarness();
    const unknown = makeHarness();

    const a = await known.service.requestCode(CO_A, ON_FILE);
    const b = await unknown.service.requestCode(CO_A, 'nobody@example.com');
    await flush();

    expect(b).toEqual(a);
    expect(JSON.stringify(b)).not.toContain('nobody');
    expect(unknown.email.send).not.toHaveBeenCalled();
    // A code is stored in both cases, so the state matches.
    expect(unknown.keys().length).toBe(known.keys().length);
    expect(unknown.keys().some((k) => k.includes(':code:'))).toBe(true);
  });

  it('does not wait for the mail provider, so a slow send cannot reveal the answer', async () => {
    const hang = new Promise(() => undefined);
    const h = makeHarness({ email: { send: jest.fn(() => hang), isConfigured: true } });

    await expect(h.service.requestCode(CO_A, ON_FILE)).resolves.toEqual(INVOICE_CODE_REQUEST_RESPONSE);
  });

  it('a failed mail send is logged and does not change the response', async () => {
    const h = makeHarness({ email: { send: jest.fn(async () => { throw new Error('provider down'); }), isConfigured: true } });

    await expect(h.service.requestCode(CO_A, ON_FILE)).resolves.toEqual(INVOICE_CODE_REQUEST_RESPONSE);
    await flush();
    expect(h.email.send).toHaveBeenCalledTimes(1);
  });

  it('a code that was never delivered is released, so the customer can ask again at once', async () => {
    const h = makeHarness({ email: { send: jest.fn(async () => { throw new Error('provider down'); }), isConfigured: true } });

    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    expect(h.keys().some((k) => k.includes(':code:'))).toBe(false);

    // With the failure cleared, the next request mails a fresh code.
    h.email.send.mockImplementation(async () => true);
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    expect(h.email.send).toHaveBeenCalledTimes(2);
    expect(mailedCode(h.email)).toMatch(/^\d{6}$/);
  });

  it('a send that reports it was not delivered also releases the code', async () => {
    const h = makeHarness({ email: { send: jest.fn(async () => false), isConfigured: true } });

    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    expect(h.keys().some((k) => k.includes(':code:'))).toBe(false);
  });

  it('a registered address whose mail failed answers a guess exactly as an unknown address does', async () => {
    const failing = makeHarness({ email: { send: jest.fn(async () => { throw new Error('provider down'); }), isConfigured: true } });
    const unknown = makeHarness();
    // Pin the generated code, so the guess below is always a wrong one.
    jest.spyOn(failing.service as any, 'generateCode').mockReturnValue('000000');
    jest.spyOn(unknown.service as any, 'generateCode').mockReturnValue('000000');
    await failing.service.requestCode(CO_A, ON_FILE);
    await flush();
    await unknown.service.requestCode(CO_A, 'nobody@example.com');
    await flush();

    const a: any = await failing.service.verifyCode(CO_A, ON_FILE, '123456').catch((e) => e);
    const b: any = await unknown.service.verifyCode(CO_A, 'nobody@example.com', '123456').catch((e) => e);
    expect(a.getStatus()).toBe(b.getStatus());
    expect(a.message).toBe(b.message);
  });

  it('a late send failure cannot release a code that was issued after it', async () => {
    const h = makeHarness();
    let failFirst: (e: Error) => void = () => undefined;
    let calls = 0;
    h.email.send.mockImplementation(() => {
      calls += 1;
      if (calls === 1) return new Promise((_resolve, reject) => { failFirst = reject; });
      return Promise.resolve(true);
    });

    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    h.advance(INVOICE_CODE_TTL_MS + 1);
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    const newer = mailedCode(h.email, 1);

    failFirst(new Error('late provider failure'));
    await flush();

    await expect(h.service.verifyCode(CO_A, ON_FILE, newer)).resolves.toMatchObject({ verified: true });
  });

  it('a request while a code is live sends nothing and keeps that code working', async () => {
    const h = makeHarness();
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    const first = mailedCode(h.email);

    const again = await h.service.requestCode(CO_A, ON_FILE);
    await flush();

    expect(again).toEqual(INVOICE_CODE_REQUEST_RESPONSE);
    expect(h.email.send).toHaveBeenCalledTimes(1);
    await expect(h.service.verifyCode(CO_A, ON_FILE, first)).resolves.toMatchObject({ verified: true });
  });

  it('counts every request toward the window limit, and refuses the sixth with the same response', async () => {
    const h = makeHarness();
    for (let i = 0; i < INVOICE_MAX_CODE_REQUESTS; i += 1) {
      await h.service.requestCode(CO_A, ON_FILE);
    }
    await flush();
    // Only the first request sends. The rest find a live code and leave it in place.
    expect(h.email.send).toHaveBeenCalledTimes(1);

    const over = await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    expect(over).toEqual(INVOICE_CODE_REQUEST_RESPONSE);
    expect(h.email.send).toHaveBeenCalledTimes(1);

    // Once the window and the code have both lapsed, a new code is sent.
    h.advance(INVOICE_WINDOW_MS + 1);
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    expect(h.email.send).toHaveBeenCalledTimes(2);
  });

  it('the response never contains the email, the company or the code', async () => {
    const h = makeHarness();
    const res = await h.service.requestCode(CO_A, ON_FILE);
    const body = JSON.stringify(res);
    expect(body).not.toContain('example.com');
    expect(body).not.toContain(CO_A);
    expect(body).not.toMatch(/\d{6}/);
  });

  it('rejects a malformed email before any lookup', async () => {
    const h = makeHarness();
    await expect(h.service.requestCode(CO_A, 'not-an-email')).rejects.toThrow(BadRequestException);
    expect(h.prisma.withTenant).not.toHaveBeenCalled();
    expect(h.redis.eval).not.toHaveBeenCalled();
  });

  it('fails closed when Redis is unavailable', async () => {
    const h = makeHarness();
    h.redis.eval.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(h.service.requestCode(CO_A, ON_FILE)).rejects.toThrow(ServiceUnavailableException);
    expect(h.email.send).not.toHaveBeenCalled();
  });
});

describe('InvoiceAccessService — exact address and provider checks', () => {
  it('a wildcard-style neighbour is not treated as the address on file', async () => {
    // ILIKE reads _ as "any character", so a_b@ would match axb@. Only the exact address may receive a code.
    const h = makeHarness({
      invoices: [{ id: 'i1', companyId: CO_A, clientEmail: 'axb@example.com' }],
    });

    await h.service.requestCode(CO_A, 'a_b@example.com');
    await flush();

    expect(h.email.send).not.toHaveBeenCalled();
  });

  it('refuses before any lookup when no mail provider is configured', async () => {
    const h = makeHarness({ email: { send: jest.fn(async () => true), isConfigured: false } });

    await expect(h.service.requestCode(CO_A, ON_FILE)).rejects.toThrow(ServiceUnavailableException);
    // Nothing is looked up or stored, so the answer cannot depend on the address.
    expect(h.prisma.withTenant).not.toHaveBeenCalled();
    expect(h.prisma.scoped).not.toHaveBeenCalled();
    expect(h.redis.eval).not.toHaveBeenCalled();
  });

  it('a failed session write leaves the code usable for a retry', async () => {
    const h = makeHarness();
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    const code = mailedCode(h.email);

    // The script writes the session and deletes the code together. A failure of the whole script
    // therefore leaves the code in place.
    h.redis.eval.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(h.service.verifyCode(CO_A, ON_FILE, code)).rejects.toThrow(ServiceUnavailableException);

    await expect(h.service.verifyCode(CO_A, ON_FILE, code)).resolves.toMatchObject({ verified: true });
  });
});

describe('InvoiceAccessService — verifying the code', () => {
  it('a correct code yields a session once, and the same code cannot be reused', async () => {
    const h = makeHarness();
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    const code = mailedCode(h.email);

    const ok = await h.service.verifyCode(CO_A, ON_FILE, code);
    expect(ok.verified).toBe(true);
    expect(ok.sessionToken.length).toBeGreaterThanOrEqual(40);
    expect(ok.expiresInSeconds).toBe(INVOICE_SESSION_TTL_MS / 1000);

    await expect(h.service.verifyCode(CO_A, ON_FILE, code)).rejects.toThrow(BadRequestException);
  });

  it('stores neither the code nor the session token in plain text', async () => {
    const h = makeHarness();
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    const code = mailedCode(h.email);

    // While the code is pending, it is stored as an HMAC and not as the six digits.
    const pending = [...h.redis.values.entries()].find(([k]) => k.includes(':code:'))![1];
    expect(pending).not.toBe(code);
    expect(pending).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{32}$/);

    const { sessionToken } = await h.service.verifyCode(CO_A, ON_FILE, code);
    const stored = [...h.redis.values.entries()].map(([k, v]) => `${k} ${v}`).join('\n');
    expect(stored).not.toContain(sessionToken);
    expect(stored).not.toContain(ON_FILE);
    expect(stored.includes(createHash('sha256').update(sessionToken).digest('hex'))).toBe(true);
  });

  it('five wrong guesses lock the code, and asking for a new one does not reset the lock', async () => {
    const h = makeHarness();
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    const real = mailedCode(h.email);
    const wrong = real === '000000' ? '111111' : '000000';

    for (let i = 0; i < 4; i += 1) {
      await expect(h.service.verifyCode(CO_A, ON_FILE, wrong)).rejects.toThrow('Incorrect or expired code. ');
    }
    await expect(h.service.verifyCode(CO_A, ON_FILE, wrong)).rejects.toThrow('Incorrect or expired code. 0 attempts remaining.');

    // A new code is issued, and the correct one for it still fails.
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    const fresh = mailedCode(h.email, 1);
    await expect(h.service.verifyCode(CO_A, ON_FILE, fresh)).rejects.toThrow(HttpException);
    await expect(h.service.verifyCode(CO_A, ON_FILE, fresh)).rejects.toMatchObject({ status: 429 });
  });

  it('the lock ends when the failure window expires', async () => {
    const h = makeHarness();
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    const real = mailedCode(h.email);
    const wrong = real === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) {
      await h.service.verifyCode(CO_A, ON_FILE, wrong).catch(() => undefined);
    }

    h.advance(INVOICE_WINDOW_MS + 1);
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    const fresh = mailedCode(h.email, 1);
    await expect(h.service.verifyCode(CO_A, ON_FILE, fresh)).resolves.toMatchObject({ verified: true });
  });

  it('a code expires after ten minutes', async () => {
    const h = makeHarness();
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    const code = mailedCode(h.email);

    h.advance(INVOICE_CODE_TTL_MS + 1);
    await expect(h.service.verifyCode(CO_A, ON_FILE, code)).rejects.toThrow('Incorrect or expired code.');
  });

  it('a code for one tenant does not verify at another', async () => {
    const h = makeHarness({
      invoices: [
        { id: 'i1', companyId: CO_A, clientEmail: ON_FILE },
        { id: 'i2', companyId: CO_B, clientEmail: ON_FILE },
      ],
    });
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    const code = mailedCode(h.email);

    await expect(h.service.verifyCode(CO_B, ON_FILE, code)).rejects.toThrow(BadRequestException);
    await expect(h.service.verifyCode(CO_A, ON_FILE, code)).resolves.toMatchObject({ verified: true });
  });

  it('rejects anything that is not six digits without touching Redis', async () => {
    const h = makeHarness();
    for (const bad of ['12345', '1234567', 'abcdef', '', undefined]) {
      await expect(h.service.verifyCode(CO_A, ON_FILE, bad as any)).rejects.toThrow('6-digit');
    }
    expect(h.redis.eval).not.toHaveBeenCalled();
  });

  it('an unregistered email gets the same wrong-code response as a registered one', async () => {
    const h = makeHarness();
    await h.service.requestCode(CO_A, 'nobody@example.com');
    await flush();
    // The stored code is random, so pin the generator to a known value. The wrong guess is then never the real code.
    jest.spyOn(h.service as any, 'generateCode').mockReturnValue('654321');
    await h.service.requestCode(CO_A, 'nobody@example.com');
    await expect(h.service.verifyCode(CO_A, 'nobody@example.com', '000000')).rejects.toThrow('Incorrect or expired code. 4 attempts remaining.');
    expect(h.email.send).not.toHaveBeenCalled();
  });
});

describe('InvoiceAccessService — sessions', () => {
  async function session(h: ReturnType<typeof makeHarness>) {
    await h.service.requestCode(CO_A, ON_FILE);
    await flush();
    return (await h.service.verifyCode(CO_A, ON_FILE, mailedCode(h.email))).sessionToken;
  }

  it('resolves a live session to its tenant and email', async () => {
    const h = makeHarness();
    const token = await session(h);
    // The session holds the normalized address. Tenant matching is case-insensitive.
    await expect(h.service.resolveSession(CO_A, token)).resolves.toEqual({ companyId: CO_A, email: 'client.name@example.com' });
  });

  it('refuses a session presented for another tenant', async () => {
    const h = makeHarness();
    const token = await session(h);
    await expect(h.service.resolveSession(CO_B, token)).rejects.toThrow(UnauthorizedException);
  });

  it('a session expires after fifteen minutes', async () => {
    const h = makeHarness();
    const token = await session(h);
    h.advance(INVOICE_SESSION_TTL_MS + 1);
    await expect(h.service.resolveSession(CO_A, token)).rejects.toThrow(UnauthorizedException);
  });

  it('refuses missing, short, long or made-up tokens', async () => {
    const h = makeHarness();
    for (const bad of [undefined, '', 'short', 'a'.repeat(200), 'a'.repeat(43)]) {
      await expect(h.service.resolveSession(CO_A, bad as any)).rejects.toThrow(UnauthorizedException);
    }
  });

  it('issues a different, unguessable token each time', async () => {
    const h = makeHarness();
    const a = await session(h);
    h.advance(INVOICE_WINDOW_MS + 1);
    const b = await session(h);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
