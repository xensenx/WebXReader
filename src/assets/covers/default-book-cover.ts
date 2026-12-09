import type { Book, BookFormat } from '../../types/book';
import { MAX_SVG_BYTES, sanitizeSvgMarkup } from '../../core/parsing/sanitize-reader-html';
import { COVER_LIMITS } from '../../core/parsing/embedded-raster';
import { base64ToBytes, bytesToBase64 } from '../../core/parsing/base64';
import { rasterDataUrl } from '../../core/security/url-policy';

const coverFilenames = {
  azw3: 'azw3', cb7: 'cb7', cbr: 'cbr', cbz: 'cbz', djvu: 'djvu',
  doc: 'doc', docx: 'docx', epub: 'epub', fb2: 'fb2', html: 'html',
  jpeg: 'jpeg', markdown: 'md', mht: 'mht', mobi: 'mobi', pdf: 'pdf',
  png: 'png', rar: 'rar', rtf: 'rtf', txt: 'txt', zip: 'zip',
} satisfies Record<BookFormat, string>;

const legacySvgPrefix = 'data:image/svg+xml;utf8,';
// Previous app versions persisted four built-in covers as encoded SVG.
// Fingerprint their normalized markup without shipping the old assets.
const legacyCoverFingerprints = new Map([
  [4814, 0x65bd424c],
  [4815, 0x6eef5432],
  [5445, 0x4bf92ebf],
  [5449, 0xf88a3b24],
  [5452, 0x0abfe2b8],
]);

function isLegacyCover(cover: string): boolean {
  if (!cover.startsWith(legacySvgPrefix) || cover.length > 22000) return false;
  try {
    const svg = decodeURIComponent(cover.slice(legacySvgPrefix.length)).replace(/\r\n/g, '\n');
    const fingerprint = legacyCoverFingerprints.get(svg.length);
    if (fingerprint === undefined) return false;
    let hash = 2166136261;
    for (let index = 0; index < svg.length; index++) {
      hash = Math.imul(hash ^ svg.charCodeAt(index), 16777619);
    }
    return (hash >>> 0) === fingerprint;
  } catch {
    return false;
  }
}

const svgDataPrefix = 'data:image/svg+xml;base64,';
// EPUB import is the only producer of stored SVG covers. Display, backup and
// series validation must accept everything it stores under the same limits.
const SVG_COVER_LIMITS = {
  maxBytes: Math.max(MAX_SVG_BYTES, COVER_LIMITS.maxArchiveBytes),
} as const;

const SVG_GRAPHICS = 'path, rect, circle, ellipse, line, polyline, polygon, text, image, use';

export function getStoredBookCover(cover?: string | null): string | undefined {
  if (!cover || isLegacyCover(cover)) return undefined;
  const trimmed = cover.trim();
  if (!trimmed) return undefined;

  // Reject unencoded SVG payloads or unsafe active schemes.
  if (trimmed.startsWith(svgDataPrefix)) {
    const raw = trimmed.slice(svgDataPrefix.length);
    if (raw.length > Math.ceil(SVG_COVER_LIMITS.maxBytes / 3) * 4) return undefined;
    if (!/^[a-z\d+/=\s]+$/i.test(raw)) return undefined;
    try {
      const bytes = base64ToBytes(raw.replace(/\s+/g, ''));
      const markup = new TextDecoder().decode(bytes);
      const safeSvg = sanitizeSvgMarkup(markup, SVG_COVER_LIMITS);
      if (!safeSvg) return undefined;
      if (safeSvg === markup) return trimmed;
      // Covers stored by earlier versions kept the archive's original SVG bytes.
      // Display a sanitized copy; the stored value itself is left unchanged.
      // A copy that kept nothing drawable is not a compatible cover.
      const copy = new DOMParser().parseFromString(safeSvg, 'image/svg+xml');
      if (!copy.querySelector(SVG_GRAPHICS)) return undefined;
      const safeBytes = new TextEncoder().encode(safeSvg);
      return safeBytes.byteLength <= SVG_COVER_LIMITS.maxBytes ? svgDataPrefix + bytesToBase64(safeBytes) : undefined;
    } catch {
      return undefined;
    }
  }
  if (/^(?:javascript|vbscript|file):/i.test(trimmed)) return undefined;
  if (trimmed.startsWith('data:') && !/^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,/i.test(trimmed)) {
    return undefined;
  }
  if (trimmed.startsWith('data:')) return rasterDataUrl(trimmed, {
    maxBytes: COVER_LIMITS.maxUploadBytes,
    maxDimension: COVER_LIMITS.maxDimension,
    maxPixels: COVER_LIMITS.maxPixels,
  });
  return trimmed;
}

export function getDefaultBookCover(format: BookFormat): string | undefined {
  const filename = coverFilenames[format];
  return typeof filename === 'string' ? `${import.meta.env.BASE_URL}covers/${filename}-default-cover.svg` : undefined;
}

export type BookCover = Pick<Book, 'coverImage' | 'originalCoverImage' | 'sourceFormat'>;

type CoverField = 'coverImage' | 'originalCoverImage';
type CoverValidation = { input: string | null | undefined; value: string | undefined };

// Only keep the latest result per field of a live record. New records and changed
// strings are validated under the current cover policy, including rejected inputs.
const displayCoverValidation: Record<CoverField, WeakMap<BookCover, CoverValidation>> = {
  coverImage: new WeakMap(),
  originalCoverImage: new WeakMap(),
};

export function getDisplayBookCover(book: BookCover, field: CoverField = 'coverImage'): string | undefined {
  const input = book[field];
  const validations = displayCoverValidation[field];
  const cached = validations.get(book);
  if (cached && cached.input === input) return cached.value;

  const value = getStoredBookCover(input);
  validations.set(book, { input, value });
  return value;
}

export function withValidatedStoredBookCover<T extends BookCover>(
  book: T,
  storedCover = book.coverImage,
): Omit<T, 'coverImage'> & { coverImage: string | undefined } {
  const coverImage = getStoredBookCover(storedCover);
  const validatedBook = { ...book, coverImage };
  displayCoverValidation.coverImage.set(validatedBook, { input: coverImage, value: coverImage });
  return validatedBook;
}

export function getBookCoverSources(book: BookCover): string[] {
  const preferred = getDisplayBookCover(book);
  const original = preferred ? getDisplayBookCover(book, 'originalCoverImage') : undefined;
  const fallback = getDefaultBookCover(book.sourceFormat);
  return [...new Set([preferred, original, fallback].filter((source): source is string => Boolean(source)))];
}
