/** Helpers for validating, resizing, and importing book cover images. */

import { COVER_LIMITS, validateImageDimensionValues, validateRasterBytes } from '../core/parsing/embedded-raster';
import { sanitizeSvgMarkup } from '../core/parsing/sanitize-reader-html';
import { computeSafeCanvasSize, releaseCanvas } from '../formats/engines/page-raster-budget';

export const MAX_COVER_FILE_SIZE = COVER_LIMITS.maxUploadBytes;
const MAX_COVER_EDGE = COVER_LIMITS.thumbnailEdge;
const MAX_COVER_PIXELS = COVER_LIMITS.maxPixels;

export interface CoverImageResult {
  data: string;
  width: number;
  height: number;
  isRemote: boolean;
}

function validateImageDimensions(width: number, height: number): void {
  if (!validateImageDimensionValues(width, height, COVER_LIMITS.maxDimension, MAX_COVER_PIXELS)) {
    throw new Error('This image is too large or malformed to process safely. Choose a smaller image.');
  }
}

async function readImageDimensions(src: string): Promise<{ width: number; height: number }> {
  const image = new Image();
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('Could not load an image from that URL. Check that it is a direct image link.'));
    image.src = src;
  });
  const { naturalWidth: width, naturalHeight: height } = image;
  validateImageDimensions(width, height);
  return { width, height };
}

async function optimizeImage(blob: Blob): Promise<Omit<CoverImageResult, 'isRemote'>> {
  if (blob.size <= 0) {
    throw new Error('This file does not contain a readable image.');
  }
  if (blob.size > MAX_COVER_FILE_SIZE) {
    throw new Error('Choose an image smaller than 20 MB.');
  }
  const declaredType = blob.type?.split(';')[0].trim().toLowerCase() ?? '';
  const normalizedDeclared = declaredType === 'image/jpg' ? 'image/jpeg' : declaredType;
  if (normalizedDeclared && !normalizedDeclared.startsWith('image/')) {
    throw new Error('Choose a supported image file.');
  }

  let decodeBlob: Blob = blob;
  if (normalizedDeclared === 'image/svg+xml') {
    const safeSvg = sanitizeSvgMarkup(await blob.text(), {
      maxBytes: MAX_COVER_FILE_SIZE,
      maxDimension: COVER_LIMITS.maxDimension,
      maxPixels: MAX_COVER_PIXELS,
    });
    if (!safeSvg) {
      throw new Error('This SVG cover contains unsupported or oversized content.');
    }
    decodeBlob = new Blob([safeSvg], { type: 'image/svg+xml' });
  } else {
    const headerSlice = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
    const header = validateRasterBytes(headerSlice, {
      maxBytes: MAX_COVER_FILE_SIZE,
      maxDimension: COVER_LIMITS.maxDimension,
      maxPixels: MAX_COVER_PIXELS,
    });
    if (!header) {
      throw new Error('This file is corrupted, oversized, or not a supported image format.');
    }
    if (normalizedDeclared && normalizedDeclared !== 'image/*' && normalizedDeclared !== header.mime) {
      throw new Error('The image content does not match its declared file type.');
    }
    decodeBlob = normalizedDeclared ? blob : new Blob([blob], { type: header.mime });
  }

  let source: CanvasImageSource;
  let width: number;
  let height: number;
  let releaseSource: () => void = () => {};

  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(decodeBlob);
    source = bitmap;
    width = bitmap.width;
    height = bitmap.height;
    releaseSource = () => bitmap.close();
  } else {
    const objectUrl = URL.createObjectURL(decodeBlob);
    const image = new Image();
    try {
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('This file does not contain a readable image.'));
        image.src = objectUrl;
      });
    } catch (error) {
      URL.revokeObjectURL(objectUrl);
      throw error;
    }
    source = image;
    width = image.naturalWidth;
    height = image.naturalHeight;
    releaseSource = () => URL.revokeObjectURL(objectUrl);
  }

  let canvas: HTMLCanvasElement | undefined;
  try {
    validateImageDimensions(width, height);
    const targetSize = computeSafeCanvasSize(width, height, MAX_COVER_EDGE, MAX_COVER_EDGE * MAX_COVER_EDGE);
    if (!targetSize) {
      throw new Error('This image is too large to process safely. Choose a smaller image.');
    }
    canvas = document.createElement('canvas');
    canvas.width = targetSize.width;
    canvas.height = targetSize.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not prepare this image for the library.');
    context.drawImage(source, 0, 0, targetSize.width, targetSize.height);
    const data = canvas.toDataURL('image/webp', 0.86);
    return { data, width, height };
  } finally {
    releaseCanvas(canvas);
    releaseSource();
  }
}

export async function prepareCoverFile(file: File): Promise<CoverImageResult> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Choose an image file such as JPG, PNG, or WebP.');
  }
  return { ...(await optimizeImage(file)), isRemote: false };
}

export async function importCoverFromUrl(rawUrl: string): Promise<CoverImageResult> {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error('Enter a valid direct image URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use a public HTTP or HTTPS image URL.');
  }

  let response: Response;
  try {
    response = await fetch(url.href, { mode: 'cors', credentials: 'omit' });
  } catch {
    throw new Error('This image host does not allow a local cover copy. Choose another image URL or upload the file.');
  }

  if (!response.ok) {
    throw new Error(`The image could not be downloaded (HTTP ${response.status}).`);
  }
  const contentType = response.headers.get('content-type')?.split(';')[0].trim() ?? '';
  if (!contentType.startsWith('image/')) {
    throw new Error('That link does not point directly to an image.');
  }
  const contentLength = Number(response.headers.get('content-length'));
  if (contentLength > MAX_COVER_FILE_SIZE) {
    throw new Error('Choose an image smaller than 20 MB.');
  }
  if (!response.body) throw new Error('The image response could not be read.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_COVER_FILE_SIZE) {
        await reader.cancel();
        throw new Error('Choose an image smaller than 20 MB.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const blob = new Blob(chunks as BlobPart[], { type: contentType });
  const optimized = await optimizeImage(blob);
  return { ...optimized, isRemote: false };
}

export async function getCoverImageDimensions(src: string): Promise<{ width: number; height: number }> {
  return readImageDimensions(src);
}
