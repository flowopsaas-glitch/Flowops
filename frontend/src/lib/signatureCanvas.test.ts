import { describe, expect, it, vi } from "vitest";
import { trimSignatureCanvas } from "./signatureCanvas";

describe("trimSignatureCanvas", () => {
  it("crops transparent margins around drawn signature pixels", () => {
    const src = document.createElement("canvas");
    src.width = 6;
    src.height = 5;

    // 6x5 RGBA buffer; draw opaque pixels at (2,1) .. (4,3) -> expected 3x3 crop
    const rgba = new Uint8ClampedArray(6 * 5 * 4);
    const setOpaque = (x: number, y: number) => {
      const i = (y * 6 + x) * 4;
      rgba[i] = 15;
      rgba[i + 1] = 23;
      rgba[i + 2] = 42;
      rgba[i + 3] = 255;
    };
    setOpaque(2, 1);
    setOpaque(4, 3);

    const putSpy = vi.fn();
    const srcCtx = {
      getImageData: vi.fn((sx: number, sy: number, sw: number, sh: number) => {
        if (sx === 0 && sy === 0 && sw === 6 && sh === 5) {
          return { data: rgba, width: 6, height: 5 } as ImageData;
        }
        return { data: new Uint8ClampedArray(sw * sh * 4), width: sw, height: sh } as ImageData;
      }),
    };
    const origGetContext = src.getContext.bind(src);
    src.getContext = ((type: string) =>
      type === "2d" ? (srcCtx as unknown as CanvasRenderingContext2D) : origGetContext(type)) as typeof src.getContext;

    const origCreate = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = origCreate(tag);
      if (tag === "canvas") {
        el.getContext = (() => ({ putImageData: putSpy }) as unknown as CanvasRenderingContext2D) as typeof el.getContext;
      }
      return el;
    });

    const out = trimSignatureCanvas(src);
    expect(out).not.toBe(src);
    expect(out.width).toBe(3);
    expect(out.height).toBe(3);
    expect(srcCtx.getImageData).toHaveBeenCalledWith(2, 1, 3, 3);
    expect(putSpy).toHaveBeenCalledTimes(1);

    createSpy.mockRestore();
  });

  it("returns the original canvas when completely transparent or 0-sized", () => {
    const empty = document.createElement("canvas");
    empty.width = 0;
    empty.height = 0;
    expect(trimSignatureCanvas(empty)).toBe(empty);

    const blank = document.createElement("canvas");
    blank.width = 4;
    blank.height = 4;
    blank.getContext = (() => ({
      getImageData: () => ({ data: new Uint8ClampedArray(4 * 4 * 4) }),
    }) as unknown as CanvasRenderingContext2D) as typeof blank.getContext;
    expect(trimSignatureCanvas(blank)).toBe(blank);
  });
});
