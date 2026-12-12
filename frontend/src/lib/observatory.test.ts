import { describe, expect, it } from "vitest";
import { redactPath } from "./observatory";

describe("redactPath", () => {
  it("replaces a return-link token in the path with :token and keeps the route name", () => {
    expect(redactPath("/returns/flw_ret_4f9c2a7e1b8d6c3f0a9e2b7d5c1f8a4e")).toBe("/returns/:token");
  });

  it("replaces a live-tracking token", () => {
    expect(redactPath("/track/live/Qk3vT9xLm2Pz8RwYc5Hn1JdSa7Ue4Gb0")).toBe("/track/live/:token");
  });

  it("keeps short route segments and tracking numbers for diagnosis", () => {
    expect(redactPath("/shipments/FO-98765")).toBe("/shipments/FO-98765");
    expect(redactPath("/returns")).toBe("/returns");
    expect(redactPath("/")).toBe("/");
  });
});
