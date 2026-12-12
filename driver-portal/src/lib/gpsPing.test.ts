import { describe, expect, it } from 'vitest';
import { buildGpsPing } from './gpsPing';

const base = { latitude: -26.2, longitude: 28.1, speed: 12, fixedAt: Date.UTC(2026, 10, 8, 9, 0, 0), accuracy: 8 };

describe('buildGpsPing', () => {
  it('sends the fix time as ISO 8601, so a buffered fix keeps the time it was recorded', () => {
    expect(buildGpsPing(base)).toEqual({
      lat: -26.2, lng: 28.1, speed: 12, accuracy: 8, recordedAt: '2026-11-08T09:00:00.000Z',
    });
  });

  it('leaves the fix time out when the device gave none, so the server records arrival as before', () => {
    const body = buildGpsPing({ ...base, fixedAt: null });
    expect(body).not.toHaveProperty('recordedAt');
    expect(body?.lat).toBe(-26.2);
  });

  it('builds nothing without a position', () => {
    expect(buildGpsPing({ ...base, latitude: null })).toBeNull();
    expect(buildGpsPing({ ...base, longitude: null })).toBeNull();
  });

  it('builds nothing for a position the server would refuse', () => {
    expect(buildGpsPing({ ...base, latitude: 91 })).toBeNull();
    expect(buildGpsPing({ ...base, longitude: -180.5 })).toBeNull();
    expect(buildGpsPing({ ...base, latitude: Number.NaN })).toBeNull();
    expect(buildGpsPing({ ...base, longitude: Number.POSITIVE_INFINITY })).toBeNull();
  });

  it('clamps speed into the server range and treats a missing speed as stationary', () => {
    expect(buildGpsPing({ ...base, speed: -3 })?.speed).toBe(0);
    expect(buildGpsPing({ ...base, speed: 900 })?.speed).toBe(200);
    expect(buildGpsPing({ ...base, speed: null })?.speed).toBe(0);
    expect(buildGpsPing({ ...base, speed: Number.NaN })?.speed).toBe(0);
  });

  it('drops an accuracy the server would refuse rather than failing the whole ping', () => {
    expect(buildGpsPing({ ...base, accuracy: -1 })).not.toHaveProperty('accuracy');
    expect(buildGpsPing({ ...base, accuracy: 1e9 })).not.toHaveProperty('accuracy');
    expect(buildGpsPing({ ...base, accuracy: null })).not.toHaveProperty('accuracy');
  });
});
