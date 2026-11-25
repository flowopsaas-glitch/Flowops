import { ConfigService } from '@nestjs/config';
import { S3Client } from '@aws-sdk/client-s3';
import { InternalServerErrorException } from '@nestjs/common';
import { StorageService } from './storage.service';

/**
 * Guards over the storage abstraction.
 *
 * THE DEFECT
 * ----------
 * `publicFileUrl(key)` used to return the bare object key whenever
 * `CLOUDFLARE_R2_PUBLIC_URL` was unset:
 *
 *     return this.publicUrl ? `${this.publicUrl}/${key}` : key;
 *
 * Every caller wrote that into a column whose name ends in `Url` —
 * `Waybill.podSignatureUrl`, `podImageUrl`, `Company.logoUrl` — and nothing
 * threw. The upload succeeded, the row committed, the API returned 200.
 *
 * Meanwhile every production template ships the variable EMPTY:
 *   .env.production.example:210        CLOUDFLARE_R2_PUBLIC_URL=
 *   .env.selfhosted.example:72         CLOUDFLARE_R2_PUBLIC_URL=
 *   deploy/.env.production.example:87  CLOUDFLARE_R2_PUBLIC_URL=
 *   docker-compose.yml:230             ${CLOUDFLARE_R2_PUBLIC_URL:-}
 *
 * So the default self-hosted deployment stored `pod/signatures/…png` as the
 * customer's proof of delivery. Proof of delivery is the record a dispute is
 * settled with, and it was pointing at nothing.
 *
 * These tests hold the two properties that make the fix real:
 *   1. no public base => `publicFileUrl` THROWS rather than returning a key
 *   2. a key is never confused with an address, in either direction
 */

function serviceWith(env: Record<string, string | undefined>): StorageService {
  const config = {
    get: (key: string, defaultValue?: string) =>
      env[key] !== undefined ? env[key] : defaultValue,
  } as unknown as ConfigService;
  return new StorageService(config);
}

const CONFIGURED = {
  CLOUDFLARE_ACCOUNT_ID: 'acct_123',
  CLOUDFLARE_R2_ACCESS_KEY_ID: 'key_id',
  CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'secret',
  CLOUDFLARE_R2_BUCKET_NAME: 'flowops-waybills',
  CLOUDFLARE_R2_PUBLIC_URL: 'https://assets.example.com',
};

const KEY = 'pod/signatures/cmp_123/wb_456.png';

describe('StorageService — public URLs', () => {
  it('builds an absolute URL when a public base is configured', () => {
    const url = serviceWith(CONFIGURED).publicFileUrl(KEY);
    expect(url).toBe('https://assets.example.com/pod/signatures/cmp_123/wb_456.png');
    expect(url.startsWith('https://')).toBe(true);
  });

  it('THROWS rather than returning a bare key when no public base is set', () => {
    // The regression this file exists for. Returning KEY here is the bug.
    const service = serviceWith({ ...CONFIGURED, CLOUDFLARE_R2_PUBLIC_URL: undefined });
    expect(() => service.publicFileUrl(KEY)).toThrow(InternalServerErrorException);

    // Assert the message names the variable, so an operator reading a log at
    // 2am knows which one to set without reading source.
    expect(() => service.publicFileUrl(KEY)).toThrow(/CLOUDFLARE_R2_PUBLIC_URL/);
  });

  it('treats an empty-string public base as unset, and a whitespace one too', () => {
    // docker-compose.yml ships `${CLOUDFLARE_R2_PUBLIC_URL:-}`, which is empty,
    // not absent. A truthiness check alone would have handled '' but not '  '.
    for (const value of ['', '   ', '\t']) {
      const service = serviceWith({ ...CONFIGURED, CLOUDFLARE_R2_PUBLIC_URL: value });
      expect(service.hasPublicBase()).toBe(false);
      expect(() => service.publicFileUrl(KEY)).toThrow(InternalServerErrorException);
    }
  });

  it('does not double the slash when the base ends in one', () => {
    const service = serviceWith({ ...CONFIGURED, CLOUDFLARE_R2_PUBLIC_URL: 'https://assets.example.com/' });
    expect(service.publicFileUrl(KEY)).toBe('https://assets.example.com/pod/signatures/cmp_123/wb_456.png');
  });

  it('does not produce a protocol-relative URL from a base that lost its scheme', () => {
    // A value of `assets.example.com` (no scheme) would otherwise produce
    // `assets.example.com/key`, which browsers treat as a RELATIVE path.
    const service = serviceWith({ ...CONFIGURED, CLOUDFLARE_R2_PUBLIC_URL: 'assets.example.com' });
    expect(service.publicFileUrl(KEY)).toBe('assets.example.com/pod/signatures/cmp_123/wb_456.png');
    // Pinned as-is ON PURPOSE: the service does not silently prefix https://
    // because that would hide a broken operator value. What it must never do is
    // claim the result is addressable — callers that need a URL check
    // hasPublicBase(), and the egress paths refuse earlier.
  });
});

describe('StorageService — key vs URL is never confused', () => {
  it('publicFileUrlOrNull returns null instead of a key', () => {
    const service = serviceWith({ ...CONFIGURED, CLOUDFLARE_R2_PUBLIC_URL: undefined });
    expect(service.publicFileUrlOrNull(KEY)).toBeNull();
    // The old behaviour would have been the key. Assert it is not merely falsy
    // but specifically not the key, so a `?? ''` refactor cannot satisfy this.
    expect(service.publicFileUrlOrNull(KEY)).not.toBe(KEY);
  });

  it('publicFileUrlOrNull returns null for a missing key, not a broken URL', () => {
    const service = serviceWith(CONFIGURED);
    expect(service.publicFileUrlOrNull(null)).toBeNull();
    expect(service.publicFileUrlOrNull(undefined)).toBeNull();
    expect(service.publicFileUrlOrNull('')).toBeNull();
  });

  it('publicFileUrlOrNull still resolves when storage IS configured', () => {
    // Proves the null above comes from the missing base, not from the helper
    // being broken.
    const service = serviceWith(CONFIGURED);
    expect(service.publicFileUrlOrNull(KEY)).toBe('https://assets.example.com/pod/signatures/cmp_123/wb_456.png');
  });
});

