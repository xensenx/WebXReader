/**
 * PDF parser for WebXReader.
 * Uses pdfjs-dist to extract metadata, table of contents (outline), and generate a cover image.
 */

import { pdfjsLib } from './pdf-init';
import type { Chapter, BookMetadata } from '../../types/book';
import { generateId } from '../../utils';
import { computeSafeCanvasSize, getPageRasterScale, releaseCanvas } from '../../formats/engines/page-raster-budget';

export interface PdfParseResult {
  metadata: Partial<BookMetadata>;
  tableOfContents: Chapter[];
  coverImage?: string;
  totalPages: number;
}

interface OutlineNode {
  title: string;
  dest: string | unknown[] | null;
  items?: OutlineNode[];
}

export async function verifyPdfReaderInput(bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const task = pdfjsLib.getDocument({ data: bytes, verbosity: -1, useSystemFonts: true });
  let disposal: Promise<void> | undefined;
  const dispose = () => disposal ??= task.destroy();
  const abort = () => { void dispose().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const pdf = await task.promise;
    signal.throwIfAborted();
    if (!pdf.numPages) throw new Error('The PDF has no readable pages.');
    await pdf.getPage(1);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', abort);
    await dispose();
  }
}

/**
 * Extracts a thumbnail cover from the first page of the PDF.
 */
async function extractCoverFromPage1(page: any, quiet: boolean): Promise<string | undefined> {
  let canvas: HTMLCanvasElement | undefined;
  try {
    if (typeof document === 'undefined') return undefined;

    const viewport = page.getViewport({ scale: 1.0 });
    if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) {
      return undefined;
    }
    const desiredWidth = 360;
    const preferredScale = Math.min(2.0, Math.max(0.4, desiredWidth / viewport.width));
    const scale = getPageRasterScale(viewport.width, viewport.height, preferredScale, 1200, 1_500_000);
    if (scale <= 0) return undefined;
    const thumbViewport = page.getViewport({ scale });
    const targetSize = computeSafeCanvasSize(thumbViewport.width, thumbViewport.height, 1200, 1_500_000);
    if (!targetSize) return undefined;

    canvas = document.createElement('canvas');
    canvas.width = targetSize.width;
    canvas.height = targetSize.height;
    const context = canvas.getContext('2d');

    if (!context) return undefined;

    const renderTask = page.render({
      canvas,
      canvasContext: context,
      viewport: thumbViewport,
    });

    await renderTask.promise;
    return canvas.toDataURL('image/jpeg', 0.85);
  } catch (err) {
    if (!quiet) console.warn('Could not extract PDF cover thumbnail:', err);
    return undefined;
  } finally {
    releaseCanvas(canvas);
  }
}

/**
 * Parses a PDF file from an ArrayBuffer.
 */
export async function parsePdf(arrayBuffer: ArrayBuffer, privateImport = false): Promise<PdfParseResult> {
  // Use a sliced copy for parsing so the original ArrayBuffer does not get detached
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(privateImport ? arrayBuffer : arrayBuffer.slice(0)),
    verbosity: privateImport ? -1 : undefined,
    useSystemFonts: true,
  });

  try {
    const pdfDoc = await loadingTask.promise;
    const totalPages = pdfDoc.numPages;

    // 1. Extract metadata
    const metadata: Partial<BookMetadata> = {};
    try {
      const metaDataObj = await pdfDoc.getMetadata();
      const info = metaDataObj?.info as Record<string, unknown> | undefined;

      if (info) {
        if (typeof info.Title === 'string' && info.Title.trim()) {
          metadata.title = info.Title.trim();
        }
        if (typeof info.Author === 'string' && info.Author.trim()) {
          metadata.author = info.Author.trim();
        }
        if (typeof info.Subject === 'string' && info.Subject.trim()) {
          metadata.description = info.Subject.trim();
        }
        if (typeof info.Producer === 'string' && info.Producer.trim()) {
          metadata.publisher = info.Producer.trim();
        }
        if (typeof info.CreationDate === 'string') {
          metadata.publicationDate = info.CreationDate;
        }
      }
    } catch {
      // Non-critical: metadata might not exist
    }

    // 2. Extract outline / Table of Contents
    const tableOfContents: Chapter[] = [];
    try {
      const outline = (await pdfDoc.getOutline()) as OutlineNode[] | null;

      if (outline && outline.length > 0) {
        let order = 0;
        for (const item of outline) {
          let pageNum = 1;
          if (Array.isArray(item.dest) && item.dest.length > 0) {
            try {
              const pageIndex = await pdfDoc.getPageIndex(item.dest[0] as any);
              pageNum = pageIndex + 1;
            } catch {
              // fallback
            }
          } else if (typeof item.dest === 'string') {
            try {
              const destArr = await pdfDoc.getDestination(item.dest);
              if (destArr && destArr.length > 0) {
                const pageIndex = await pdfDoc.getPageIndex(destArr[0] as any);
                pageNum = pageIndex + 1;
              }
            } catch {
              // fallback
            }
          }

          tableOfContents.push({
            id: generateId(),
            title: item.title?.trim() || `Section ${order + 1}`,
            href: `${pageNum}`,
            level: 0,
            order: order++,
          });
        }
      }
    } catch {
      // Outline extraction failed or empty
    }

    // If no outline was available, build page list for chapters (up to 500 pages)
    if (tableOfContents.length === 0) {
      const step = totalPages > 100 ? 5 : 1;
      let order = 0;
      for (let p = 1; p <= totalPages; p += step) {
        tableOfContents.push({
          id: generateId(),
          title: step > 1 ? `Pages ${p}–${Math.min(totalPages, p + step - 1)}` : `Page ${p}`,
          href: `${p}`,
          level: 0,
          order: order++,
        });
      }
    }

    // 3. Extract cover image from page 1
    let coverImage: string | undefined;
    try {
      const page1 = await pdfDoc.getPage(1);
      coverImage = await extractCoverFromPage1(page1, privateImport);
    } catch {
      // optional
    }

    return {
      metadata,
      tableOfContents,
      coverImage,
      totalPages,
    };
  } finally {
    await loadingTask.destroy();
  }
}
