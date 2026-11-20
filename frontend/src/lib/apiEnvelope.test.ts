import { describe, it, expect } from "vitest";
import { unwrapApiPayload } from "./apiEnvelope";

/**
 * The envelope rule, on its own.
 *
 * Everything here is a shape the API really returns (see
 * `backend/src/public-tools/public-tools.wire.spec.ts`, which boots the real
 * controller and prints the same bodies). The point of testing it in isolation
 * is that four different surfaces depend on it — the public tools, the customer
 * portal, the owner commercial console and the owner session — and a rule
 * duplicated four times is a rule that drifts four times.
 */

describe("unwrapApiPayload", () => {
  it("returns the payload out of the API envelope", () => {
    expect(
      unwrapApiPayload({
        statusCode: 200,
        message: "success",
        data: { results: [{ code: "8517.13" }] },
      }),
    ).toEqual({ results: [{ code: "8517.13" }] });
  });

  it("keeps a 201-envelope's payload", () => {
    // POSTs answer 201, and the envelope reports it. The payload is still `data`.
    expect(
      unwrapApiPayload({ statusCode: 201, message: "success", data: { lines: [1] } }),
    ).toEqual({ lines: [1] });
  });

  it("passes a bare body through untouched", () => {
    // An older gateway, or a proxy that flattens. Nothing may break.
    expect(unwrapApiPayload({ results: [1, 2] })).toEqual({ results: [1, 2] });
  });

  it("does not mistake a payload's own `data` key for the envelope", () => {
    // Only `statusCode` + `message` together mean "this is the wrapper".
    const payload = { data: "the thing the caller asked for", total: 3 };
    expect(unwrapApiPayload(payload)).toEqual(payload);
  });

  it("returns an array body as-is", () => {
    // The HS endpoint once answered a bare array; code that survived that skew
    // must keep working.
    expect(unwrapApiPayload([{ code: "8517.13" }])).toEqual([{ code: "8517.13" }]);
  });

  it("returns null for null, and does not invent a payload", () => {
    expect(unwrapApiPayload(null)).toBeNull();
    expect(unwrapApiPayload(undefined)).toBeNull();
  });

  it("keeps primitives rather than turning them into objects", () => {
    expect(unwrapApiPayload("ok")).toBe("ok");
    expect(unwrapApiPayload(7)).toBe(7);
  });

  it("returns null when the envelope carries no data", () => {
    expect(unwrapApiPayload({ statusCode: 200, message: "success" })).toBeNull();
    expect(unwrapApiPayload({ statusCode: 200, message: "success", data: null })).toBeNull();
  });
});
