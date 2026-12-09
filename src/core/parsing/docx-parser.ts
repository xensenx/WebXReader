/**
 * DOCX (Office Open XML Word Document) parser.
 * Converts Microsoft Word (.docx) documents into structured, reflowable chapters,
 * extracts Dublin Core metadata, and extracts embedded media/cover art.
 */

import mammoth, { type MammothZipFile } from 'mammoth';
import JSZip from 'jszip';
import {
  bytesToBase64,
  isArchiveSecurityError,
  openBudgetedZip,
  readZipEntryLimited,
  ZIP_LIMITS,
  type ZipBudgetOptions,
} from './zip-budget';
import { generateId } from '../../utils';
import { embeddedRasterUrl } from './embedded-raster';
import type { Chapter, BookMetadata } from '../../types/book';
import { sanitizeBookChapter } from './sanitize-reader-html';
import { splitByHeadings } from './html-parser';
import { ParserBudget } from '../security/resource-budget';
import { ARCHIVE_PARSER_LIMITS } from './zip-budget';

export interface DocxParseOptions {
  autoDetectChapters?: boolean;
  budgetOptions?: ZipBudgetOptions;
}

export interface DocxParseResult {
  chapters: Chapter[];
  metadata: Partial<BookMetadata>;
  rawText: string;
  coverImage?: string;
}

/**
 * Extracts plain text from an HTML snippet for title generation.
 */
function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .trim();
}

/**
 * Extracts metadata from docProps/core.xml in a DOCX zip archive.
 */
async function extractDocxMetadata(zip: JSZip): Promise<{ metadata: Partial<BookMetadata>; coverImage?: string }> {
  const metadata: Partial<BookMetadata> = {};
  let coverImage: string | undefined;

  // 1. Read docProps/core.xml
  const coreFile = zip.file('docProps/core.xml');
  if (coreFile) {
    try {
      const xml = new TextDecoder().decode(await readZipEntryLimited(coreFile, 1024 * 1024));
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      const getTag = (tag: string) => doc.getElementsByTagNameNS('*', tag)[0]?.textContent?.trim() || undefined;

      const title = getTag('title');
      const creator = getTag('creator');
      const description = getTag('description') || getTag('subject');
      const created = getTag('created');
      const language = getTag('language');

      if (title) metadata.title = title;
      if (creator) metadata.author = creator;
      if (description) metadata.description = description;
      if (created) metadata.publicationDate = created.split('T')[0];
      if (language) metadata.language = language;
    } catch {
      // Ignore corrupted metadata
    }
  }

  // Prefer the package thumbnail, then fall back to the first readable image.
  const coverPaths = Object.keys(zip.files).filter((path) =>
    /^(?:docProps\/thumbnail|word\/media\/[^/]+)\.(?:png|jpe?g|gif|webp)$/i.test(path));
  coverPaths.sort((a, b) => Number(b.startsWith('docProps/')) - Number(a.startsWith('docProps/')) || a.localeCompare(b));
  for (const path of coverPaths.slice(0, 8)) {
    try {
      const entry = zip.file(path);
      if (entry) coverImage = embeddedRasterUrl(await readZipEntryLimited(entry, ZIP_LIMITS.coverBytes));
      if (coverImage) break;
    } catch (err) {
      if (err instanceof Error && err.name === 'ParserResourceError') {
        throw err;
      }
      // Optional cover may exceed coverBytes limit or be damaged; skip to next candidate.
    }
  }

  return { metadata, coverImage };
}

/**
 * Parses a DOCX (.docx) file buffer into chapters, metadata, and raw text.
 */
