import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import api from './client';
import { REVOKE_REQUEST_CONFIG } from '../lib/returnLink';

/**
 * A revoke rotates the return link on the server. If its response is lost, the transport must not
 * replay the POST: the replay would rotate again and invalidate the replacement that was just sent.
 * Other requests keep the transient-failure retry.
 */

function failingAdapter(calls: unknown[]) {
  return async (cfg: any) => {
    calls.push(cfg);
    const err: any = new Error('Service Unavailable');
    err.isAxiosError = true;
    err.config = cfg;
    err.response = { status: 503, data: {}, headers: {}, config: cfg };
    throw err;
  };
}

describe('api transport — requests that must not be replayed', () => {
  let original: unknown;

  beforeEach(() => {
    original = api.defaults.adapter;
  });

  afterEach(() => {
    api.defaults.adapter = original as never;
  });

  it('sends a flagged revoke once, even when the server answers 503', async () => {
    const calls: unknown[] = [];
    api.defaults.adapter = failingAdapter(calls) as never;

    await expect(api.post('/dispatch/return-link/wb-1/revoke', {}, REVOKE_REQUEST_CONFIG)).rejects.toBeDefined();
    expect(calls).toHaveLength(1);
  }, 15_000);

  it('still retries an ordinary POST on a transient 503', async () => {
    const calls: unknown[] = [];
    api.defaults.adapter = failingAdapter(calls) as never;

    await expect(api.post('/dispatch/return-link/wb-1', {})).rejects.toBeDefined();
    expect(calls.length).toBeGreaterThan(1);
  }, 15_000);
});
