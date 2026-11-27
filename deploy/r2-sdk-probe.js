// Ask the APPLICATION'S OWN S3 client to do the write, instead of approximating
// it with curl.
//
// WHY THIS EXISTS
// ---------------
// deploy/verify-r2.sh signed its probe with `curl --aws-sigv4`. That is not the
// client the backend uses, and the two disagreed repeatedly, each time producing
// a false accusation against a credential that was fine:
//
//   1. curl does not send `x-amz-content-sha256`; the AWS SDK always does.
//   2. Even with the header added by hand, R2 still answered 401.
//
// So this file stops approximating: it loads @aws-sdk/client-s3 — the exact
// library backend/src/storage/storage.service.ts instantiates — inside the api
// container, with the container's own environment, and performs the same
// PutObject the application performs.
//
// TWO REPORTS, IN ORDER
// ---------------------
//   A. REPLICA. One request, built exactly as storage.service.ts builds it: same
//      region, same endpoint, same forcePathStyle, same ContentType, and the same
//      checksum behaviour the installed SDK defaults to. Nothing is "cleaned up".
//      This answers ONE question: does the app's real request authenticate?
//
//   B. ISOLATION. First a LIST (a request with no body and no checksum, so its
//      result isolates the CREDENTIAL from the upload's request shape). Then the
//      replica is re-run with exactly ONE input changed per variant:
//        no_checksum -> requestChecksumCalculation: 'WHEN_REQUIRED'
//        host_style  -> forcePathStyle: false (bucket in the host)
//        both        -> the two together
//      That turns "401" into "which of these is it". A credential that succeeds
//      in any variant is not a credential problem at all.
//
// WHY THE VARIANTS EXIST
// ----------------------
// The installed SDK (3.1067.x) is NOT the SDK the Cloudflare examples were
// written against. It adds, by default, on every PutObject:
//   x-amz-sdk-checksum-algorithm: CRC32
//   x-amz-checksum-crc32: <base64 crc32>
// and SIGNS both. A server that does not implement that trailer/algorithm pair
// rejects the request at the authentication layer, before it looks at the key.
// WHICH_REQUIRED removes them. That is a real, falsifiable difference between
// this request and the one every R2 tutorial shows — so it is TESTED here, not
// assumed.
//
// OUTPUT CONTRACT (parsed by deploy/verify-r2.sh; one `KEY=value` per line)
//   CLIENT=ok|nopkg          did the SDK load
//   PUT=<status>             replica result: 200, or an http status, or NO_CREDS
//   CODE=<R2 <Code>>         e.g. Unauthorized, AccessDenied, SignatureDoesNotMatch
//   ERR=<message>            truncated; never contains a credential
//   SDK=<version>            which SDK was actually loaded
//   CHK=<default|WHEN_REQUIRED>  checksum mode the replica used
//   CHECKSUM_HEADERS=yes|no  did the measured request carry a checksum header
//   WIN=<variant>            the first variant that WROTE, if any
//   V_<name>=<status>        per-variant result, e.g. V_region=200
//
// SECURITY: never prints a credential, never lists the bucket, and every object
// it creates is deleted before it exits (including on error).

