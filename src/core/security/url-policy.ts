import { IMAGE_LIMITS, inspectRasterHeader, validateImageDimensionValues } from '../parsing/embedded-raster';

export type OwnsImageUrl = (url: string) => boolean;

const packageOrigin = 'https://epub.invalid';
const scheme = /^[a-z][a-z\d+.-]*:/i;

// Used by the EPUB cover lookup for legacy manifest spellings.
export const normalizeReaderUrl = (value: string): string =>
  value.replace(/[\t\n\r]/g, '').trim().replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');

function unambiguousUrl(input: string): string | undefined {
  const value = input.trim();
  // Browsers may drop controls or reinterpret a backslash as a slash.
  // oxlint-disable-next-line no-control-regex
  if (!value || /[\x00-\x1f\x7f\\<>"\x60]/.test(input)) return undefined;
  return value;
}

/** A path in a publication namespace. Never use this return value as a resource URL. */
export function epubPackageReference(input: string): string | undefined {
  const value = unambiguousUrl(input);
  if (!value || scheme.test(value) || /^(?:\/\/|[?#])/.test(value)) return undefined;
  const path = value.split(/[?#]/, 1)[0];
  if (/%(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(path)) return undefined;
  try {
    decodeURIComponent(path);
    return value;
  } catch {
    return undefined;
  }
}

export function resolveEpubPackagePath(input: string, sectionPath = '/'): string | undefined {
  const ref = epubPackageReference(input);
  if (!ref) return undefined;
  const base = epubPackageReference(sectionPath) ?? '/';
  return new URL(ref, new URL(base, packageOrigin)).pathname;
}

export function svgFragmentReference(input: string): string | undefined {
  const value = unambiguousUrl(input);
  return value && /^#[^\s#()'"]+$/.test(value) ? value : undefined;
}

export function documentFragmentId(hash: string): string {
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return hash.slice(1);
  }
}

export type DocumentLink = { kind: 'external' | 'mail' | 'internal'; href: string };

export function documentLink(input: string): DocumentLink | undefined {
  const value = unambiguousUrl(input);
  if (!value) return undefined;
  if (value.startsWith('#') || epubPackageReference(value)) return { kind: 'internal', href: value };

  try {
    const url = new URL(value);
    if (/^https?:\/\/[^/\s]/i.test(value) &&
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        !url.username && !url.password) {
      return { kind: 'external', href: url.href };
    }
    if (url.protocol === 'mailto:' && url.pathname && !value.startsWith('mailto://') &&
        !/%0[ad]/i.test(value) && !url.pathname.startsWith('/')) {
      return { kind: 'mail', href: url.href };
    }
  } catch {
    // URLs with unknown or invalid syntax are unavailable in the reader.
  }
  return undefined;
}

export function ownedImageBlobUrl(input: string, ownsBlob?: OwnsImageUrl): string | undefined {
  if (!input.startsWith('blob:') || unambiguousUrl(input) !== input || !ownsBlob?.(input)) return undefined;
  try {
    const url = new URL(input);
    const origin = globalThis.location?.origin;
    if (!origin || url.origin !== origin || url.search || url.hash) return undefined;
    const prefix = origin + '/';
    if (url.pathname.startsWith(prefix) && /^[a-z0-9-]+$/i.test(url.pathname.slice(prefix.length))) {
      return url.href;
    }
  } catch {
    // The owner must supply an actual Blob URL.
  }
  return undefined;
}

export function rasterDataUrl(
  input: string,
  options?: { maxDimension?: number; maxPixels?: number; maxBytes?: number },
): string | undefined {
  const match = /^data:(image\/(?:png|jpeg|gif|webp|bmp|avif));base64,/i.exec(input);
  if (!match) return undefined;
  const payloadStart = match[0].length;
  const payloadLength = input.length - payloadStart;
  if (
    payloadLength < 4 ||
    payloadLength % 4 === 1 ||
    (input.endsWith('=') && payloadLength % 4 !== 0) ||
    !/^[a-z\d+/]+={0,2}$/i.test(input.slice(payloadStart))
  ) {
    return undefined;
  }
  const maxBytes = options?.maxBytes ?? IMAGE_LIMITS.maxEmbeddedBytes;
  if (Math.floor((payloadLength * 3) / 4) > maxBytes) return undefined;
  try {
    const encodedSlice =
      payloadLength <= 128
        ? input.slice(payloadStart)
        : input.slice(payloadStart, payloadStart + 128);
    const prefix = atob(encodedSlice);
    const bytes = Uint8Array.from(prefix, (character) => character.charCodeAt(0));
    const header = inspectRasterHeader(bytes);
    if (!header || header.mime !== match[1].toLowerCase()) return undefined;
    if (header.width !== undefined && header.height !== undefined) {
      if (
        !validateImageDimensionValues(
          header.width,
          header.height,
          options?.maxDimension ?? IMAGE_LIMITS.maxDimension,
          options?.maxPixels ?? IMAGE_LIMITS.maxPixels,
        )
      ) {
        return undefined;
      }
    }
    return input;
  } catch {
    return undefined;
  }
}

/** The owner's SVG data URLs are for image contexts only. */
export function embeddedImageUrl(input: string, ownsUrl?: OwnsImageUrl): string | undefined {
  if (input.startsWith('data:image/svg+xml;base64,') && ownsUrl?.(input)) return input;
  return rasterDataUrl(input) ?? ownedImageBlobUrl(input, ownsUrl);
}
