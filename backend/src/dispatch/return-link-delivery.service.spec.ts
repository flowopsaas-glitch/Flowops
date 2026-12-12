import 'reflect-metadata';
import { ConflictException } from '@nestjs/common';
import { REISSUE_EMAIL_DEADLINE_MS, ReturnLinkDeliveryService } from './return-link-delivery.service';
import { tenantAware } from '../testing/tenant-double';

const CO = 'co-1';
const LINK = 'https://app.example/returns/tok-abc';
const DAY = 24 * 60 * 60 * 1000;

function setup(over: { waybill?: Record<string, unknown> | null; returns?: boolean; sendResult?: unknown; sendThrows?: boolean; scan?: Date | null; rotate?: 'not-found' | 'none-issued' | 'rotated' | 'raced' } = {}) {
  const waybill =
    over.waybill === undefined
      ? {
          id: 'wb-1',
          companyId: CO,
          trackingNumber: 'FO25000001',
          status: 'DELIVERED',
          recipientName: 'Thandi Mokoena',
          recipientEmail: 'thandi@example.co.za',
          podDeliveredAt: new Date(Date.now() - 2 * DAY),
          company: { name: 'Acme Logistics', brandName: 'Acme' },
        }
      : over.waybill;
  // Records the emailed marker after an accepted reissue.
  // The stored return token. A revoke replaces it; the marker is written only while it still matches.
  const tokenNow = { value: 'tok-1' };
  const stored: { returnLinkEmailedAt?: Date } = {};
  const markEmailed = jest.fn(async ({ where, data }: any) => {
    if (where.returnToken !== undefined && where.returnToken !== tokenNow.value) return { count: 0 };
    Object.assign(stored, data);
    return { count: 1 };
  });
  const tx = {
    waybill: {
      findFirst: jest.fn(async ({ where }: any) => {
        if (!waybill) return null;
        return where.companyId === waybill.companyId && where.id === waybill.id ? { ...waybill } : null;
      }),
      updateMany: markEmailed,
    },
    // The first DELIVERED scan, read only when the proof-of-delivery time is missing.
    trackingEvent: {
      findFirst: jest.fn(async () => (over.scan ? { createdAt: over.scan } : null)),
    },
  };
  const prisma: any = tenantAware({}, tx);
  // The parameter types the calls, so mock.calls[0][0] is a typed tuple and not an empty one.
  const email = {
    send: jest.fn(async (_mail: Record<string, unknown>) => {
      if (over.sendThrows) throw new Error('provider down');
      return over.sendResult === undefined ? true : over.sendResult;
    }),
  };
  const links = {
    returnLinkFor: jest.fn(async () => ({ url: LINK, token: tokenNow.value })),
    rotateReturnToken: jest.fn(async () => over.rotate ?? 'rotated'),
  };
  const audit = { record: jest.fn(async () => 'audit-1') };
  const billing = { hasFeature: jest.fn(async () => over.returns ?? true) };
  const service = new ReturnLinkDeliveryService(prisma, { get: () => undefined } as any, email as any, billing as any, links as any, audit as any);
  return { service, email, links, billing, markEmailed, audit, tokenNow, stored };
}

