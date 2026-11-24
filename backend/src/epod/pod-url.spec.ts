import { BadRequestException } from '@nestjs/common';
import { validatePodUrl } from './epod.service';

/**
 * POD URLs arrive from the driver app and are shown on the PUBLIC tracking page.
 *
 * `CaptureEpodDto` carries `signatureUrl` and `photoUrls`, and `capture()` writes
 * the first of each into `Waybill.podSignatureUrl` / `podImageUrl` with no
 * validation. `waybill-public.service.ts` then returns those fields on an
 * endpoint that needs no authentication to reach (it gates the DETAIL block
 * behind a share token, but `podDeliveredAt` and the company block are returned
 * regardless, and the token is the same one handed to the customer).
 *
 * So whatever the driver app sends is what a customer's browser is asked to
 * render. `javascript:` there executes in the tracking page's origin, against a
 * session that may still be an authenticated staff cookie. `data:` bypasses
 * every size and content-type check the multipart upload path enforces.
 *
 * These are cheap to get right at the boundary and expensive to discover later,
 * so the rule lives in one exported function and is asserted directly.
 */
describe('validatePodUrl', () => {
  it('accepts an absolute https URL', () => {
    expect(() => validatePodUrl('https://cdn.example.com/pod/1.png', 'signatureUrl')).not.toThrow();
  });

  it('accepts an absolute http URL (self-hosted deployments are frequently plain http)', () => {
    expect(() => validatePodUrl('http://192.168.1.10:9000/pod/1.png', 'signatureUrl')).not.toThrow();
  });

  it('rejects javascript:', () => {
    expect(() => validatePodUrl('javascript:alert(document.cookie)', 'signatureUrl')).toThrow(BadRequestException);
    expect(() => validatePodUrl('JaVaScRiPt:alert(1)', 'signatureUrl')).toThrow(/http\(s\)/);
  });

  it('rejects data: URIs', () => {
    // A data: URL here would let a client write an arbitrarily large blob into
    // the row and carry SVG-with-script into the customer's page.
    expect(() => validatePodUrl('data:image/svg+xml;base64,PHN2Zz4=', 'photoUrls[0]')).toThrow(/http\(s\)/);
  });

  it('rejects file:, ftp: and other schemes', () => {
    for (const url of ['file:///etc/passwd', 'ftp://x/y.png', 'blob:https://x/y']) {
      expect(() => validatePodUrl(url, 'photoUrls[0]')).toThrow(BadRequestException);
    }
  });

  it('rejects a protocol-relative value', () => {
    expect(() => validatePodUrl('//evil.example/x.png', 'signatureUrl')).toThrow(/absolute/);
  });

  it('rejects a relative path', () => {
    expect(() => validatePodUrl('/files/x.png', 'signatureUrl')).toThrow(/absolute/);
    expect(() => validatePodUrl('files/x.png', 'signatureUrl')).toThrow(/absolute/);
  });

  it('rejects a URL carrying credentials', () => {
    expect(() => validatePodUrl('https://u:p@cdn.example.com/x.png', 'signatureUrl')).toThrow(/credentials/);
  });

  it('rejects non-strings and empty values', () => {
    for (const value of [undefined, null, 42, {}, [], '']) {
      expect(() => validatePodUrl(value, 'signatureUrl')).toThrow(BadRequestException);
    }
  });

  it('names the offending field, so a driver sees which input is wrong', () => {
    expect(() => validatePodUrl('javascript:1', 'photoUrls[2]')).toThrow(/photoUrls\[2\]/);
  });
});
