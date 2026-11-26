// Ask the APPLICATION'S OWN S3 client to do the write, instead of approximating
// it with curl.
//
// WHY THIS EXISTS
// ---------------
// deploy/verify-r2.sh signed its probe with `curl --aws-sigv4`. That is not the
// client the backend uses, and the two disagreed twice, each time producing a
// false accusation against a credential that was fine:
//
//   1. curl does not send `x-amz-content-sha256`; the AWS SDK always does.
//   2. Even with the header added by hand, R2 still answered 401 here.
//
// Every further curl experiment costs the operator another paste of production
// credentials into a terminal. This script removes curl from the question: it
// runs inside the api container, loads @aws-sdk/client-s3 — the exact library
// backend/src/storage/storage.service.ts instantiates — reads the environment
// the running application actually has, and performs the same PutObject,
// GetObject and DeleteObject the application performs.
//
// If THIS succeeds, the credential and the bucket are provably fine and only
// curl's approximation was ever broken. If this fails with the same 401, the
// problem is upstream of every line of code we own and belongs in a Cloudflare
// support ticket — which is a different next step, and a much shorter search.
//
// OUTPUT CONTRACT (parsed by deploy/verify-r2.sh; one `KEY=value` per line)
//   CLIENT=ok|nopkg       did the SDK load
//   PUT=<http status>     or CLIENT_ERR / NO_CREDS / NO_BUCKET
//   GET=...
//   DEL=...
//   CODE=<R2 error <Code>>  e.g. Unauthorized, AccessDenied, SignatureDoesNotMatch
//   ERR=<message, truncated>
//
// It never prints a credential, never lists the bucket, and touches exactly one
// key, which it deletes before exiting.

const out = (k, v) => process.stdout.write(`${k}=${String(v).replace(/[\r\n]+/g, ' ')}\n`);

// Exit status is always 0 when the script ran far enough to report: the caller
// branches on the printed KEY=value pairs, and a non-zero exit here would be
// indistinguishable from the container not being reachable at all.
function main() {
  let sdk;
  try {
    sdk = require('@aws-sdk/client-s3');
  } catch (e) {
    out('CLIENT', 'nopkg');
    out('ERR', e && e.message);
    return;
  }
  out('CLIENT', 'ok');

  const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = sdk;

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || '';
  const accessKeyId = process.env.CLOUDFLARE_R2_ACCESS_KEY_ID || '';
  const secretAccessKey = process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY || '';
  const bucket = process.env.CLOUDFLARE_R2_BUCKET_NAME || '';

  if (!accessKeyId || !secretAccessKey) return out('PUT', 'NO_CREDS');
  if (!accountId) return out('PUT', 'NO_ACCOUNT');
  if (!bucket) return out('PUT', 'NO_BUCKET');

  // Constructed EXACTLY as backend/src/storage/storage.service.ts constructs it:
  // region 'auto', the account-scoped endpoint, and forcePathStyle. A divergence
  // here would reintroduce the very gap this script exists to close.
  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
  });

  // Same bytes the shell probe uploads: a real 68-byte 1x1 PNG, because that is
  // the artifact POD actually stores.
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP4DwQACfsD/Wj6HMwAAAAASUVORK5CYII=',
    'base64',
  );
  const key = `verify-r2/sdk-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z')}-${process.pid}.png`;

  const describe = (e) => {
    // The SDK hides the interesting part behind $metadata and, for R2, a bare
    // `<Code>Unauthorized</Code>` body. Report name + status + R2 code, never the
    // request, which carries the Authorization header.
    out('SDKERR', (e && e.name) || 'Error');
    if (e && e.$metadata && e.$metadata.httpStatusCode) out('PUT', e.$metadata.httpStatusCode);
    if (e && e.Code) out('CODE', e.Code);
    if (e && e.message) out('ERR', e.message.slice(0, 300));
  };

  (async () => {
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: PNG,
          ContentType: 'image/png',
        }),
      );
      out('PUT', '200');
    } catch (e) {
      describe(e);
      // Nothing was written, so there is nothing to read back or clean up.
      return;
    }

    try {
      const got = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const chunks = [];
      for await (const c of got.Body) chunks.push(c);
      const body = Buffer.concat(chunks);
      out('GET', '200');
      // Byte-for-byte, because a 200 with the wrong bytes is how a truncated
      // upload looks and no status-only check can see it.
      out('ROUNDTRIP', body.equals(PNG) ? 'identical' : `differs(${body.length}B)`);
    } catch (e) {
      if (e && e.$metadata && e.$metadata.httpStatusCode) out('GET', e.$metadata.httpStatusCode);
      else out('GET', 'ERROR');
      out('ERR', e && e.message ? e.message.slice(0, 300) : 'get failed');
    }

    try {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      out('DEL', '204');
    } catch (e) {
      if (e && e.$metadata && e.$metadata.httpStatusCode) out('DEL', e.$metadata.httpStatusCode);
      else out('DEL', 'ERROR');
      out('ERR', e && e.message ? e.message.slice(0, 300) : 'delete failed');
    }
  })();
}

main();