export async function parseDocx(
  data: ArrayBuffer | Uint8Array,
  options: DocxParseOptions = {}
): Promise<DocxParseResult> {
  const buffer =
    data instanceof Uint8Array
      ? (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
      : data;

  if (buffer.byteLength < 4) {
    throw new Error('Not a valid DOCX file: file is smaller than ZIP header.');
  }

  // 1. Verify ZIP Magic Bytes ('PK\x03\x04')
  const headerBytes = new Uint8Array(buffer, 0, 4);
  if (headerBytes[0] !== 0x50 || headerBytes[1] !== 0x4b || headerBytes[2] !== 0x03 || headerBytes[3] !== 0x04) {
    throw new Error('Not a valid DOCX file: missing ZIP header signature.');
  }

  // 2. Open ZIP Package and extract Dublin Core metadata
  let zip: JSZip;
  try {
    zip = await openBudgetedZip(buffer, options.budgetOptions);
  } catch (err) {
    if (isArchiveSecurityError(err)) throw err;
    throw new Error(`Failed to read DOCX package: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!zip.file('word/document.xml')) {
    throw new Error('Not a valid DOCX file: missing word/document.xml entry in archive.');
  }

  const { metadata, coverImage } = await extractDocxMetadata(zip);

  // Build a shared budgeted ZIP reader so Mammoth never decompresses untrusted input directly.
  const entryCache = new Map<string, Promise<Uint8Array>>();
  const findEntry = (name: string): JSZip.JSZipObject | null => {
    const clean = name.replace(/^\/+/, '');
    const direct = zip.file(clean);
    return direct && !direct.dir ? direct : null;
  };
  const readCachedEntry = (name: string): Promise<Uint8Array> => {
    const clean = name.replace(/^\/+/, '');
    const cached = entryCache.get(clean);
    if (cached) return cached;
    const entry = findEntry(clean);
    if (!entry) {
      return Promise.reject(new Error(`Missing DOCX entry: ${clean}`));
    }
    const promise = readZipEntryLimited(entry);
    entryCache.set(clean, promise);
    return promise;
  };

  const budgetedFile: MammothZipFile = {
    exists(name: string): boolean {
      return findEntry(name) !== null;
    },
    async read(name: string, encoding?: string): Promise<string | Uint8Array> {
      const bytes = await readCachedEntry(name);
      if (encoding === 'base64') return bytesToBase64(bytes);
      if (encoding) return new TextDecoder(encoding).decode(bytes);
      return bytes;
    },
  };

  const hasNodeFileSupport =
    typeof process !== 'undefined' && Boolean(process.versions?.node);
  const mammothInput: mammoth.ConvertOptions = { file: budgetedFile };
  let browserMemory: ParserBudget | undefined;
  let reservedRetained = 0;

  if (!hasNodeFileSupport) {
    // mammoth's browser bundle ignores `options.file` and calls JSZip on `arrayBuffer`.
    // Its two conversions reopen the package. Reserve for decoded entries,
    // JSZip's generated buffer, the second archive index, and the input copy
    // before decoding any entry. The browser bundle cannot consume { file }.
    // Walk OPC relationships so unrelated package members are never expanded.
    // Mammoth can still use its conventional fallback part names when a
    // relationship is absent, so keep those parts if they exist.
    const selected = new Set<string>();
    const queue = [
      '[Content_Types].xml', '_rels/.rels', 'word/document.xml',
      ...['styles', 'numbering', 'footnotes', 'endnotes', 'comments']
        .map((part) => `word/${part}.xml`),
    ];
    while (queue.length) {
      const path = queue.shift()!;
      const entry = findEntry(path);
      if (!entry || selected.has(path)) continue;
      selected.add(path);
      const slash = path.lastIndexOf('/');
      if (!path.endsWith('.rels') && path !== '[Content_Types].xml') {
        queue.push(`${slash < 0 ? '' : path.slice(0, slash + 1)}_rels/${path.slice(slash + 1)}.rels`);
      }
      if (!path.endsWith('.rels')) continue;
      const xml = new TextDecoder().decode(await readCachedEntry(path));
      const relationships = new DOMParser().parseFromString(xml, 'application/xml');
      for (const relation of Array.from(relationships.getElementsByTagNameNS('*', 'Relationship'))) {
        if (relation.getAttribute('TargetMode')?.toLowerCase() === 'external') continue;
        const target = relation.getAttribute('Target');
        if (!target) continue;
        const sourceDir = path === '_rels/.rels' ? '' : path.slice(0, path.lastIndexOf('/_rels/') + 1);
        const parts: string[] = [];
        for (const segment of `${target.startsWith('/') ? '' : sourceDir}${target}`.split('/')) {
          if (!segment || segment === '.') continue;
          if (segment === '..') parts.pop();
          else parts.push(segment);
        }
        const resolved = parts.join('/');
        if (findEntry(resolved)) queue.push(resolved);
      }
    }
    const entries = [...selected].map((path) => findEntry(path)!);
    const expanded = entries.reduce((sum, entry) => sum +
      ((entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0), 0);
    const packageOverhead = entries.reduce((sum, entry) => sum + 128 + 2 * entry.name.length, 0);
    const projectedPeak = expanded * 4 + buffer.byteLength * 2 + packageOverhead;
    browserMemory = new ParserBudget('DOCX browser', {
      ...ARCHIVE_PARSER_LIMITS,
      retained: ARCHIVE_PARSER_LIMITS.output,
    });
    try {
      browserMemory.charge('allocations', projectedPeak);
      reservedRetained = expanded * 2 + packageOverhead;
      browserMemory.charge('retained', reservedRetained);
    } catch (error) {
      entryCache.clear();
      throw error;
    }
    const storeZip = new JSZip();
    try {
      for (const entry of entries) {
        const bytes = await readCachedEntry(entry.name);
        storeZip.file(entry.name, bytes, { compression: 'STORE' });
      }
      mammothInput.arrayBuffer = await storeZip.generateAsync({
        type: 'arraybuffer',
        compression: 'STORE',
      });
    } catch (error) {
      entryCache.clear();
      browserMemory.releaseRetained(reservedRetained);
      throw error;
    }
  }

  // 3. Convert DOCX to rich semantic HTML using mammoth
  let html = '';
  let rawText = '';
  try {
    let imageBudget = 24 * 1024 * 1024;
    const htmlResult = await mammoth.convertToHtml(mammothInput, {
      convertImage: mammoth.images.imgElement(async (image) => {
        const src = embeddedRasterUrl(new Uint8Array(await image.readAsArrayBuffer()));
        if (!src || src.length > imageBudget) return { src: '' };
        imageBudget -= src.length;
        return { src };
      }),
    });
    html = htmlResult.value;

    const textResult = await mammoth.extractRawText(mammothInput);
    rawText = textResult.value;
  } catch (err) {
    if (isArchiveSecurityError(err)) throw err;
    throw new Error(`Failed to parse DOCX document body: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    entryCache.clear();
    mammothInput.arrayBuffer = undefined;
    if (browserMemory) browserMemory.releaseRetained(reservedRetained);
  }

  const cleanHtml = sanitizeBookChapter(html, 'docx');
  const title = metadata.title || 'Document';
  const chapters = (options.autoDetectChapters ?? true) && /<h[1-3]\b/i.test(cleanHtml)
    ? splitByHeadings(cleanHtml, title, 'h1, h2, h3')
    : [];
  if (chapters.length === 0) {
    chapters.push({ id: generateId(), title, level: 0, order: 0, content: cleanHtml });
  }

  return {
    chapters,
    metadata,
    rawText: rawText || htmlToPlainText(html),
    coverImage,
  };
}
