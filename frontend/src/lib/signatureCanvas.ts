/**
 * Pure canvas bounding-box trimmer for POD signatures.
 *
 * Replaces `react-signature-canvas`'s `getTrimmedCanvas()` because the
 * upstream dependency `trim-canvas` ships a UMD bundle whose `__esModule`
 * interop breaks under Vite/esbuild (`import_trim_canvas.default is not a
 * function`). This pure implementation avoids any CJS/ESM runtime mismatch and
 * returns the original canvas unchanged if empty, 0-sized, or without a 2D
 * context (such as jsdom without canvas).
 */
export function trimSignatureCanvas(source: HTMLCanvasElement): HTMLCanvasElement {
  const { width, height } = source;
  if (width <= 0 || height <= 0) return source;

  const ctx = source.getContext("2d");
  if (!ctx) return source;

  const pixels = ctx.getImageData(0, 0, width, height).data;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = pixels[(y * width + x) * 4 + 3];
      if (alpha > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return source;
  }

  const trimmedWidth = maxX - minX + 1;
  const trimmedHeight = maxY - minY + 1;
  const copy = document.createElement("canvas");
  copy.width = trimmedWidth;
  copy.height = trimmedHeight;

  const copyCtx = copy.getContext("2d");
  if (!copyCtx) return source;

  const cropped = ctx.getImageData(minX, minY, trimmedWidth, trimmedHeight);
  copyCtx.putImageData(cropped, 0, 0);
  return copy;
}