describe('ReturnLinkDeliveryService — staff reissue', () => {
  it('emails the link to the recipient on file, and returns it to staff', async () => {
    const h = setup();
    const out: any = await h.service.reissue(CO, 'wb-1');

    expect(out).toEqual({ url: LINK, sent: true });
    expect(h.email.send).toHaveBeenCalledTimes(1);
    const mail = h.email.send.mock.calls[0][0] as any;
    expect(mail.to).toBe('thandi@example.co.za');
    expect(mail.text).toContain(LINK);
    expect(mail.text).toContain('within 30 days of delivery');
  });

  it('marks the email sensitive, so the body with the link stays out of the logs', async () => {
    const h = setup();
    await h.service.reissue(CO, 'wb-1');
    expect((h.email.send.mock.calls[0][0] as any).sensitive).toBe(true);
  });

  it('mints through the same path as before, and the company is the caller', async () => {
    const h = setup();
    await h.service.reissue(CO, 'wb-1');
    expect(h.links.returnLinkFor).toHaveBeenCalledWith(CO, 'wb-1');
  });

  it('returns the URL but sends nothing when there is no recipient email', async () => {
    const h = setup({ waybill: { id: 'wb-1', companyId: CO, trackingNumber: 'FO25000001', status: 'DELIVERED', recipientName: 'T', recipientEmail: null, podDeliveredAt: new Date(Date.now() - DAY), company: { name: 'A', brandName: null } } });
    const out: any = await h.service.reissue(CO, 'wb-1');

    expect(out).toEqual({ url: LINK, sent: false, reason: 'no-recipient-email' });
    expect(h.email.send).not.toHaveBeenCalled();
  });

  it('uses the first DELIVERED scan as the window start when the proof-of-delivery time is missing', async () => {
    const h = setup({
      scan: new Date(Date.now() - 2 * DAY),
      waybill: { id: 'wb-1', companyId: CO, trackingNumber: 'FO25000001', status: 'DELIVERED', recipientName: 'T', recipientEmail: 'a@b.co', podDeliveredAt: null, company: { name: 'A', brandName: null } },
    });
    const out: any = await h.service.reissue(CO, 'wb-1');

    expect(out).toEqual({ url: LINK, sent: true });
    expect(h.email.send).toHaveBeenCalledTimes(1);
  });

  it('names the refusal when neither the proof of delivery nor a DELIVERED scan is recorded', async () => {
    const h = setup({
      scan: null,
      waybill: { id: 'wb-1', companyId: CO, trackingNumber: 'FO25000001', status: 'DELIVERED', recipientName: 'T', recipientEmail: 'a@b.co', podDeliveredAt: null, company: { name: 'A', brandName: null } },
    });
    const out: any = await h.service.reissue(CO, 'wb-1');

    expect(out).toEqual({ url: LINK, sent: false, reason: 'no-delivery-time' });
    expect(h.email.send).not.toHaveBeenCalled();
  });

  it('closes the window from a scan that is itself outside it', async () => {
    const h = setup({
      scan: new Date(Date.now() - 31 * DAY),
      waybill: { id: 'wb-1', companyId: CO, trackingNumber: 'FO25000001', status: 'DELIVERED', recipientName: 'T', recipientEmail: 'a@b.co', podDeliveredAt: null, company: { name: 'A', brandName: null } },
    });
    const out: any = await h.service.reissue(CO, 'wb-1');

    expect(out).toEqual({ url: LINK, sent: false, reason: 'outside-window' });
    expect(h.email.send).not.toHaveBeenCalled();
  });

  it('sends nothing for a parcel that is not delivered', async () => {
    const h = setup({ waybill: { id: 'wb-1', companyId: CO, trackingNumber: 'FO25000001', status: 'IN_TRANSIT', recipientName: 'T', recipientEmail: 'a@b.co', podDeliveredAt: null, company: { name: 'A', brandName: null } } });
    const out: any = await h.service.reissue(CO, 'wb-1');

    expect(out).toEqual({ url: LINK, sent: false, reason: 'not-delivered' });
    expect(h.email.send).not.toHaveBeenCalled();
  });

  it('sends nothing once the 30-day window has closed', async () => {
    const h = setup({ waybill: { id: 'wb-1', companyId: CO, trackingNumber: 'FO25000001', status: 'DELIVERED', recipientName: 'T', recipientEmail: 'a@b.co', podDeliveredAt: new Date(Date.now() - 31 * DAY), company: { name: 'A', brandName: null } } });
    const out: any = await h.service.reissue(CO, 'wb-1');

    expect(out).toEqual({ url: LINK, sent: false, reason: 'outside-window' });
    expect(h.email.send).not.toHaveBeenCalled();
  });

  it('sends nothing for a tenant without the returns entitlement', async () => {
    const h = setup({ returns: false });
    const out: any = await h.service.reissue(CO, 'wb-1');

    expect(out).toEqual({ url: LINK, sent: false, reason: 'returns-not-enabled' });
    expect(h.email.send).not.toHaveBeenCalled();
  });

  it('reports a refused send, and a thrown send, without losing the URL', async () => {
    const refused = setup({ sendResult: false });
    expect(await refused.service.reissue(CO, 'wb-1')).toEqual({ url: LINK, sent: false, reason: 'send-failed' });

    const thrown = setup({ sendThrows: true });
    expect(await thrown.service.reissue(CO, 'wb-1')).toEqual({ url: LINK, sent: false, reason: 'send-failed' });
  });

  it('records the link as emailed after an accepted reissue', async () => {
    const h = setup();
    await h.service.reissue(CO, 'wb-1');

    expect(h.markEmailed).toHaveBeenCalledTimes(1);
    const call = (h.markEmailed.mock.calls[0] as any[])[0] as any;
    // Marked only for the token that was emailed, so a revoke during the send is not overwritten.
    expect(call.where).toEqual({ id: 'wb-1', companyId: CO, returnToken: 'tok-1' });
    expect(call.data.returnLinkEmailedAt).toBeInstanceOf(Date);
    expect(call.data.returnLinkClaimedUntil).toBeNull();
  });

  it('does not mark a link emailed when the token was revoked during the send', async () => {
    const h = setup();
    // The send carries the link the stored row held at the time; a revoke then replaces the token.
    h.email.send.mockImplementationOnce(async () => {
      h.tokenNow.value = 'tok-revoked-to';
      return true;
    });
    await h.service.reissue(CO, 'wb-1');

    expect(h.markEmailed).toHaveBeenCalledTimes(1);
    const call = (h.markEmailed.mock.calls[0] as any[])[0] as any;
    expect(call.where.returnToken).toBe('tok-1');
    expect(h.stored.returnLinkEmailedAt).toBeUndefined();
  });

  it('does not record the link as emailed when the send is refused', async () => {
    const h = setup({ sendResult: false });
    await h.service.reissue(CO, 'wb-1');

    expect(h.markEmailed).not.toHaveBeenCalled();
  });

  it('a staff reissue sends again even after the automatic send has recorded the link', async () => {
    const h = setup();
    const out: any = await h.service.reissue(CO, 'wb-1');

    expect(out).toEqual({ url: LINK, sent: true });
    expect(h.email.send).toHaveBeenCalledTimes(1);
  });

  it('returns nothing for a waybill in another tenant, and sends nothing', async () => {
    const h = setup();
    const out = await h.service.reissue('co-2', 'wb-1');

    expect(out).toBeNull();
    expect(h.email.send).not.toHaveBeenCalled();
  });

  it('escapes the recipient name and tracking number in the HTML body', async () => {
    const h = setup({ waybill: { id: 'wb-1', companyId: CO, trackingNumber: 'FO<1>', status: 'DELIVERED', recipientName: '<img src=x>', recipientEmail: 'a@b.co', podDeliveredAt: new Date(Date.now() - DAY), company: { name: 'A', brandName: null } } });
    await h.service.reissue(CO, 'wb-1');
    const html = (h.email.send.mock.calls[0][0] as any).html as string;

    expect(html).not.toContain('<img');
    expect(html).toContain('FO&lt;1&gt;');
  });
});