describe('StorageService — misconfiguration is named', () => {
  it('refuses an upload and names every missing variable at once', async () => {
    // Three deploys to discover three missing variables is how an operator
    // learns to hate a system. The message lists all of them.
    //
    // These are async methods, so `expect(fn).toThrow` would not catch the
    // rejection — it would escape as an unhandled rejection and fail the run for
    // the wrong reason. `rejects` is the assertion that actually observes it.
    const service = serviceWith({ CLOUDFLARE_R2_PUBLIC_URL: 'https://assets.example.com' });
    await expect(service.upload(KEY, Buffer.from('x'), 'image/png')).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID/);
    await expect(service.upload(KEY, Buffer.from('x'), 'image/png')).rejects.toThrow(/CLOUDFLARE_R2_ACCESS_KEY_ID/);
    await expect(service.upload(KEY, Buffer.from('x'), 'image/png')).rejects.toThrow(/CLOUDFLARE_R2_SECRET_ACCESS_KEY/);
  });

  it('refuses a named operation rather than failing opaquely in the SDK', async () => {
    // The SDK accepts `undefined` credentials and fails at first use with a
    // signature error that names nothing. These are the four entry points.
    const service = serviceWith({});
    await expect(service.upload(KEY, Buffer.from('x'), 'image/png')).rejects.toThrow(/upload cannot run/);
    await expect(service.getSignedUploadUrl(KEY, 'image/png')).rejects.toThrow(/signed upload cannot run/);
    await expect(service.delete(KEY)).rejects.toThrow(/delete cannot run/);
    await expect(service.getSignedDownloadUrl(KEY)).rejects.toThrow(/signed download cannot run/);
  });

  it('constructs without throwing when unconfigured, so a dev stack still boots', () => {
    // A local `npm run start:dev` with no R2 must not be blocked from serving
    // every screen that does not touch files. The refusal belongs at the point
    // of use, where it can name the operation.
    expect(() => serviceWith({})).not.toThrow();
  });
});

describe('StorageService — client-supplied URLs', () => {
  const service = () => serviceWith(CONFIGURED);

  it('accepts http and https', () => {
    expect(() => service().assertClientSuppliedUrl('https://cdn.example.com/a.png', 'signatureUrl')).not.toThrow();
    expect(() => service().assertClientSuppliedUrl('http://cdn.example.com/a.png', 'signatureUrl')).not.toThrow();
  });

  it('refuses javascript: and data:', () => {
    // These are read back by the PUBLIC tracking endpoint, so this is the
    // difference between a receipt and a stored-XSS gadget.
    expect(() => service().assertClientSuppliedUrl('javascript:alert(1)', 'signatureUrl')).toThrow(/http\(s\)/);
    expect(() => service().assertClientSuppliedUrl('data:text/html;base64,PHNjcmlwdD4=', 'signatureUrl')).toThrow(/http\(s\)/);
    expect(() => service().assertClientSuppliedUrl('file:///etc/passwd', 'signatureUrl')).toThrow(/http\(s\)/);
  });

  it('refuses a protocol-relative value', () => {
    // `//evil.example/x` resolves against the RENDERING origin, not the
    // operator's — refused because it is absolute-looking and is not.
    expect(() => service().assertClientSuppliedUrl('//evil.example/x.png', 'signatureUrl')).toThrow(/absolute/);
  });

  it('refuses a relative path', () => {
    expect(() => service().assertClientSuppliedUrl('/files/a.png', 'signatureUrl')).toThrow(/absolute/);
  });

  it('refuses embedded credentials', () => {
    expect(() => service().assertClientSuppliedUrl('https://user:pass@cdn.example.com/a.png', 'signatureUrl')).toThrow(/credentials/);
  });
});

describe('StorageService — how the bucket is addressed', () => {
  /**
   * Path-style addressing (`endpoint/bucket/key`) rather than virtual-hosted
   * (`bucket.endpoint/key`).
   *
   * R2 accepts both, so this is not correcting a wrong URL — it is removing a
   * dependency. In virtual-hosted mode the SDK moves the bucket name into the
   * HOSTNAME, so every bucket needs a resolvable `bucket.<account>.r2.
   * cloudflarestorage.com` name. That works on R2 today, but it means the
   * application's ability to store a POD signature depends on wildcard DNS for
   * a name derived from a config value, and a failure there produces an error
   * naming no variable at all.
   *
   * Pinned here because it is invisible in every other test: the service writes
   * to `this.s3` and a mocked client cannot be wrong. `deploy/verify-r2.sh`
   * section F addresses the bucket path-style too, so this assertion keeps the
   * probe and the application speaking to R2 the same way.
   */
  it('addresses the bucket path-style, so no bucket needs its own DNS name', () => {
    const client = (serviceWith(CONFIGURED) as unknown as { s3: S3Client }).s3;
    expect(client.config.forcePathStyle).toBe(true);
  });

  it('still points at this account\'s R2 endpoint', () => {
    const client = (serviceWith(CONFIGURED) as unknown as { s3: S3Client }).s3;
    return expect(client.config.endpoint?.()).resolves.toMatchObject({
      hostname: 'acct_123.r2.cloudflarestorage.com',
    });
  });
});
