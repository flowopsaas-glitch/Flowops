import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BadRequestException, InternalServerErrorException } from '@nestjs/common';
import {
  S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Object storage against Cloudflare R2 (S3-compatible).
 *
 * THE DEFECT THIS FILE USED TO HAVE
 * ---------------------------------
 * `publicFileUrl(key)` was:
 *
 *     return this.publicUrl ? `${this.publicUrl}/${key}` : key;
 *
 * When `CLOUDFLARE_R2_PUBLIC_URL` is unset — which it is, empty, in
 * `.env.production.example`, `.env.selfhosted.example`, `deploy/.env.production
 * .example`, and `docker-compose.yml`'s `${CLOUDFLARE_R2_PUBLIC_URL:-}` default —
 * it returned the bare object key. Every caller stored that in a column whose
 * name ends in `Url`:
 *
 *     pod/signatures/cmp_123/wb_456.png
 *
 * `Warebill.podSignatureUrl`, `podImageUrl` and `Company.logoUrl` then held a
 * string that is not an address. Nothing throws. The upload succeeds, the row
 * commits, the API returns 200, and the failure lands weeks later on the one
 * screen that matters most: proof of delivery for a customer who says the load
 * arrived damaged, or a reseller who says they never got the invoice.
 *
 * This is a PODUMENTATION problem, not a storage one. A key that was uploaded
 * successfully and is served as a broken link is worse than a failed upload,
 * because a failed upload is an error the driver sees at the door and a broken
 * link is discovered in a dispute.
 *
 * WHAT CHANGED
 * ------------
 * 1. `publicFileUrl` THROWS when no public base is configured, instead of
 *    returning something key-shaped. A caller that needs a permanent URL is now
 *    told, at the point of use, that this deployment cannot serve one.
 * 2. `signedDownloadUrl` is added — the honest answer for a private bucket. A
 *    pre-signed URL works with no public base at all, which is what R2 gives you
 *    by default.
 * 3. Credentials are validated at construction. The SDK accepts `undefined` for
 *    both (typed `string | undefined`) and then fails opaquely on first use; an
 *    operator should learn about a missing key from boot, not from a driver at
 *    a customer's gate.
 */
@Injectable()
export class StorageService {
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly publicUrl: string;
  private readonly logger = new Logger(StorageService.name);

  constructor(private config: ConfigService) {
    const accountId = config.get<string>('CLOUDFLARE_ACCOUNT_ID');
    this.bucket = config.get<string>('CLOUDFLARE_R2_BUCKET_NAME', 'flowops-waybills');
    this.publicUrl = (config.get<string>('CLOUDFLARE_R2_PUBLIC_URL') ?? '').trim().replace(/\/+$/, '');

    // The SDK will happily construct with missing credentials and fail on the
    // first request with a signature error that names nothing useful. Check them
    // here so a misconfigured deployment fails at boot with the variable named.
    //
    // Not fatal at construction: a developer running `npm run start:dev` without
    // R2 configured should still get a stack that boots and serves every screen
    // that does not touch files. The refusal happens where it can be explained —
    // see `assertConfigured`, called by upload/sign/delete.
    const accessKeyId = config.get<string>('CLOUDFLARE_R2_ACCESS_KEY_ID');
    const secretAccessKey = config.get<string>('CLOUDFLARE_R2_SECRET_ACCESS_KEY');

    this.missingCredentials = [
      !accountId && 'CLOUDFLARE_ACCOUNT_ID',
      !accessKeyId && 'CLOUDFLARE_R2_ACCESS_KEY_ID',
      !secretAccessKey && 'CLOUDFLARE_R2_SECRET_ACCESS_KEY',
    ].filter(Boolean) as string[];

    if (this.missingCredentials.length) {
      this.logger.warn(
        `Object storage is not configured (missing: ${this.missingCredentials.join(', ')}). ` +
          'Uploads and POD capture will fail until these are set.',
      );
    }

    this.s3 = new S3Client({
      region: 'auto',
      endpoint: accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined,
      credentials: {
        accessKeyId: accessKeyId as string,
        secretAccessKey: secretAccessKey as string,
      },
      // Address the bucket in the PATH (`endpoint/bucket/key`) instead of the
      // hostname (`bucket.endpoint/key`).
      //
      // R2 accepts both, so this is not a bug fix — it is removing a dependency
      // on wildcard DNS for every bucket name. In virtual-hosted mode the SDK
      // prefixes the bucket to the host, so a bucket whose name is not a valid
      // DNS label, or a network that resolves `*.r2.cloudflarestorage.com`
      // differently, fails with an error that names no configuration variable.
      // Path-style needs nothing beyond the endpoint we already have, and it is
      // what `deploy/verify-r2.sh` section F uses, so the probe and the
      // application now address the bucket the same way.
      forcePathStyle: true,
    });
  }

  private readonly missingCredentials: string[];

  /** Is this deployment able to serve permanent public object URLs? */
  hasPublicBase(): boolean {
    return this.publicUrl !== '';
  }

  /**
   * Refuse to attempt an operation that cannot succeed.
   *
   * Named rather than generic, and listing every missing variable at once: an
   * operator fixing three env vars should not have to deploy three times.
   */
  private assertConfigured(operation: string): void {
    if (!this.missingCredentials.length) return;
    throw new InternalServerErrorException(
      `Object storage is misconfigured; ${operation} cannot run. Missing: ` +
        `${this.missingCredentials.join(', ')}.`,
    );
  }

  /** Upload a file buffer. Returns the object key. */
  async upload(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<string> {
    this.assertConfigured('upload');
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
    this.logger.debug(`Uploaded: ${key}`);
    return key;
  }

  /** Get a time-limited pre-signed download URL (default 1 hour). */
  async getSignedDownloadUrl(key: string, expiresInSeconds = 3600): Promise<string> {
    this.assertConfigured('signed download');
    const command = new GetObjectCommand({ Bucket: this.bucket, Key: key });
    return getSignedUrl(this.s3, command, { expiresIn: expiresInSeconds });
  }

  /** Get a time-limited pre-signed upload URL (PUT). */
  async getSignedUploadUrl(
    key: string,
    contentType: string,
    expiresInSeconds = 900,
  ): Promise<string> {
    this.assertConfigured('signed upload');
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
    });
    return getSignedUrl(this.s3, command, { expiresIn: expiresInSeconds });
  }

  /** Delete an object. */
  async delete(key: string): Promise<void> {
    this.assertConfigured('delete');
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    this.logger.debug(`Deleted: ${key}`);
  }

  /**
   * A permanent, addressable URL for an object.
   *
   * THROWS when `CLOUDFLARE_R2_PUBLIC_URL` is not set.
   *
   * The previous behaviour — return the bare key — is what wrote
   * `pod/signatures/…png` into `Waybill.podSignatureUrl`. A caller that needs a
   * link either has a public bucket (this works) or does not (this fails
   * loudly). There is no third case where a key is a useful answer, because
   * nothing in this platform can address a bucket-relative key.
   *
   * If the deployment uses a private bucket, the caller wants
   * `getSignedDownloadUrl` — but note that a pre-signed URL EXPIRES, so it must
   * be generated when the row is read, never stored. Storing one produces a
   * link that worked during testing and 403s a week later, which is the same
   * class of bug this method now refuses to create.
   *
   * @throws InternalServerErrorException when no public base is configured
   */
  publicFileUrl(key: string): string {
    if (!this.hasPublicBase()) {
      throw new InternalServerErrorException(
        'Cannot produce a public URL: CLOUDFLARE_R2_PUBLIC_URL is not set for this ' +
          'deployment. Either configure a public bucket base URL, or serve the file ' +
          'through a signed URL generated at read time.',
      );
    }
    return `${this.publicUrl}/${key.replace(/^\/+/, '')}`;
  }

  /**
   * A key recorded against a row, resolved for display.
   *
   * Returns `null` rather than throwing when storage has no public base: this is
   * used on read paths that must still render, and a customer's tracking page
   * showing "proof pending" is an honest failure mode where a stack trace on the
   * screen is not.
   */
  publicFileUrlOrNull(key: string | null | undefined): string | null {
    if (!key) return null;
    if (!this.hasPublicBase()) return null;
    return `${this.publicUrl}/${key.replace(/^\/+/, '')}`;
  }

  /**
   * Validate a storage path supplied by a client.
   *
   * `epod` accepts `signatureUrl` and `photoUrls` in its DTO and writes the first
   * of each into `Waybill.podSignatureUrl` / `podImageUrl`. Those are read back
   * by the public tracking endpoint, so an unvalidated value is stored XSS
   * material at best and a phishing link on a customer's receipt at worst.
   *
   * Only absolute http(s) URLs are accepted. `javascript:`, `data:` (which would
   * bloat the row and bypass the size checks the upload path enforces) and
   * protocol-relative `//host` are all refused.
   */
  assertClientSuppliedUrl(value: string, field: string): void {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new BadRequestException(`${field} must be an absolute URL`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new BadRequestException(`${field} must be an http(s) URL`);
    }
    if (parsed.username || parsed.password) {
      throw new BadRequestException(`${field} must not embed credentials`);
    }
  }
}
