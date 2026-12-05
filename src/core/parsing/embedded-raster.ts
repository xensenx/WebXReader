import { ParserBudget, ParserResourceError } from '../security/resource-budget';
import { bytesToBase64, ZIP_LIMITS } from './zip-budget';

const MEGABYTE = 1024 * 1024;

/** Shared validation limits for ordinary document, comic, and standalone images. */
export const IMAGE_LIMITS = {
  maxDimension: 16_384,
  maxPixels: 64_000_000,
  maxAnimatedFrames: 2_000,
  maxAnimatedPixels: 256_000_000,
  maxEmbeddedBytes: 10 * MEGABYTE,
  cumulativeEmbeddedBytes: 24 * MEGABYTE,
} as const;

/** Shared validation limits for persisted covers and cover thumbnails. */
export const COVER_LIMITS = {
  maxDimension: 16_384,
  maxPixels: 40_000_000,
  maxArchiveBytes: ZIP_LIMITS.coverBytes,
  maxUploadBytes: 20 * MEGABYTE,
  thumbnailEdge: 1200,
} as const;

export interface RasterHeaderInfo {
  mime: string;
  width?: number;
  height?: number;
  frames?: number;
  animatedPixels?: number;
}

export interface RasterValidationOptions {
  maxBytes?: number;
  maxDimension?: number;
  maxPixels?: number;
  maxAnimatedFrames?: number;
  maxAnimatedPixels?: number;
  requireDimensions?: boolean;
  budget?: ParserBudget;
}

const DIB_HEADER_SIZES = new Set([12, 40, 52, 56, 108, 124]);

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  if (start < 0 || end > bytes.length || end < start) return '';
  return String.fromCharCode(...bytes.subarray(start, end));
}

function isValidPngBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
}

export function validateImageDimensionValues(
  width: number,
  height: number,
  maxDimension: number = IMAGE_LIMITS.maxDimension,
  maxPixels: number = IMAGE_LIMITS.maxPixels,
): boolean {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return false;
  }
  if (width > maxDimension || height > maxDimension) {
    return false;
  }
  return width <= Math.floor(maxPixels / height);
}

/**
 * Inspects binary signature and structural header dimensions for supported raster formats.
 * Returns null if the signature or parsed header structure is invalid/corrupted.
 */
