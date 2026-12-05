import { IMAGE_LIMITS } from '../../core/parsing/embedded-raster';

export function getPageRasterScale(
  width: number,
  height: number,
  preferredScale: number,
  maxDimension: number,
  maxPixels: number,
): number {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(preferredScale) ||
    !Number.isFinite(maxDimension) ||
    !Number.isFinite(maxPixels) ||
    width <= 0 ||
    height <= 0 ||
    preferredScale <= 0 ||
    maxDimension <= 0 ||
    maxPixels <= 0
  ) {
    return 0;
  }
  const safeMaxDim = Math.min(maxDimension, IMAGE_LIMITS.maxDimension);
  const safeMaxPixels = Math.min(maxPixels, IMAGE_LIMITS.maxPixels);
  return Math.max(
    0,
    Math.min(
      preferredScale,
      safeMaxDim / Math.max(1, width, height),
      Math.sqrt(safeMaxPixels / Math.max(1, width * height)),
    ),
  );
}

/**
 * Computes validated integer canvas dimensions bounded by explicit max edge and pixel caps.
 */
export function computeSafeCanvasSize(
  width: number,
  height: number,
  maxDimension = 4096,
  maxPixels = 8_000_000,
): { width: number; height: number } | null {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    !Number.isFinite(maxDimension) ||
    !Number.isFinite(maxPixels) ||
    maxDimension < 1 ||
    maxPixels < 1
  ) {
    return null;
  }
  const scale = getPageRasterScale(width, height, 1, maxDimension, maxPixels);
  if (scale <= 0) return null;
  let targetW = Math.max(1, Math.floor(width * scale));
  let targetH = Math.max(1, Math.floor(height * scale));
  targetW = Math.min(targetW, Math.floor(maxDimension));
  targetH = Math.min(targetH, Math.floor(maxDimension));
  if (targetW * targetH > maxPixels) {
    const shrink = Math.sqrt(maxPixels / (targetW * targetH));
    targetW = Math.max(1, Math.floor(targetW * shrink));
    targetH = Math.max(1, Math.floor(targetH * shrink));
  }
  if (targetW <= 0 || targetH <= 0 || targetW * targetH > maxPixels) {
    return null;
  }
  return { width: targetW, height: targetH };
}

/** Explicitly releases backing bitmap storage of a temporary HTMLCanvasElement. */
export function releaseCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    // Ignore detached/mock canvas errors in test environments
  }
}
