/**
 * Amazon Kindle Format 8 (.azw3, .kf8) parser for WebXReader.
 * Decodes Palm Database (PDB) containers, identifies KF8 / MOBI8 sections (including
 * standalone AZW3 and dual-format hybrid files), parses the FDST (Flow Directory Section Table),
 * decompresses PalmDOC LZ77 streams, resolves embedded images and cover art, and splits chapters.
 */

import type { Chapter, BookMetadata } from '../../types/book';
import { generateId } from '../../utils';
import { sanitizeBookChapter } from './sanitize-reader-html';
import { detectRasterMimeType, embeddedRasterUrl } from './embedded-raster';
import { inlineKindleImages } from './kindle-images';
import { KINDLE_LIMITS, ParserBudget, ParserResourceError, type ParserLimits } from '../security/resource-budget';
import { chargeKindleMarkup, decodeKindleText, readKindleRecords } from './kindle-records';

/** Result of parsing an AZW3 / KF8 document */
export interface Azw3ParseResult {
  chapters: Chapter[];
  metadata: Partial<BookMetadata>;
  rawText: string;
  coverImage?: string;
}

/** Options for AZW3 parsing */
export interface Azw3ParseOptions {
  /** Whether to auto-detect and split chapters. Defaults to true. */
  autoDetectChapters?: boolean;
  /** Fallback encoding if not specified in KF8 header. Defaults to 'utf-8'. */
  defaultEncoding?: string;
  limits?: Partial<ParserLimits>;
}

/**
 * Strips basic HTML tags and decodes common HTML entities for plain text extraction.
 */
function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<\/section>/gi, '\n')
    .replace(/<\/h[1-6]>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extracts chapter title from raw section HTML or returns a fallback title.
 */
function extractTitleFromSectionHtml(html: string, fallbackTitle: string): string {
  const headingMatch = html.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i);
  if (headingMatch && headingMatch[1]) {
    const titleText = htmlToPlainText(headingMatch[1]).trim();
    if (titleText.length > 0 && titleText.length < 150) {
      return titleText;
    }
  }

  const boldParaMatch = html.match(/<p[^>]*>\s*<(?:b|strong)[^>]*>([\s\S]*?)<\/(?:b|strong)>\s*<\/p>/i);
  if (boldParaMatch && boldParaMatch[1]) {
    const titleText = htmlToPlainText(boldParaMatch[1]).trim();
    if (titleText.length > 0 && titleText.length < 150) {
      return titleText;
    }
  }

  return fallbackTitle;
}

/**
 * Checks if a PDB record is a dual-format 'BOUNDARY' delimiter record.
 */
function isBoundaryRecord(record: Uint8Array): boolean {
  if (record.length < 8) return false;
  return (
    record[0] === 0x42 && // 'B'
    record[1] === 0x4f && // 'O'
    record[2] === 0x55 && // 'U'
    record[3] === 0x4e && // 'N'
    record[4] === 0x44 && // 'D'
    record[5] === 0x41 && // 'A'
    record[6] === 0x52 && // 'R'
    record[7] === 0x59    // 'Y'
  );
}

/**
 * Checks if a PDB record contains a MOBI header starting at offset 16.
 */
function isMobiHeader(record: Uint8Array): boolean {
  if (record.length < 40) return false;
  return (
    record[16] === 0x4d && // 'M'
    record[17] === 0x4f && // 'O'
    record[18] === 0x42 && // 'B'
    record[19] === 0x49    // 'I'
  );
}

/**
 * Validates whether decompressed rawML bytes represent readable text or HTML markup
 * rather than unreadable binary ciphertext or corrupted random data.
 */
function isReadableText(raw: Uint8Array): boolean {
  if (raw.length === 0) return false;
  const sample = raw.subarray(0, Math.min(raw.length, 2048));
  let decoded = '';
  try {
    decoded = new TextDecoder('utf-8').decode(sample);
  } catch {
    try {
      decoded = new TextDecoder('windows-1252').decode(sample);
    } catch {
      return false;
    }
  }

  // Check for common HTML/XML markup tags
  if (/<(?:html|head|body|div|p|span|section|article|h[1-6]|mbp|a|table|\?xml)/i.test(decoded)) {
    return true;
  }

  // Check printable character ratio
  let printable = 0;
  for (let i = 0; i < decoded.length; i++) {
    const c = decoded.charCodeAt(i);
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c !== 65533)) {
      printable++;
    }
  }
  return decoded.length > 0 && printable / decoded.length >= 0.75;
}

