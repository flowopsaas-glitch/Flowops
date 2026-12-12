import { withoutCapabilityTokens, CAPABILITY_TOKEN_FIELDS } from './waybill-redaction.util';

const TOKEN = 'FO26000001-3f1c9a2e-0d3b-4c11-9d0f-8a2b6c4d5e6f';
const LIVE = 'live-7c1e0b9a-4f2d-4e8b-9a61-2d5f3b7e8c90';
const RETURN = 'ret-a9d2f4e6-1b3c-4d5e-8f70-6a7b8c9d0e1f';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'wb-1',
  companyId: 'co-1',
  trackingNumber: 'FO26000001',
  status: 'DELIVERED',
  ratingToken: TOKEN,
  liveTrackingToken: LIVE,
  returnToken: RETURN,
  customerRating: null,
  ...over,
});

describe('withoutCapabilityTokens', () => {
  it('names the three capability tokens a waybill row carries', () => {
    expect([...CAPABILITY_TOKEN_FIELDS].sort()).toEqual(['liveTrackingToken', 'ratingToken', 'returnToken']);
  });

  it('drops every capability token and keeps every other column', () => {
    const out = withoutCapabilityTokens(row()) as Record<string, unknown>;

    expect(out).not.toHaveProperty('ratingToken');
    expect(out).not.toHaveProperty('liveTrackingToken');
    expect(out).not.toHaveProperty('returnToken');
    expect(out.id).toBe('wb-1');
    expect(out.trackingNumber).toBe('FO26000001');
    expect(out.status).toBe('DELIVERED');
    expect(out.customerRating).toBeNull();
    expect(Object.keys(out).sort()).toEqual(
      Object.keys(row())
        .filter((k) => !(CAPABILITY_TOKEN_FIELDS as readonly string[]).includes(k))
        .sort(),
    );
  });

  it('keeps relations that came in through include', () => {
    const out = withoutCapabilityTokens(
      row({ shipments: [{ id: 'sh-1', status: 'DELIVERED' }], inboxItem: null }) as any,
    ) as Record<string, unknown>;

    expect(out).not.toHaveProperty('ratingToken');
    expect(out.shipments).toEqual([{ id: 'sh-1', status: 'DELIVERED' }]);
    expect(out).toHaveProperty('inboxItem');
  });

  it('does not mutate the row it was given (internal consumers still see the tokens)', () => {
    const original = row();
    withoutCapabilityTokens(original);

    expect(original.ratingToken).toBe(TOKEN);
    expect(original.liveTrackingToken).toBe(LIVE);
    expect(original.returnToken).toBe(RETURN);
  });

  it('is safe on rows that never had a token, and on null', () => {
    const bare = withoutCapabilityTokens(row({ ratingToken: null, returnToken: null })) as Record<string, unknown>;
    expect(bare).not.toHaveProperty('ratingToken');
    expect(bare).not.toHaveProperty('returnToken');
    expect(withoutCapabilityTokens(null)).toBeNull();
    expect(withoutCapabilityTokens(undefined)).toBeUndefined();
  });

  it('maps over a list without touching the source array', () => {
    const rows = [row(), row({ id: 'wb-2' })];
    const out = rows.map(withoutCapabilityTokens) as Record<string, unknown>[];

    expect(out).toHaveLength(2);
    expect(out.every((r) => !('returnToken' in r) && !('liveTrackingToken' in r))).toBe(true);
    expect(rows[0].returnToken).toBe(RETURN);
  });
});
