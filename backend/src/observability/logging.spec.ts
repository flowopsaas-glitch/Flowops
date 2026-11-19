import { buildLoggerParams, REDACTED_PATHS, SILENT_PATHS } from './logging';

/**
 * Log configuration is asserted rather than eyeballed because two of the three
 * failure modes here are silent:
 *
 *   - a missing redaction path writes credentials to disk on every request;
 *   - a wrong pretty/manual toggle makes production logs unparseable;
 *   - a missing request id makes an incident un-diagnosable after the fact.
 */
describe('buildLoggerParams', () => {
  const httpOptions = (env: Parameters<typeof buildLoggerParams>[0] = {}) =>
    buildLoggerParams(env).pinoHttp as any;

  describe('redaction', () => {
    it('censors authorization and cookie headers', () => {
      const redact = httpOptions().redact;
      expect(redact.paths).toContain('req.headers.authorization');
      expect(redact.paths).toContain('req.headers.cookie');
      expect(redact.censor).toBe('[redacted]');
    });

    it('censors credential-bearing bodies — login, PIN, integration secrets', () => {
      const paths: string[] = httpOptions().redact.paths;
      for (const field of [
        'req.body.password',
        'req.body.pin',
        'req.body.refreshToken',
        'req.body.secret',
        'req.body.apiKey',
      ]) {
        expect(paths).toContain(field);
      }
    });

    it('censors nested credential shapes via wildcards', () => {
      expect(httpOptions().redact.paths).toEqual(expect.arrayContaining(['*.password', '*.secret']));
    });

    it('censors the Paystack signature header', () => {
      expect(REDACTED_PATHS).toContain('req.headers["x-paystack-signature"]');
    });

    it('exposes the list so another library cannot quietly shrink it', () => {
      expect(REDACTED_PATHS.length).toBeGreaterThanOrEqual(15);
    });
  });

  describe('request correlation', () => {
    it('honours an inbound x-request-id so a trace survives the proxy', () => {
      const { genReqId } = httpOptions();
      const headers: Record<string, unknown> = { 'x-request-id': 'trace-abc-123' };
      const res = { setHeader: jest.fn() };

      expect(genReqId({ headers }, res)).toBe('trace-abc-123');
      // The id must come back to the caller, or a support ticket cannot quote it.
      expect(res.setHeader).toHaveBeenCalledWith('x-request-id', 'trace-abc-123');
    });

    it('mints an id when none arrived', () => {
      const { genReqId } = httpOptions();
      const res = { setHeader: jest.fn() };
      const id = genReqId({ headers: {} }, res);

      expect(typeof id).toBe('string');
      expect(id.length).toBeGreaterThan(10);
      expect(res.setHeader).toHaveBeenCalledWith('x-request-id', id);
    });

    it('ignores a blank or absurdly long inbound id', () => {
      const { genReqId } = httpOptions();
      const res = { setHeader: jest.fn() };

      expect(genReqId({ headers: { 'x-request-id': '   ' } }, res)).not.toBe('   ');
      const long = 'x'.repeat(500);
      expect(genReqId({ headers: { 'x-request-id': long } }, res)).not.toBe(long);
    });

    it('still returns an id when the response headers are already sent', () => {
      const { genReqId } = httpOptions();
      const res = {
        setHeader: () => {
          throw new Error('headers sent');
        },
      };
      expect(typeof genReqId({ headers: {} }, res)).toBe('string');
    });
  });

  describe('probe silence', () => {
    it('does not log health probes or scrapes', () => {
      const { autoLogging } = httpOptions();
      for (const path of SILENT_PATHS) {
        expect(autoLogging.ignore({ url: path })).toBe(true);
      }
      // …and the query string must not defeat the match.
      expect(autoLogging.ignore({ url: '/health?x=1' })).toBe(true);
    });

    it('does log real traffic', () => {
      expect(httpOptions().autoLogging.ignore({ url: '/api/v1/waybills' })).toBe(false);
    });
  });

  describe('output format', () => {
    it('is JSON in production, without the pretty transport', () => {
      expect(httpOptions({ NODE_ENV: 'production' }).transport).toBeUndefined();
    });

    it('is pretty outside production', () => {
      expect(httpOptions({ NODE_ENV: 'development' }).transport.target).toBe('pino-pretty');
    });

    it('can be forced back to JSON in development', () => {
      expect(httpOptions({ NODE_ENV: 'development', LOG_PRETTY: 'false' }).transport).toBeUndefined();
    });

    it('defaults to info and respects LOG_LEVEL', () => {
      expect(httpOptions().level).toBe('info');
      expect(httpOptions({ LOG_LEVEL: 'warn' }).level).toBe('warn');
    });

    it('logs 5xx at error, 4xx at warn, the rest at info', () => {
      const { customLogLevel } = httpOptions();
      expect(customLogLevel({}, { statusCode: 500 }, new Error('x'))).toBe('error');
      expect(customLogLevel({}, { statusCode: 404 }, null)).toBe('warn');
      expect(customLogLevel({}, { statusCode: 200 }, null)).toBe('info');
    });

    it('drops the query string, which routinely carries tokens', () => {
      const { serializers } = httpOptions();
      expect(serializers.req({ id: 'r1', method: 'GET', url: '/t/abc?token=secret' }).url).toBe(
        '/t/abc',
      );
    });

    it('uses the default pino levels rather than Nest\'s text format', () => {
      // A regression here is caught by the presence of the serializers: Nest's
      // own logger does not have them.
      expect(httpOptions().serializers).toBeDefined();
    });
  });
});