interface ParsedExth {
  author?: string;
  publisher?: string;
  description?: string;
  isbn?: string;
  date?: string;
  language?: string;
  title?: string;
  coverOffset?: number;
  kf8BoundaryOffset?: number;
  kf8CoverUri?: string;
}

/**
 * Parses EXTH extended metadata section from a record block.
 */
function parseExthHeader(record: Uint8Array, mobiHeaderLength: number, budget: ParserBudget): ParsedExth {
  const exth: ParsedExth = {};
  const exthOffset = 16 + mobiHeaderLength;

  if (
    record.length < exthOffset + 12 ||
    record[exthOffset] !== 0x45 ||
    record[exthOffset + 1] !== 0x58 ||
    record[exthOffset + 2] !== 0x54 ||
    record[exthOffset + 3] !== 0x48
  ) {
    return exth;
  }

  const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
  const exthLength = view.getUint32(exthOffset + 4, false);
  const exthRecordCount = view.getUint32(exthOffset + 8, false);

  let pos = exthOffset + 12;
  const exthEnd = Math.min(exthOffset + exthLength, record.length);

  for (let i = 0; i < exthRecordCount && pos + 8 <= exthEnd; i++) {
    budget.charge('operations', 1);
    const recordType = view.getUint32(pos, false);
    const recordLength = view.getUint32(pos + 4, false);
    if (recordLength < 8 || pos + recordLength > exthEnd) break;

    const recordData = record.subarray(pos + 8, pos + recordLength);
    pos += recordLength;

    budget.charge('allocations', recordData.length * 2);
    const strVal = new TextDecoder('utf-8').decode(recordData).trim();

    switch (recordType) {
      case 100: // Author
        exth.author = strVal;
        break;
      case 101: // Publisher
        exth.publisher = strVal;
        break;
      case 103: // Description
        exth.description = strVal;
        break;
      case 104: // ISBN
        exth.isbn = strVal;
        break;
      case 106: // Publishing Date
        exth.date = strVal;
        break;
      case 115: // Language
        exth.language = strVal;
        break;
      case 121: // KF8 Boundary Offset (points to KF8 section in dual files)
        if (recordData.length >= 4) {
          const dv = new DataView(recordData.buffer, recordData.byteOffset, recordData.byteLength);
          exth.kf8BoundaryOffset = dv.getUint32(0, false);
        }
        break;
      case 129: // KF8 Cover URI
        exth.kf8CoverUri = strVal;
        break;
      case 201: // Cover Offset
        if (recordData.length >= 4) {
          const dv = new DataView(recordData.buffer, recordData.byteOffset, recordData.byteLength);
          exth.coverOffset = dv.getUint32(0, false);
        }
        break;
      case 503: // Title
        exth.title = strVal;
        break;
    }
  }

  return exth;
}

/**
 * Parses an Amazon Kindle Format 8 (.azw3, .kf8) binary file into chapters and metadata.
 *
 * @param buffer ArrayBuffer containing the AZW3/KF8 file.
 * @param options Parse configuration options.
 */
