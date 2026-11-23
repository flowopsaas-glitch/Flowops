import { describe, expect, it } from "vitest";
import { labelCase, sourceLabel } from "./portCongestionLabel";

describe("labelCase — the wire enum is not the sentence", () => {
  it("sentence-cases every level instead of lowercasing the token", () => {
    // The bug: `.toLowerCase()` rendered "critical congestion".
    expect(labelCase("CRITICAL")).toBe("Critical");
    expect(labelCase("LOW")).toBe("Low");
    expect(labelCase("HIGH")).toBe("High");
  });

  it("calls MEDIUM 'Moderate' — the scale describes congestion", () => {
    expect(labelCase("MEDIUM")).toBe("Moderate");
  });

  it("never returns an empty string for a level it does not know", () => {
    // A new enum member must still render something. A blank where a word
    // belongs reads as "no congestion", which is the one thing this must not
    // imply.
    expect(labelCase("SEVERE")).toBe("Severe");
    expect(labelCase("VERY_HIGH")).toBe("Very high");
  });

  it("answers 'Unknown' for a missing level rather than dropping the clause", () => {
    expect(labelCase(null)).toBe("Unknown");
    expect(labelCase(undefined)).toBe("Unknown");
    expect(labelCase("")).toBe("Unknown");
  });

  it("does not lowercase the rest of a word into a token", () => {
    // Guards the specific regression: a level whose first letter is the only
    // capital must come back title-cased, not flattened.
    expect(labelCase("UNKNOWN")).not.toBe("unknown");
  });
});

describe("sourceLabel — a provider id is not a customer-facing word", () => {
  it("says 'live' for any real provider, never the provider's name", () => {
    expect(sourceLabel("datadocked")).toBe("live");
    expect(sourceLabel("some-future-provider")).toBe("live");
  });

  it("marks the static fallback as a reference figure, not a measurement", () => {
    expect(sourceLabel("static")).toBe("reference only");
  });

  it("does not claim a reading is live when it does not know", () => {
    // The dangerous default would be "live": it would present an unlabelled
    // figure as measured.
    expect(sourceLabel(null)).toBe("unknown");
    expect(sourceLabel(undefined)).toBe("unknown");
  });
});