export function inspectRasterHeader(bytes: Uint8Array): RasterHeaderInfo | null {
  if (!bytes || bytes.length < 3) return null;

  // JPEG (SOI + optional SOF / EXIF orientation inspection)
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    if (bytes.length === 3) return { mime: 'image/jpeg' };
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 2;
    let orientation = 1;
    let rawWidth: number | undefined;
    let rawHeight: number | undefined;
    let steps = 0;

    while (offset + 3 < bytes.length && steps++ < 4096) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) break;
      const marker = bytes[offset++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
      if (offset + 2 > bytes.length) break;
      const segmentLength = view.getUint16(offset, false);
      if (segmentLength < 2) return null;
      if (offset + segmentLength > bytes.length) break;

      const payload = offset + 2;
      if (marker === 0xe1 && segmentLength >= 14 && readAscii(bytes, payload, payload + 6) === 'Exif\0\0') {
        try {
          const tiffStart = payload + 6;
          if (tiffStart + 8 <= payload - 2 + segmentLength) {
            const le = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
            const be = bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d;
            if (le || be) {
              const ifd0 = view.getUint32(tiffStart + 4, le);
              if (tiffStart + ifd0 + 2 <= bytes.length) {
                const count = Math.min(view.getUint16(tiffStart + ifd0, le), 128);
                let entryOffset = tiffStart + ifd0 + 2;
                for (let i = 0; i < count && entryOffset + 12 <= bytes.length; i++) {
                  if (view.getUint16(entryOffset, le) === 0x0112) {
                    orientation = view.getUint16(entryOffset + 8, le);
                    break;
                  }
                  entryOffset += 12;
                }
              }
            }
          }
        } catch {
          // Ignore non-fatal EXIF orientation metadata
        }
      }

      const isSof =
        marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3 ||
        marker === 0xc5 || marker === 0xc6 || marker === 0xc7 ||
        marker === 0xc9 || marker === 0xca || marker === 0xcb ||
        marker === 0xcd || marker === 0xce || marker === 0xcf;
      if (isSof) {
        if (segmentLength < 7 || payload + 6 > bytes.length) return null;
        rawHeight = view.getUint16(payload + 1, false);
        rawWidth = view.getUint16(payload + 3, false);
        if (rawWidth === 0 || rawHeight === 0) return null;
        const transposed = orientation >= 5 && orientation <= 8;
        return {
          mime: 'image/jpeg',
          width: transposed ? rawHeight : rawWidth,
          height: transposed ? rawWidth : rawHeight,
        };
      }
      offset += segmentLength;
    }

    return { mime: 'image/jpeg' };
  }

  // PNG
  if (bytes.length >= 8 && bytes[0] === 0x89 && readAscii(bytes, 1, 8) === 'PNG\r\n\x1a\n') {
    if (bytes.length < 24) {
      return { mime: 'image/png' };
    }
    if (bytes.length < 26) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ihdrLength = view.getUint32(8, false);
    if (ihdrLength !== 13 || readAscii(bytes, 12, 16) !== 'IHDR') return null;
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    const bitDepth = bytes[24];
    const colorType = bytes[25];
    if (width === 0 || height === 0 || !isValidPngBitDepth(colorType, bitDepth)) {
      return null;
    }
    return { mime: 'image/png', width, height };
  }

  // GIF
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(readAscii(bytes, 0, 6))) {
    if (bytes.length < 10) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    if (width === 0 || height === 0) return null;

    let frames = 0;
    let animatedPixels = 0;
    if (bytes.length >= 13) {
      const packed = bytes[10];
      const gctSize = packed & 0x80 ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
      let offset = 13 + gctSize;
      const maxSteps = 8192;
      let steps = 0;
      while (offset < bytes.length && steps++ < maxSteps) {
        const block = bytes[offset++];
        if (block === 0x3b) break; // trailer
        if (block === 0x2c) {
          if (offset + 9 > bytes.length) break;
          const fw = view.getUint16(offset + 4, true);
          const fh = view.getUint16(offset + 6, true);
          const lctPacked = bytes[offset + 8];
          const lctSize = lctPacked & 0x80 ? 3 * (1 << ((lctPacked & 0x07) + 1)) : 0;
          if (fw === 0 || fh === 0) return null;
          frames++;
          animatedPixels += fw * fh;
          if (frames > IMAGE_LIMITS.maxAnimatedFrames || animatedPixels > IMAGE_LIMITS.maxAnimatedPixels) {
            break;
          }
          offset += 9 + lctSize + 1; // descriptor + LCT + LZW min code size
          while (offset < bytes.length && steps++ < maxSteps) {
            const subLen = bytes[offset++];
            if (subLen === 0) break;
            offset += subLen;
          }
        } else if (block === 0x21) {
          if (offset >= bytes.length) break;
          offset++; // skip label
          while (offset < bytes.length && steps++ < maxSteps) {
            const subLen = bytes[offset++];
            if (subLen === 0) break;
            offset += subLen;
          }
        } else {
          break;
        }
      }
    }

    return {
      mime: 'image/gif',
      width,
      height,
      frames: frames || 1,
      animatedPixels: animatedPixels || width * height,
    };
  }

  // WebP
  if (bytes.length >= 12 && readAscii(bytes, 0, 4) === 'RIFF' && readAscii(bytes, 8, 12) === 'WEBP') {
    if (bytes.length < 20) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunk = readAscii(bytes, 12, 16);
    if (chunk === 'VP8 ') {
      if (bytes.length < 30) return null;
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      if (width === 0 || height === 0) return null;
      return { mime: 'image/webp', width, height };
    }
    if (chunk === 'VP8L') {
      if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return { mime: 'image/webp', width, height };
    }
    if (chunk === 'VP8X') {
      if (bytes.length < 30) return null;
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      if (width === 0 || height === 0) return null;
      let frames = 1;
      let animatedPixels = width * height;
      if ((bytes[20] & 0x02) !== 0) {
        let pos = 12 + 8 + view.getUint32(16, true);
        if (pos % 2 === 1) pos++;
        frames = 0;
        animatedPixels = 0;
        let steps = 0;
        while (pos + 8 <= bytes.length && steps++ < 4096) {
          const cid = readAscii(bytes, pos, pos + 4);
          const clen = view.getUint32(pos + 4, true);
          if (cid === 'ANMF' && pos + 24 <= bytes.length) {
            const fw = 1 + (bytes[pos + 20] | (bytes[pos + 21] << 8) | (bytes[pos + 22] << 16));
            const fh = 1 + (bytes[pos + 23] | (bytes[pos + 24] << 8) | (bytes[pos + 25] << 16));
            frames++;
            animatedPixels += fw * fh;
            if (frames > IMAGE_LIMITS.maxAnimatedFrames || animatedPixels > IMAGE_LIMITS.maxAnimatedPixels) {
              break;
            }
          }
          const step = 8 + clen + (clen % 2);
          if (step <= 8) break;
          pos += step;
        }
      }
      return { mime: 'image/webp', width, height, frames: frames || 1, animatedPixels: animatedPixels || width * height };
    }
    return null;
  }

  // AVIF (ISO-BMFF ftyp box + optional ispe dimension box)
  if (bytes.length >= 16 && readAscii(bytes, 4, 8) === 'ftyp') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ftypSize = view.getUint32(0, false);
    if (ftypSize < 16 || ftypSize > Math.max(bytes.length, 64)) return null;
    const majorBrand = readAscii(bytes, 8, 12);
    let isAvif = majorBrand === 'avif' || majorBrand === 'avis';
    const brandEnd = Math.min(bytes.length, ftypSize);
    for (let pos = 16; pos + 4 <= brandEnd; pos += 4) {
      const compat = readAscii(bytes, pos, pos + 4);
      if (compat === 'avif' || compat === 'avis') {
        isAvif = true;
        break;
      }
    }
    if (!isAvif) return null;

    // Locate optional `ispe` box inside meta -> iprp -> ipco within the header prefix.
    const scanLimit = Math.min(bytes.length, 65536);
    const scanBoxes = (start: number, end: number, depth: number): { width: number; height: number } | undefined => {
      if (depth > 5) return undefined;
      let pos = start;
      let count = 0;
      while (pos + 8 <= end && count++ < 128) {
        let size = view.getUint32(pos, false);
        const type = readAscii(bytes, pos + 4, pos + 8);
        let headerLen = 8;
        if (size === 1 && pos + 16 <= end) {
          const hi = view.getUint32(pos + 8, false);
          const lo = view.getUint32(pos + 12, false);
          size = hi * 0x100000000 + lo;
          headerLen = 16;
        } else if (size === 0) {
          size = end - pos;
        }
        if (!Number.isSafeInteger(size) || size < headerLen || pos + size > end) break;
        const bodyStart = pos + headerLen;
        if (type === 'ispe' && size >= headerLen + 12) {
          const width = view.getUint32(bodyStart + 4, false);
          const height = view.getUint32(bodyStart + 8, false);
          return { width, height };
        }
        if (type === 'meta' && size >= headerLen + 4) {
          const hit = scanBoxes(bodyStart + 4, pos + size, depth + 1);
          if (hit) return hit;
        } else if (type === 'iprp' || type === 'ipco') {
          const hit = scanBoxes(bodyStart, pos + size, depth + 1);
          if (hit) return hit;
        }
        pos += size;
      }
      return undefined;
    };

    const dims = scanBoxes(0, scanLimit, 0);
    if (dims) {
      if (dims.width === 0 || dims.height === 0) return null;
      return { mime: 'image/avif', width: dims.width, height: dims.height };
    }
    return { mime: 'image/avif' };
  }

  // BMP (require DIB header)
  if (bytes.length >= 26 && readAscii(bytes, 0, 2) === 'BM') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const dibSize = view.getUint32(14, true);
    if (!DIB_HEADER_SIZES.has(dibSize)) return null;
    if (dibSize === 12) {
      const width = view.getUint16(18, true);
      const height = view.getUint16(20, true);
      if (width === 0 || height === 0) return null;
      return { mime: 'image/bmp', width, height };
    }
    const width = view.getInt32(18, true);
    const rawHeight = view.getInt32(22, true);
    if (width <= 0 || rawHeight === 0 || rawHeight === -0x80000000) return null;
    return { mime: 'image/bmp', width, height: Math.abs(rawHeight) };
  }

  return null;
}