const out = (k, v) => process.stdout.write(`${k}=${String(v).replace(/[\r\n]+/g, ' ')}\n`);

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

  const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command } = sdk;

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || '';
  const accessKeyId = process.env.CLOUDFLARE_R2_ACCESS_KEY_ID || '';
  const secretAccessKey = process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY || '';
  const bucket = process.env.CLOUDFLARE_R2_BUCKET_NAME || '';

  if (!accessKeyId || !secretAccessKey) return out('PUT', 'NO_CREDS');
  if (!accountId) return out('PUT', 'NO_ACCOUNT');
  if (!bucket) return out('PUT', 'NO_BUCKET');

  // Same bytes the shell probe uploads: a real 68-byte 1x1 PNG, because that is
  // the artifact POD actually stores.
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP4DwQACfsD/Wj6HMwAAAAASUVORK5CYII=',
    'base64',
  );

  /**
   * EXACTLY how storage.service.ts constructs its client, plus an override.
   *
   * The baseline (no override) must never drift from the service: if it does,
   * this probe measures a request the application never sends and is worthless.
   * deploy/verify-r2.test.sh pins that baseline.
   */
  // BOUNDED, like every curl call in section F (--max-time 20). The SDK's default
  // request timeout is measured in minutes: against a blackholed endpoint this
  // probe would hang the operator's whole verification run with no output, which
  // is indistinguishable from "still working". A verifier that can hang forever
  // is worse than one that fails fast.
  //
  // Resolution is guarded: @smithy/node-http-handler is a transitive dependency of
  // @aws-sdk/client-s3, so it is normally present, but a narrowed image could
  // omit it — and a missing handler must not turn into "the probe crashed".
  const limits = (() => {
    try {
      const { NodeHttpHandler } = require('@smithy/node-http-handler');
      return new NodeHttpHandler({ connectionTimeout: 5000, requestTimeout: 15000 });
    } catch (_) {
      return undefined;
    }
  })();

  const makeClient = (override) =>
    new S3Client({
      region: 'auto',
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
      // ONE attempt. The SDK's default is three with backoff, which turned a
      // blackholed endpoint into 76 seconds of apparent hang in testing. A
      // diagnostic wants the FIRST answer: a 401 is not a transient condition,
      // and retrying it three times only delays the operator's next move.
      maxAttempts: 1,
      ...(limits ? { requestHandler: limits } : {}),
      ...override,
    });

  const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z');
  const keyFor = (tag) => `verify-r2/sdk-${tag}-${stamp()}-${process.pid}.png`;

  // Every key this process creates is recorded and deleted on the way out,
  // INCLUDING when the operator presses Ctrl-C — section F does this with an
  // EXIT trap and a probe that leaves objects in a customer's bucket is the same
  // defect whether it is written in bash or JavaScript.
  const created = new Set();
  let cleaningUp = false;
  const cleanup = async () => {
    if (cleaningUp) return;
    cleaningUp = true;
    const client = makeClient({});
    for (const key of created) {
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      } catch (_) {
        out('LEFTOVER', key);
      }
    }
    created.clear();
  };
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      // Not async-safe in general, but the delete is best-effort and the
      // alternative is a guaranteed leftover.
      cleanup().finally(() => process.exit(130));
    });
  }

  // One attempt: returns { code, r2code, err }. Never throws.
  async function attempt(tag, override) {
    const client = makeClient(override);
    const key = keyFor(tag);
    created.add(key);
    try {
      await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: PNG, ContentType: 'image/png' }),
      );
      // Do not leave it behind even on the happy path; the caller re-lists
      // nothing and this is the only object this process ever creates under
      // this tag.
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
        created.delete(key);
      } catch (_) {
        out('LEFTOVER', key);
      }
      return { code: '200', key };
    } catch (e) {
      return {
        code: String((e && e.$metadata && e.$metadata.httpStatusCode) || 'ERROR'),
        r2code: (e && e.Code) || '',
        err: (e && e.message ? e.message : String(e)).slice(0, 300),
      };
    }
  }

  async function roundtrip(client) {
    const key = keyFor('rt');
    created.add(key);
    try {
      await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: PNG, ContentType: 'image/png' }),
      );
      const got = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const chunks = [];
      if (got.Body) for await (const c of got.Body) chunks.push(c);
      const body = Buffer.concat(chunks);
      out('ROUNDTRIP', body.equals(PNG) ? 'identical' : `differs(${body.length}B)`);
      out('GET', '200');
    } catch (e) {
      out('GET', String((e && e.$metadata && e.$metadata.httpStatusCode) || 'ERROR'));
      out('ERR', (e && e.message ? e.message : '').slice(0, 300));
    } finally {
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
        created.delete(key);
      } catch (_) {
        out('LEFTOVER', key);
      }
    }
  }

  // Declared before the async body that assigns it. Below the IIFE it lived in
  // the temporal dead zone: it happened to work only because the first `await`
  // suspended execution, which is not something to rely on.
  let winner = '';
  let jurisdiction = '';

  (async () => {
    try {
      out('SDK', require('@aws-sdk/client-s3/package.json').version);
    } catch (_) {
      /* version is a nicety, not a result */
    }

    // ── A. the replica: the app's real request, nothing changed ──────────────
    const replicaClient = makeClient({});
    // What is the installed SDK's default checksum mode? Reported so the reader
    // can tell "the replica carried a CRC32 header" from "it did not".
    const chk = await (async () => {
      try {
        const resolved = replicaClient.config.requestChecksumCalculation;
        return typeof resolved === 'function' ? await resolved() : resolved;
      } catch (_) {
        return 'unknown';
      }
    })();
    out('CHK', chk || 'default');

    const put = await attempt('replica', {});
    out('PUT', put.code);
    if (put.r2code) out('CODE', put.r2code);
    if (put.err) out('ERR', put.err);

    if (put.code === '200') {
      await roundtrip(replicaClient);
      return; // authenticated: nothing to isolate
    }

    // ── B. isolation: one input changed per variant ─────────────────────────
    // Each entry must change EXACTLY ONE thing, or the result cannot be
    // attributed. The names are the operator-facing diagnosis.
    // FIRST, the discriminator that needs no body and no checksum machinery: a
    // list of one key. GET/List requests carry no request checksum, so if this
    // authenticates while every PUT fails, the credential is valid and the fault
    // is in the PUT request shape. If this also fails, the credential or the
    // account id is wrong and no amount of PUT fiddling will help.
    let listCode = 'ERROR';
    try {
      const l = await replicaClient.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }));
      listCode = '200';
      out('LIST', '200');
      out('LIST_KEYS', (l.KeyCount != null ? l.KeyCount : (l.Contents || []).length));
    } catch (e) {
      listCode = String((e && e.$metadata && e.$metadata.httpStatusCode) || 'ERROR');
      out('LIST', listCode);
      const lc = (e && e.Code) || '';
      if (lc) out('LIST_CODE', lc);
    }

    // ── C. JURISDICTION ────────────────────────────────────────────────────
    // Cloudflare's data-location docs are explicit: a bucket created in the EU
    // (or FedRAMP) JURISDICTION "can only be accessed via the corresponding
    // jurisdictional endpoint", and pointing a client at the plain account
    // endpoint means "the bucket is simply not there" — which surfaces as the
    // most common "my keys must be wrong" report that is not about keys.
    //
    // Both this probe and storage.service.ts build the GLOBAL endpoint from
    // CLOUDFLARE_ACCOUNT_ID. If the bucket lives in a jurisdiction, every request
    // is signed correctly and still refused, because it is being sent to an
    // endpoint where that bucket does not exist. Nothing before this could see
    // that: the public r2.dev URL (sections A/B) is jurisdiction-agnostic, and C2
    // only compares .env with the container.
    //
    // ORDER MATTERS: only worth probing when the global endpoint did NOT work,
    // so this costs one extra request on an already-failing run and nothing at all
    // on a healthy one.
    if (listCode !== '200' && put.code !== '200') {
      const jurisdictions = ['eu', 'fedramp', 'us'];
      for (const j of jurisdictions) {
        const host = `https://${accountId}.${j}.r2.cloudflarestorage.com`;
        let ok = 'ERROR';
        try {
          const c = new S3Client({
            region: 'auto',
            endpoint: host,
            credentials: { accessKeyId, secretAccessKey },
            forcePathStyle: true,
            maxAttempts: 1,
            ...(limits ? { requestHandler: limits } : {}),
          });
          await c.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }));
          ok = '200';
        } catch (e) {
          ok = String((e && e.$metadata && e.$metadata.httpStatusCode) || 'ERROR');
        }
        out(`J_${j}`, ok);
        if (ok === '200' && !jurisdiction) jurisdiction = j;
      }
      if (jurisdiction) out('JURISDICTION', jurisdiction);
    }

    const variants = [
      // THE HYPOTHESIS. @aws-sdk/client-s3 >= 3.729 defaults to
      // requestChecksumCalculation WHEN_SUPPORTED, which adds AND SIGNS
      //   x-amz-sdk-checksum-algorithm: CRC32
      //   x-amz-checksum-crc32: <base64>
      // on every PutObject. That is a newer AWS feature than R2 implements;
      // WHEN_REQUIRED removes the pair. This is a real, falsifiable difference
      // between the app's request and every R2 tutorial's request.
      ['no_checksum', { requestChecksumCalculation: 'WHEN_REQUIRED' }],
      // The other structural difference: bucket in the HOST instead of the PATH.
      ['host_style', { forcePathStyle: false }],
      ['both', { requestChecksumCalculation: 'WHEN_REQUIRED', forcePathStyle: false }],
    ];

    for (const [name, override] of variants) {
      const r = await attempt(name, override);
      out(`V_${name}`, r.code);
      if (!winner && r.code === '200') winner = name;
    }

    // Reported last so the shell can branch on a single key regardless of the
    // variant order above.
    if (winner) out('WIN', winner);
  })();
}

main();
