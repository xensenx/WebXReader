import { IMAGE_LIMITS, validateRasterBytes } from '../../core/parsing/embedded-raster';
import { sanitizeSvgMarkup } from '../../core/parsing/sanitize-reader-html';
import { ZIP_LIMITS, bytesToBase64 } from '../../core/parsing/zip-budget';
import { sanitizeReaderLink } from '../../core/security/reader-links';
import { epubPackageReference, ownedImageBlobUrl, rasterDataUrl, resolveEpubPackagePath } from '../../core/security/url-policy';
import type { EpubContent, EpubResourceBook } from './EpubReader';

type Archive = {
  createUrl: (path: string) => Promise<string>;
  urlCache: Record<string, string>;
  /** Unset once the archive is destroyed. */
  zip?: unknown;
};

const xlink = 'http://www.w3.org/1999/xlink';
const htmlNamespace = 'http://www.w3.org/1999/xhtml';
const svgNamespace = 'http://www.w3.org/2000/svg';

/** Shares verified URL provenance across one reader's existing EPUB archive. */
export function createEpubImageResources(book: EpubResourceBook) {
  const validated = new Map<string, Promise<string | undefined>>();
  const approved = new Map<string, string>();
  const archiveImages = new Map<string, Promise<string | undefined>>();
  const ownsImageUrl = (value: string) => approved.has(value);
  const archive = () => (book as unknown as { archive?: Archive }).archive;

  async function validateBlob(value: string): Promise<string | undefined> {
    try {
      // This reads an exact object URL already issued by this archive.
      const response = await fetch(value);
      if (!response.ok) return undefined;
      const blob = await response.blob();
      if (blob.type === 'image/svg+xml') {
        if (blob.size > ZIP_LIMITS.coverBytes) return undefined;
        const markup = await blob.text();
        const safeSvg = sanitizeSvgMarkup(markup, { ownsImageUrl });
        if (!safeSvg) return undefined;
        // Preserve SVG image-mode rendering without exposing the archive Blob
        // as an app-origin SVG document if the image is opened separately.
        const image = 'data:image/svg+xml;base64,' + bytesToBase64(new TextEncoder().encode(safeSvg));
        approved.set(image, image);
        return image;
      }
      if (blob.size > ZIP_LIMITS.entryBytes) return undefined;
      const header = validateRasterBytes(new Uint8Array(await blob.arrayBuffer()), {
        maxBytes: ZIP_LIMITS.entryBytes,
        maxDimension: IMAGE_LIMITS.maxDimension,
        maxPixels: IMAGE_LIMITS.maxPixels,
      });
      if (!header) return undefined;
      if (header.mime === blob.type) {
        approved.set(value, value);
        return value;
      }
      // Archive Blobs are typed from the file extension. Serve validated raster
      // bytes under their detected type instead, never under the archive's
      // (possibly document) type. The archive owns and revokes the new URL.
      const owner = archive();
      if (!owner?.zip) return undefined;
      const typed = URL.createObjectURL(new Blob([blob], { type: header.mime }));
      owner.urlCache['\0detected:' + value] = typed;
      approved.set(typed, typed);
      return typed;
    } catch {
      // A stale or unreadable object URL is unavailable.
    }
    return undefined;
  }

  function verifiedInlineImage(input: string): string | undefined {
    // For an owned image, return the value issued by this reader. DOM text is only a lookup key.
    return approved.get(input) ?? rasterDataUrl(input);
  }

  function fromLocalResource(value: string, path?: string): Promise<string | undefined> {
    const image = verifiedInlineImage(value);
    if (image) return Promise.resolve(image);
    const pending = validated.get(value);
    if (pending) return pending;
    const cache = archive()?.urlCache ?? {};
    const issued = path ? cache[path] : Object.values(cache).find((url) => url === value);
    const owned = issued && ownedImageBlobUrl(issued, (url) => url === value);
    if (!owned) return Promise.resolve(undefined);
    const result = validateBlob(owned);
    validated.set(value, result);
    return result;
  }

  async function resolveResource(input: string, contents: EpubContent, stylesheetPath?: string): Promise<string | undefined> {
    const source = epubPackageReference(input);
    if (!source) return fromLocalResource(input);

    const localArchive = archive();
    if (!localArchive) return undefined;
    const sectionIndex = contents.sectionIndex ?? contents.section?.index;
    const section = sectionIndex === undefined ? undefined : book.spine.get(sectionIndex);
    const candidates = new Set([resolveEpubPackagePath(source, stylesheetPath ?? section?.url)]);
    if (!stylesheetPath) {
      try {
        candidates.add(resolveEpubPackagePath(book.resolve(source, true)));
      } catch {
        // Relative lookup through the spine path can still succeed.
      }
      candidates.add(resolveEpubPackagePath(source));
    }

    for (const path of candidates) {
      if (!path) continue;
      let pending = archiveImages.get(path);
      if (!pending) {
        pending = Promise.resolve().then(() => localArchive.createUrl(path))
          .then((value) => fromLocalResource(value, path))
          .catch(() => undefined);
        archiveImages.set(path, pending);
      }
      const result = await pending;
      if (result) return result;
    }
    return undefined;
  }

  async function resolve(input: string, contents: EpubContent, stylesheetPath?: string): Promise<string | undefined> {
    const url = await resolveResource(input, contents, stylesheetPath);
    // Only the verified URL may reach the document. Base64 image data and local
    // object URLs contain none of these characters, even when a package path does.
    if (!url || /["'&<>]/.test(url)) return undefined;
    return url;
  }

  async function prepareSrcset(node: Element, contents: EpubContent): Promise<void> {
    const value = node.getAttribute('srcset');
    if (!value) return;
    node.removeAttribute('srcset');
    // The URL token of an inline raster contains a comma before its payload.
    const entries = Array.from(value.matchAll(/(?:^|,)\s*((?:data:\S+|[^,\s]+)(?:\s+[^,]*)?)/gi),
      (match) => match[1].replace(/,$/, '').trim());
    const resolved = await Promise.all(entries.map(async (entry) => {
      const match = /^(\S+)(?:\s+([1-9]\d*w|(?:\d+(?:\.\d+)?|\.\d+)x))?$/.exec(entry);
      if (!match) return undefined;
      const replacement = await resolve(match[1], contents);
      return replacement ? [replacement, match[2]].filter(Boolean).join(' ') : undefined;
    }));
    const approvedEntries = resolved.filter(Boolean);
    if (approvedEntries.length) node.setAttribute('srcset', approvedEntries.join(', '));
  }

  async function prepare(contents: EpubContent): Promise<HTMLImageElement[]> {
    const doc = contents.document;
    if (!doc) return [];
    const images = Array.from(doc.querySelectorAll('img')).filter((image) => image.namespaceURI === htmlNamespace);
    const svgImages = Array.from(doc.querySelectorAll('svg image')).filter((image) => image.namespaceURI === svgNamespace);

    await Promise.all([
      ...images.map(async (image) => {
        const declared = image.getAttribute('src');
        const lazy = image.getAttribute('data-src') || image.getAttribute('data-original');
        const sources = lazy && (!declared || declared === 'about:blank' || declared.startsWith('data:'))
          ? [lazy, declared]
          : [declared, lazy];
        const srcset = prepareSrcset(image, contents);
        if (declared !== null && !verifiedInlineImage(declared)) image.removeAttribute('src');
        for (const attr of ['data-src', 'data-original', 'lowsrc', 'dynsrc', 'longdesc']) {
          image.removeAttribute(attr);
        }
        for (const source of sources) {
          if (!source) continue;
          const replacement = await resolve(source, contents);
          if (replacement) {
            if (image.getAttribute('src') !== replacement) {
              image.setAttribute('src', replacement);
            }
            break;
          }
        }
        await srcset;
      }),
      ...svgImages.map(async (image) => {
        const source = image.getAttribute('href') ?? image.getAttributeNS(xlink, 'href') ?? image.getAttribute('xlink:href');
        image.removeAttribute('src');
        image.removeAttribute('href');
        image.removeAttribute('xlink:href');
        image.removeAttributeNS(xlink, 'href');
        if (!source) return;
        const replacement = await resolve(source, contents);
        if (replacement) {
          image.setAttribute('href', replacement);
          image.setAttributeNS(xlink, 'xlink:href', replacement);
        }
      }),
      ...Array.from(doc.querySelectorAll('picture > source[srcset]'))
        .filter((source) => source.namespaceURI === htmlNamespace && source.parentElement?.namespaceURI === htmlNamespace)
        .map((source) => prepareSrcset(source, contents)),
    ]);
    for (const anchor of doc.querySelectorAll('a')) sanitizeReaderLink(anchor);
    return images;
  }

  return { prepare, ownsImageUrl, resolve };
}

export type EpubImageResources = ReturnType<typeof createEpubImageResources>;