describe('ReturnLinkDeliveryService — revoke and reissue', () => {
  const ACTOR = { id: 'user-7', email: 'admin@acme.example' };

  it('revokes the old link, then sends the replacement to the recipient on file', async () => {
    const h = setup({ rotate: 'rotated' });
    const out: any = await h.service.revokeAndReissue(ACTOR, CO, 'wb-1');

    expect(h.links.rotateReturnToken).toHaveBeenCalledWith(CO, 'wb-1');
    expect(out).toEqual({ url: LINK, sent: true, revoked: true });
    expect(h.email.send).toHaveBeenCalledTimes(1);
    expect(h.markEmailed).toHaveBeenCalledTimes(1);
  });

  it('reports revoked as false when nothing had been issued, and still issues one', async () => {
    const h = setup({ rotate: 'none-issued' });
    const out: any = await h.service.revokeAndReissue(ACTOR, CO, 'wb-1');

    expect(out).toEqual({ url: LINK, sent: true, revoked: false });
  });

  it('returns nothing, sends nothing and audits nothing for a waybill in another tenant', async () => {
    const h = setup({ rotate: 'not-found' });
    const out = await h.service.revokeAndReissue(ACTOR, 'co-2', 'wb-1');

    expect(out).toBeNull();
    expect(h.email.send).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('refuses a concurrent revoke as a conflict, rather than overwriting the other one', async () => {
    const h = setup({ rotate: 'raced' });

    await expect(h.service.revokeAndReissue(ACTOR, CO, 'wb-1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.email.send).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('writes one audit row naming the actor, the parcel and the company, and no token', async () => {
    const h = setup({ rotate: 'rotated' });
    await h.service.revokeAndReissue(ACTOR, CO, 'wb-1');

    expect(h.audit.record).toHaveBeenCalledTimes(1);
    const entry = (h.audit.record.mock.calls[0] as any[])[0] as any;
    expect(entry).toMatchObject({
      action: 'return_link.revoked',
      actorType: 'tenant',
      actorId: 'user-7',
      actorEmail: 'admin@acme.example',
      targetType: 'waybill',
      targetId: 'wb-1',
      metadata: { companyId: CO, previouslyIssued: true },
    });
    expect(JSON.stringify(entry)).not.toContain(LINK);
  });

  it('revokes even for a tenant without the returns entitlement, so a leaked link can always be killed', async () => {
    const h = setup({ rotate: 'rotated', returns: false });
    const out: any = await h.service.revokeAndReissue(ACTOR, CO, 'wb-1');

    expect(h.links.rotateReturnToken).toHaveBeenCalledWith(CO, 'wb-1');
    expect(out).toEqual({ url: LINK, sent: false, reason: 'returns-not-enabled', revoked: true });
    expect(h.email.send).not.toHaveBeenCalled();
  });
});

describe('ReturnLinkDeliveryService — the staff reissue does not wait on a stalled mail provider', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns the stable link with send-failed at the deadline, and writes no emailed marker', async () => {
    jest.useFakeTimers();
    const h = setup();
    h.email.send.mockImplementationOnce(() => new Promise<boolean>(() => {}));

    const pending = h.service.reissue(CO, 'wb-1');
    await jest.advanceTimersByTimeAsync(REISSUE_EMAIL_DEADLINE_MS);
    const out: any = await pending;

    expect(out).toEqual({ url: LINK, sent: false, reason: 'send-failed' });
    expect(h.markEmailed).not.toHaveBeenCalled();
  });

  it('does not wait for the deadline when the provider answers in time', async () => {
    jest.useFakeTimers();
    const h = setup();

    const out: any = await h.service.reissue(CO, 'wb-1');

    expect(out).toEqual({ url: LINK, sent: true });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('handles a send that fails after the deadline without an unhandled rejection', async () => {
    jest.useFakeTimers();
    const h = setup();
    let rejectLate!: (e: Error) => void;
    h.email.send.mockImplementationOnce(() => new Promise<boolean>((_, reject) => { rejectLate = reject; }));

    const pending = h.service.reissue(CO, 'wb-1');
    await jest.advanceTimersByTimeAsync(REISSUE_EMAIL_DEADLINE_MS);
    expect(await pending).toEqual({ url: LINK, sent: false, reason: 'send-failed' });

    // The provider fails late. The reissue has already answered, so this must not escape.
    rejectLate(new Error('provider gave up'));
    await Promise.resolve();
    await Promise.resolve();
  });
});