export async function parseAzw3(
  buffer: ArrayBuffer,
  options: Azw3ParseOptions = {}
): Promise<Azw3ParseResult> {
  const bytes = new Uint8Array(buffer);
  const budget = new ParserBudget('AZW3', KINDLE_LIMITS, options.limits);
  const records = readKindleRecords(bytes, 'azw3', budget);
  const { count: numRecords, read: getRecordData } = records;

  // 1. Read PDB Header
  let pdbName = '';
  for (let i = 0; i < 32; i++) {
    if (bytes[i] === 0) break;
    pdbName += String.fromCharCode(bytes[i]);
  }
  pdbName = pdbName.trim();

  const record0 = getRecordData(0);
  if (!record0 || record0.length < 16) {
    throw new Error('Invalid AZW3/KF8 file: Record 0 is missing or corrupted.');
  }

  // 3. Locate KF8 Section
  // For standalone AZW3/KF8 files, KF8 is at Record 0 (mobi_version >= 8).
  // For dual-format hybrid files, Record 0 has EXTH tag 121 pointing to BOUNDARY or KF8,
  // or a BOUNDARY record exists separating MOBI 7 from KF8.
  let kf8RecordIndex = -1;
  let primaryExth: ParsedExth = {};

  if (isMobiHeader(record0)) {
    const dv0 = new DataView(record0.buffer, record0.byteOffset, record0.byteLength);
    const mobiVersion = dv0.getUint32(36, false);
    if (mobiVersion >= 8) {
      kf8RecordIndex = 0;
    } else {
      // Record 0 is MOBI 7 / legacy. Check EXTH tag 121
      const mobiHeaderLen = dv0.getUint32(20, false);
      const exthFlags = record0.length >= 16 + 116 ? dv0.getUint32(16 + 112, false) : 0;
      if (exthFlags & 0x40) {
        primaryExth = parseExthHeader(record0, mobiHeaderLen, budget);
        const bOffset = primaryExth.kf8BoundaryOffset;
        if (bOffset !== undefined && bOffset > 0 && bOffset < numRecords) {
          const bRec = getRecordData(bOffset);
          if (bRec && isBoundaryRecord(bRec)) {
            // In KindleGen dual files, tag 121 points directly to the BOUNDARY record.
            // The KF8 control block is located at bOffset + 1.
            if (bOffset + 1 < numRecords) {
              kf8RecordIndex = bOffset + 1;
            }
          } else if (bOffset > 0) {
            const prevRec = getRecordData(bOffset - 1);
            if (prevRec && isBoundaryRecord(prevRec)) {
              // In Calibre dual files, tag 121 points to KF8 header (bOffset - 1 is BOUNDARY).
              kf8RecordIndex = bOffset;
            } else if (bRec && isMobiHeader(bRec)) {
              kf8RecordIndex = bOffset;
            }
          }
        }
      }
    }
  }

  // Strategy 2: If KF8 section not yet identified, scan for 'BOUNDARY' marker
  if (kf8RecordIndex < 0) {
    for (let i = 0; i < numRecords; i++) {
      const rec = getRecordData(i);
      if (rec && isBoundaryRecord(rec)) {
        if (i + 1 < numRecords) {
          const nextRec = getRecordData(i + 1);
          if (nextRec && (isMobiHeader(nextRec) || nextRec.length >= 16)) {
            kf8RecordIndex = i + 1;
            break;
          }
        }
      }
    }
  }

  // Strategy 3: Scan all records for ANY record with 'MOBI' identifier and mobi_version >= 8
  if (kf8RecordIndex < 0) {
    for (let i = 0; i < numRecords; i++) {
      const rec = getRecordData(i);
      if (rec && isMobiHeader(rec)) {
        const dv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
        const version = dv.getUint32(36, false);
        if (version >= 8) {
          kf8RecordIndex = i;
          break;
        }
      }
    }
  }

  // Fallback: If no separate KF8 section found, use Record 0
  if (kf8RecordIndex < 0) {
    kf8RecordIndex = 0;
  }

  // 4. Inspect KF8 Control Block
  const kf8Rec0 = getRecordData(kf8RecordIndex);
  if (!kf8Rec0 || kf8Rec0.length < 16) {
    throw new Error('Invalid AZW3/KF8 file: KF8 control record is missing or corrupted.');
  }

  const kf8View = new DataView(kf8Rec0.buffer, kf8Rec0.byteOffset, kf8Rec0.byteLength);
  const compression = kf8View.getUint16(0, false);
  const textRecordCount = kf8View.getUint16(8, false);
  const encryptionType = kf8View.getUint16(12, false);
  const isDrmFlagged = encryptionType !== 0;

  let textEncoding = 65001;
  let firstImageIndex = -1;
  let fdstRecordIndex = -1;
  let exthFlags = 0;
  let extraRecordDataFlags = 0;
  let mobiFullName = '';
  let mobiHeaderLength = 0;

  const isKf8Mobi = isMobiHeader(kf8Rec0);

  if (isKf8Mobi && kf8Rec0.length >= 40) {
    mobiHeaderLength = kf8View.getUint32(20, false);
    textEncoding = kf8View.getUint32(28, false);

    if (kf8Rec0.length >= 16 + 72) {
      const fullNameOffset = kf8View.getUint32(16 + 68, false);
      const fullNameLength = kf8View.getUint32(16 + 72, false);
      if (fullNameOffset + fullNameLength <= kf8Rec0.length) {
        budget.charge('allocations', fullNameLength * 2);
        const titleBytes = kf8Rec0.subarray(fullNameOffset, fullNameOffset + fullNameLength);
        try {
          mobiFullName = new TextDecoder(textEncoding === 1252 ? 'windows-1252' : 'utf-8').decode(titleBytes).trim();
        } catch {
          mobiFullName = new TextDecoder('utf-8').decode(titleBytes).trim();
        }
      }
    }

    if (kf8Rec0.length >= 16 + 96) {
      const candIdx = kf8View.getUint32(16 + 92, false);
      if (candIdx !== 0xffffffff) {
        if (kf8RecordIndex + candIdx < numRecords && detectRasterMimeType(getRecordData(kf8RecordIndex + candIdx) ?? new Uint8Array(0))) {
          firstImageIndex = kf8RecordIndex + candIdx;
        } else if (candIdx < numRecords && detectRasterMimeType(getRecordData(candIdx) ?? new Uint8Array(0))) {
          firstImageIndex = candIdx;
        } else {
          firstImageIndex = kf8RecordIndex > 0 ? kf8RecordIndex + candIdx : candIdx;
        }
      }
    }

    if (kf8Rec0.length >= 16 + 116) {
      exthFlags = kf8View.getUint32(16 + 112, false);
    }

    // FDST Table record index at offset 192 of Record 0 = MOBI offset 176 (0xB0)
    if (kf8Rec0.length >= 196) {
      const fdstCandidate = kf8View.getUint32(192, false);
      if (fdstCandidate !== 0xffffffff) {
        if (kf8RecordIndex + fdstCandidate < numRecords) {
          const cand = getRecordData(kf8RecordIndex + fdstCandidate);
          if (cand && cand.length >= 4 && cand[0] === 0x46 && cand[1] === 0x44 && cand[2] === 0x53 && cand[3] === 0x54) {
            fdstRecordIndex = kf8RecordIndex + fdstCandidate;
          }
        }
        if (fdstRecordIndex === -1 && fdstCandidate < numRecords) {
          const cand = getRecordData(fdstCandidate);
          if (cand && cand.length >= 4 && cand[0] === 0x46 && cand[1] === 0x44 && cand[2] === 0x53 && cand[3] === 0x54) {
            fdstRecordIndex = fdstCandidate;
          }
        }
      }
    }

    if (fdstRecordIndex === -1) {
      for (let i = kf8RecordIndex + 1; i < numRecords; i++) {
        const cand = getRecordData(i);
        if (cand && cand.length >= 4 && cand[0] === 0x46 && cand[1] === 0x44 && cand[2] === 0x53 && cand[3] === 0x54) {
          fdstRecordIndex = i;
          break;
        }
      }
    }

    // extraRecordDataFlags at offset 0xF2 (242) of Record 0
    if (kf8Rec0.length >= 0xF4) {
      extraRecordDataFlags = kf8View.getUint16(0xF2, false);
    }
  }

  // Parse KF8 EXTH block
  const kf8Exth = (exthFlags & 0x40 && mobiHeaderLength > 0)
    ? parseExthHeader(kf8Rec0, mobiHeaderLength, budget)
    : {};

  // Merge EXTH (prefer KF8 EXTH over Record 0 fallback EXTH)
  const exth: ParsedExth = { ...primaryExth, ...kf8Exth };

  let rawMl: Uint8Array | null = null;
  let decodeError: unknown;
  try {
    rawMl = decodeKindleText(records, kf8RecordIndex, textRecordCount, compression, extraRecordDataFlags, budget);
  } catch (error) {
    if (error instanceof ParserResourceError) throw error;
    decodeError = error;
  }

  let usedFallbackMobi7 = false;

  // In dual-format files, if KF8 decompression fails or yields unreadable ciphertext,
  // attempt to fall back to the MOBI 7 (Record 0) stream if available
  if ((!rawMl || !isReadableText(rawMl)) && kf8RecordIndex > 0 && record0.length >= 16) {
    const dv0 = new DataView(record0.buffer, record0.byteOffset, record0.byteLength);
    const m7Comp = dv0.getUint16(0, false);
    const m7Count = dv0.getUint16(8, false);
    let m7ExtraFlags = 0;
    if (isMobiHeader(record0)) {
      if (record0.length >= 0xF4) {
        m7ExtraFlags = dv0.getUint16(0xF2, false);
      }
    }
    const boundary = getRecordData(kf8RecordIndex - 1);
    const end = boundary && isBoundaryRecord(boundary) ? kf8RecordIndex - 1 : kf8RecordIndex;
    const m7Raw = decodeKindleText(records, 0, m7Count, m7Comp, m7ExtraFlags, budget, end);
    if (m7Raw && isReadableText(m7Raw)) {
      rawMl = m7Raw;
      usedFallbackMobi7 = true;
    }
  }

  // If content is still missing or unreadable
  if (!rawMl || !isReadableText(rawMl)) {
    if (isDrmFlagged) {
      throw new Error(
        'This AZW3 / Kindle Format 8 book is protected with Amazon Kindle DRM encryption and cannot be read directly. ' +
        'To read this book in WebXReader, the DRM must be removed (for example, by converting the book using Calibre with the DeDRM plugin).'
      );
    }
    if (compression !== 1 && compression !== 2 && compression !== 17480) {
      throw new Error(`Unsupported AZW3 compression type (${compression}). WebXReader supports standard PalmDOC LZ77, HUFF/CDIC, and uncompressed KF8 books.`);
    }
    if (decodeError instanceof Error) throw decodeError;
    throw new Error('Failed to decompress AZW3 file: the book appears corrupted or contains unsupported records.');
  }

  // 6. Resolve FDST (Flow Directory Section Table)
  // Flow 0 is the main XHTML document; subsequent flows contain CSS or SVG assets
  let xhtmlBytes = rawMl;

  if (!usedFallbackMobi7 && fdstRecordIndex !== -1) {
    const fdstRecord = getRecordData(fdstRecordIndex);
    if (fdstRecord && fdstRecord.length >= 12) {
      // Magic 'FDST'
      if (
        fdstRecord[0] === 0x46 &&
        fdstRecord[1] === 0x44 &&
        fdstRecord[2] === 0x53 &&
        fdstRecord[3] === 0x54
      ) {
        const fdstView = new DataView(fdstRecord.buffer, fdstRecord.byteOffset, fdstRecord.byteLength);
        const flowCount = fdstView.getUint32(8, false);
        if (flowCount > 0 && fdstRecord.length >= 12 + flowCount * 8) {
          const start0 = fdstView.getUint32(12, false);
          const end0 = fdstView.getUint32(16, false);
          if (end0 > start0 && end0 <= rawMl.length) {
            xhtmlBytes = rawMl.subarray(start0, end0);
          }
        }
      }
    }
  }

  // 7. Decode XHTML String
  let decodedXhtml = '';
  budget.charge('allocations', xhtmlBytes.length * 2);
  const encodingToUse = options.defaultEncoding || (textEncoding === 1252 ? 'windows-1252' : 'utf-8');

  try {
    decodedXhtml = new TextDecoder(encodingToUse).decode(xhtmlBytes);
  } catch {
    try {
      decodedXhtml = new TextDecoder('utf-8').decode(xhtmlBytes);
    } catch {
      decodedXhtml = new TextDecoder('windows-1252').decode(xhtmlBytes);
    }
  }

  // 8. Extract Cover Image
  let coverImage: string | undefined;
  if (firstImageIndex >= 0 && firstImageIndex < numRecords) {
    let coverRecordIdx = firstImageIndex;

    if (exth.coverOffset !== undefined) {
      coverRecordIdx = firstImageIndex + exth.coverOffset;
    } else if (exth.kf8CoverUri) {
      const match = exth.kf8CoverUri.match(/kindle:embed:([0-9a-v]+)/i);
      if (match) {
        const num = parseInt(match[1], 32);
        if (num > 0) coverRecordIdx = firstImageIndex + num - 1;
      }
    }

    const reserveCover = (chars: number) => budget.charge('allocations', chars * 4);
    coverImage = embeddedRasterUrl(getRecordData(coverRecordIdx), reserveCover)
      ?? embeddedRasterUrl(getRecordData(firstImageIndex), reserveCover);
  }

  // 9. Process and Split Chapters
  const autoDetectChapters = options.autoDetectChapters ?? true;
  let chapters: Chapter[] = [];

  // Normalize page break indicators in KF8 HTML
  chargeKindleMarkup(decodedXhtml, budget);
  let normalizedHtml = decodedXhtml
    .replace(/<div[^>]*style=["'][^"']*page-break-(?:before|after)\s*:\s*always[^"']*["'][^>]*>\s*<\/div>/gi, '<!--azw3-pagebreak-->')
    .replace(/<mbp:pagebreak\s*\/?>/gi, '<!--azw3-pagebreak-->')
    .replace(/<guide[\s\S]*?<\/guide>/gi, '')
    .replace(/<idx:entry[\s\S]*?<\/idx:entry>/gi, '');

  // Joint books number MOBI 7 resources before KF8 resources. Keep non-image
  // slots in the range so later embed references retain their original index.
  const precedingRecord = kf8RecordIndex > 0 ? getRecordData(kf8RecordIndex - 1) : null;
  const legacyEnd = precedingRecord && isBoundaryRecord(precedingRecord) ? kf8RecordIndex - 1 : kf8RecordIndex;
  const legacyHeader = legacyEnd > 0 && isMobiHeader(record0) && record0.length >= 16 + 96
    ? new DataView(record0.buffer, record0.byteOffset, record0.byteLength)
    : null;
  const legacyImageIndex = legacyHeader?.getUint32(16 + 92, false) ?? 0;
  const legacyStart = legacyHeader && legacyImageIndex === 0xffffffff ? legacyHeader.getUint16(8, false) + 1 : legacyImageIndex;
  if (legacyStart > 0 && legacyStart < legacyEnd) {
    const legacyCount = legacyEnd - legacyStart;
    const kf8ImageIndex = isKf8Mobi && kf8Rec0.length >= 16 + 96 ? kf8View.getUint32(16 + 92, false) : 0;
    const kf8Start = firstImageIndex > kf8RecordIndex ? firstImageIndex
      : kf8ImageIndex === 0xffffffff ? kf8RecordIndex + 1 + textRecordCount
      : kf8RecordIndex + kf8ImageIndex;
    normalizedHtml = inlineKindleImages(normalizedHtml, 0, (index) => {
      if (index < legacyCount) return getRecordData(legacyStart + index);
      return kf8Start > kf8RecordIndex ? getRecordData(kf8Start + index - legacyCount) : null;
    }, budget);
  } else {
    normalizedHtml = inlineKindleImages(normalizedHtml, firstImageIndex, getRecordData, budget);
  }

  if (autoDetectChapters) {
    let rawSections: string[] = [];

    if (normalizedHtml.includes('<!--azw3-pagebreak-->')) {
      rawSections = normalizedHtml.split('<!--azw3-pagebreak-->');
    } else {
      // Split on semantic HTML5 <section> boundaries or heading tags
      const hasSections = /<section[^>]*>/i.test(normalizedHtml);
      const hasHeadings = /<h[12][^>]*>[\s\S]*?<\/h[12]>/i.test(normalizedHtml);

      if (hasSections) {
        rawSections = normalizedHtml.split(/(?=<section[^>]*>)/i);
      } else if (hasHeadings) {
        rawSections = normalizedHtml.split(/(?=<h[12][^>]*>)/i);
      } else {
        rawSections = [normalizedHtml];
      }
    }

    let order = 0;
    for (let sIdx = 0; sIdx < rawSections.length; sIdx++) {
      const sectionHtml = rawSections[sIdx].trim();
      if (!sectionHtml) continue;

      const plainText = htmlToPlainText(sectionHtml);
      if (plainText.length === 0 && !/<(?:p|div|h[1-6]|table|blockquote|img|section|article)/i.test(sectionHtml)) {
        continue;
      }

      const defaultTitle = order === 0 && !/<h[1-6]/i.test(sectionHtml)
        ? 'Cover & Front Matter'
        : `Chapter ${order + 1}`;

      const title = extractTitleFromSectionHtml(sectionHtml, defaultTitle);
      const cleanHtml = sanitizeBookChapter(sectionHtml, 'azw3');

      chapters.push({
        id: generateId(),
        title,
        level: 0,
        order,
        content: cleanHtml,
      });

      order++;
    }
  }

  // Fallback: If no chapters detected or autoDetectChapters is false, wrap full content in a single chapter
  if (chapters.length === 0) {
    const singleTitle = exth.title || mobiFullName || pdbName || 'Full Content';
    chapters = [
      {
        id: generateId(),
        title: singleTitle,
        level: 0,
        order: 0,
        content: sanitizeBookChapter(normalizedHtml, 'azw3'),
      },
    ];
  }

  // 10. Metadata Assembly
  const resolvedTitle = exth.title || mobiFullName || pdbName || 'Untitled AZW3 Book';
  const resolvedAuthor = exth.author || 'Unknown Author';

  const identifiers: Record<string, string> = {};
  if (exth.isbn) {
    identifiers.isbn = exth.isbn;
  }

  const metadata: Partial<BookMetadata> = {
    title: resolvedTitle,
    author: resolvedAuthor,
    description: exth.description,
    publisher: exth.publisher,
    publicationDate: exth.date,
    identifiers,
    language: exth.language,
  };

  const rawText = htmlToPlainText(decodedXhtml);

  return {
    chapters,
    metadata,
    rawText,
    coverImage,
  };
}
