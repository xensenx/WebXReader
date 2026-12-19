import { ParserBudget, ParserResourceError } from '../security/resource-budget';
import { ZIP_LIMITS } from './archive-size-limits';
import { bytesToBase64 } from './base64';
import { primaryAvifExtent } from './avif-metadata';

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

/** Metadata walks are bounded independently of the encoded payload size. */
export const IMAGE_METADATA_LIMITS = { jpegMarkers: 4096, animationBlocks: 65536 } as const;

export interface RasterValidationOptions {
  maxBytes?: number;
  maxDimension?: number;
  maxPixels?: number;
  maxAnimatedFrames?: number;
  maxAnimatedPixels?: number;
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
 * Inspects structural metadata, never compressed pixels. Callers pass complete
 * size-bounded bytes before browser decoding: a signature alone is insufficient.
 * JPEG walks at most 4096 markers; PNG/GIF/WebP walk at most 65536 blocks;
 * AVIF walks at most 4096 boxes. Browser decoder and GPU memory remain outside
 * this structural inspection boundary.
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

    while (offset + 3 < bytes.length && steps++ < IMAGE_METADATA_LIMITS.jpegMarkers) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) break;
      const marker = bytes[offset++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
      if (offset + 2 > bytes.length) return null;
      const segmentLength = view.getUint16(offset, false);
      if (segmentLength < 2) return null;
      if (offset + segmentLength > bytes.length) return null;

      const payload = offset + 2;
      if (marker === 0xe1 && segmentLength >= 14 && readAscii(bytes, payload, payload + 6) === 'Exif\0\0') {
        try {
          const tiffStart = payload + 6;
          if (tiffStart + 8 <= payload - 2 + segmentLength) {
            const le = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
            const be = bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d;
            if (le || be) {
              const ifd0 = view.getUint32(tiffStart + 4, le);
              if (tiffStart + ifd0 + 2 <= offset + segmentLength) {
                const count = Math.min(view.getUint16(tiffStart + ifd0, le), 128);
                let entryOffset = tiffStart + ifd0 + 2;
                for (let i = 0; i < count && entryOffset + 12 <= offset + segmentLength; i++) {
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
        if (rawWidth !== undefined || rawHeight !== undefined) return null;
        rawHeight = view.getUint16(payload + 1, false);
        rawWidth = view.getUint16(payload + 3, false);
        if (rawWidth === 0 || rawHeight === 0) return null;
      }
      offset += segmentLength;
    }

    if (steps > IMAGE_METADATA_LIMITS.jpegMarkers && offset + 3 < bytes.length) return null;
    if (rawWidth !== undefined && rawHeight !== undefined) {
      const transposed = orientation >= 5 && orientation <= 8;
      return { mime: 'image/jpeg', width: transposed ? rawHeight : rawWidth, height: transposed ? rawWidth : rawHeight };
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
    let offset = 8;
    let steps = 0;
    let declaredFrames: number | undefined;
    let frames = 0;
    let animatedPixels = 0;
    let complete = false;
    while (offset + 12 <= bytes.length && steps++ < IMAGE_METADATA_LIMITS.animationBlocks) {
      const length = view.getUint32(offset, false);
      const type = readAscii(bytes, offset + 4, offset + 8);
      if (length > bytes.length - offset - 12) return null;
      const body = offset + 8;
      if (type === 'acTL') {
        if (declaredFrames !== undefined || length !== 8) return null;
        declaredFrames = view.getUint32(body, false);
        if (!declaredFrames) return null;
      } else if (type === 'fcTL') {
        if (declaredFrames === undefined || length !== 26) return null;
        const fw = view.getUint32(body + 4, false);
        const fh = view.getUint32(body + 8, false);
        const x = view.getUint32(body + 12, false);
        const y = view.getUint32(body + 16, false);
        if (!fw || !fh || fw > width || fh > height || x > width - fw || y > height - fh) return null;
        frames++;
        animatedPixels += fw * fh;
        if (!Number.isSafeInteger(animatedPixels)) return null;
      } else if (type === 'IEND') {
        if (length !== 0) return null;
        complete = true;
        break;
      }
      offset += length + 12;
    }
    if (declaredFrames !== undefined) {
      if (!complete || frames !== declaredFrames || steps >= IMAGE_METADATA_LIMITS.animationBlocks) return null;
      return { mime: 'image/png', width, height, frames, animatedPixels };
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
    let complete = false;
    if (bytes.length >= 13) {
      const packed = bytes[10];
      const gctSize = packed & 0x80 ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
      let offset = 13 + gctSize;
      const maxSteps = IMAGE_METADATA_LIMITS.animationBlocks;
      let steps = 0;
      while (offset < bytes.length && steps++ < maxSteps) {
        const block = bytes[offset++];
        if (block === 0x3b) { complete = true; break; } // trailer
        if (block === 0x2c) {
          if (offset + 9 > bytes.length) break;
          const fw = view.getUint16(offset + 4, true);
          const fh = view.getUint16(offset + 6, true);
          const lctPacked = bytes[offset + 8];
          const lctSize = lctPacked & 0x80 ? 3 * (1 << ((lctPacked & 0x07) + 1)) : 0;
          if (fw === 0 || fh === 0 || view.getUint16(offset, true) + fw > width ||
              view.getUint16(offset + 2, true) + fh > height) return null;
          frames++;
          animatedPixels += fw * fh;
          if (frames > IMAGE_LIMITS.maxAnimatedFrames || animatedPixels > IMAGE_LIMITS.maxAnimatedPixels) {
            break;
          }
          if (offset + 9 + lctSize + 1 > bytes.length) return null;
          offset += 9 + lctSize + 1; // descriptor + LCT + LZW min code size
          while (offset < bytes.length && steps++ < maxSteps) {
            const subLen = bytes[offset++];
            if (subLen === 0) break;
            if (offset + subLen > bytes.length) return null;
            offset += subLen;
          }
        } else if (block === 0x21) {
          if (offset >= bytes.length) break;
          offset++; // skip label
          while (offset < bytes.length && steps++ < maxSteps) {
            const subLen = bytes[offset++];
            if (subLen === 0) break;
            if (offset + subLen > bytes.length) return null;
            offset += subLen;
          }
        } else {
          return null;
        }
      }
    }

    if (!complete) return null;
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
      if (bytes.length < 30 || view.getUint32(16, true) !== 10) return null;
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      if (width === 0 || height === 0) return null;
      let frames = 1;
      let animatedPixels = width * height;
      if ((bytes[20] & 0x02) !== 0) {
        const riffEnd = 8 + view.getUint32(4, true);
        if (riffEnd > bytes.length || riffEnd < 30) return null;
        let pos = 12 + 8 + view.getUint32(16, true);
        if (pos % 2 === 1) pos++;
        frames = 0;
        animatedPixels = 0;
        let steps = 0;
        while (pos + 8 <= riffEnd && steps++ < IMAGE_METADATA_LIMITS.animationBlocks) {
          const cid = readAscii(bytes, pos, pos + 4);
          const clen = view.getUint32(pos + 4, true);
          if (clen > riffEnd - pos - 8) return null;
          if (cid === 'ANMF') {
            if (clen < 16 || pos + 24 > riffEnd) return null;
            const x = 2 * (bytes[pos + 8] | (bytes[pos + 9] << 8) | (bytes[pos + 10] << 16));
            const y = 2 * (bytes[pos + 11] | (bytes[pos + 12] << 8) | (bytes[pos + 13] << 16));
            const fw = 1 + (bytes[pos + 14] | (bytes[pos + 15] << 8) | (bytes[pos + 16] << 16));
            const fh = 1 + (bytes[pos + 17] | (bytes[pos + 18] << 8) | (bytes[pos + 19] << 16));
            if (fw > width || fh > height || x > width - fw || y > height - fh) return null;
            frames++;
            animatedPixels += fw * fh;
            if (frames > IMAGE_LIMITS.maxAnimatedFrames || animatedPixels > IMAGE_LIMITS.maxAnimatedPixels) {
              break;
            }
          }
          const step = 8 + clen + (clen % 2);
          if (step > riffEnd - pos) return null;
          pos += step;
        }
        if (pos !== riffEnd || frames === 0 || steps >= IMAGE_METADATA_LIMITS.animationBlocks) return null;
      }
      return { mime: 'image/webp', width, height, frames: frames || 1, animatedPixels: animatedPixels || width * height };
    }
    return null;
  }

  // AVIF: require an unambiguous primary-item extent. Sequence brands require
  // timeline accounting that this parser cannot establish, so they are omitted.
  if (bytes.length >= 16 && readAscii(bytes, 4, 8) === 'ftyp') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ftypSize = view.getUint32(0, false);
    if (ftypSize < 16 || ftypSize > bytes.length || ftypSize % 4 !== 0) return null;
    let isAvif = false;
    let sequence = false;
    for (let pos = 8; pos + 4 <= ftypSize; pos += 4) {
      if (pos === 12) continue; // minor version, not a brand
      const brand = readAscii(bytes, pos, pos + 4);
      if (brand === 'avif') isAvif = true;
      if (brand === 'avis') sequence = true;
    }
    if (!isAvif || sequence) return null;
    const extent = primaryAvifExtent(bytes);
    return extent ? { mime: 'image/avif', ...extent } : null;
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

  if (header.width === undefined || header.height === undefined) {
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

export function validateReaderImage(bytes: Uint8Array) {
  return validateRasterBytes(bytes, {
    maxBytes: Math.max(bytes.byteLength, 65_536),
    maxDimension: IMAGE_LIMITS.maxDimension,
    maxPixels: IMAGE_LIMITS.maxPixels,
  });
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
