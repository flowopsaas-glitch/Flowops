import { CORS_ALLOWED_HEADERS } from './cors-allowed-headers';

describe('CORS allowed request headers', () => {
  const allowed = CORS_ALLOWED_HEADERS.map((h) => h.toLowerCase());

  it('lets the browser send the headers the app relies on', () => {
    expect(allowed).toEqual(expect.arrayContaining(['content-type', 'authorization', 'x-csrf-token']));
  });

  it('lets the browser send the customer invoice session header', () => {
    // Without this the invoice list fails at preflight in a real browser. No mocked test can see that.
    expect(allowed).toContain('x-invoice-session');
  });
});