export function detectRasterMimeType(bytes: Uint8Array): string | undefined {
  return inspectRasterHeader(bytes)?.mime;
}

/**
 * Validates raster byte length, container structure, dimensions, and frame/pixel budgets.
 */
export function validateRasterBytes(
  bytes: Uint8Array | null,
  options: RasterValidationOptions = {},
): RasterHeaderInfo | undefined {
  if (!bytes || bytes.length === 0) return undefined;
  const maxBytes = options.maxBytes ?? COVER_LIMITS.maxArchiveBytes;
  const maxDimension = options.maxDimension ?? IMAGE_LIMITS.maxDimension;
  const maxPixels = options.maxPixels ?? IMAGE_LIMITS.maxPixels;
  const maxAnimatedFrames = options.maxAnimatedFrames ?? IMAGE_LIMITS.maxAnimatedFrames;
  const maxAnimatedPixels = options.maxAnimatedPixels ?? IMAGE_LIMITS.maxAnimatedPixels;

  if (bytes.length > maxBytes) return undefined;
  const header = inspectRasterHeader(bytes);
  if (!header) return undefined;

  if (options.requireDimensions && (header.width === undefined || header.height === undefined) && header.mime !== 'image/avif') {
    return undefined;
  }

  if (header.width !== undefined && header.height !== undefined) {
    if (!validateImageDimensionValues(header.width, header.height, maxDimension, maxPixels)) {
      return undefined;
    }
  }

  if (header.frames !== undefined && header.frames > maxAnimatedFrames) {
    return undefined;
  }
  if (header.animatedPixels !== undefined && header.animatedPixels > maxAnimatedPixels) {
    return undefined;
  }

  if (options.budget && header.width !== undefined && header.height !== undefined) {
    const estimatedRgba = header.width * header.height * 4;
    if (Number.isSafeInteger(estimatedRgba)) {
      try {
        options.budget.check('allocations', estimatedRgba);
      } catch (err) {
        if (err instanceof ParserResourceError) return undefined;
        throw err;
      }
    }
  }

  return header;
}

export function embeddedRasterUrl(
  bytes: Uint8Array | null,
  beforeEncode?: (chars: number) => void,
  options: RasterValidationOptions = {},
): string | undefined {
  const header = validateRasterBytes(bytes, {
    maxBytes: options.maxBytes ?? COVER_LIMITS.maxArchiveBytes,
    maxDimension: options.maxDimension ?? IMAGE_LIMITS.maxDimension,
    maxPixels: options.maxPixels ?? IMAGE_LIMITS.maxPixels,
    budget: options.budget,
  });
  if (!bytes || !header) return undefined;
  const prefix = `data:${header.mime};base64,`;
  beforeEncode?.(prefix.length + Math.ceil(bytes.length / 3) * 4);
  return prefix + bytesToBase64(bytes);
}
