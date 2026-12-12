import * as fs from 'fs';
import * as path from 'path';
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

  it('matches the list nginx returns on preflight', () => {
    // nginx answers /api/ preflight itself, so the Nest list alone does not decide what the browser gets.
    const conf = fs.readFileSync(path.resolve(__dirname, '../../../frontend/nginx.conf'), 'utf8');
    const line = conf.split('\n').find((l) => l.includes("'Access-Control-Allow-Headers'"));
    expect(line).toBeDefined();
    const fromNginx = /'Access-Control-Allow-Headers'\s+'([^']+)'/.exec(line as string)![1]
      .split(',')
      .map((h) => h.trim().toLowerCase());
    expect([...fromNginx].sort()).toEqual([...allowed].sort());
  });
});
