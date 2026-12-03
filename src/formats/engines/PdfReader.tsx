/**
 * Fixed-layout PDF reader powered by pdfjs-dist.
 *
 * Supports continuous vertical scrolling, continuous horizontal ribbon scrolling,
 * single-page pagination, and double-sided facing spreads with interactive 2D zoom/pan.
 */

import {
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useCallback,
  useImperativeHandle,
  forwardRef,
  type KeyboardEvent,
} from 'react';
import { AlertCircle, ChevronLeft, ChevronRight } from 'lucide-react';
import { pdfjsLib } from '../../core/parsing/pdf-init';
import { createTextExcerpt, findTextMatches, findTextRange } from '../../utils/text-search';
import { showTransientSearchHighlight } from '../../utils/transient-search-highlight';
import type { ReaderSearchResult } from '../../components/reader/search-types';
import type { ReadingMode } from '../../types/book';
import { getPdfDisplayScale, PdfPageView, type PdfDocument, type PageSize } from './PdfPageView';
import { PdfDoubleSidedReader } from './PdfDoubleSidedReader';
import { getPdfPageVisibility, getPdfPageWindow, type PdfPageWindow } from './pdf-page-window';
import { findLeadingPage } from './visible-page';
import styles from './PdfReader.module.css';

export interface PdfReaderHandle {
  goToPage: (pageNum: number) => void;
  goToProgress: (fraction: number) => void;
  previewZoom: (zoom: number, target?: PdfZoomTarget) => void;
  search: (query: string) => Promise<ReaderSearchResult[]>;
  goToSearchMatch: (pageNumber: number, query: string, matchIndex: number) => Promise<void>;
}

export interface PdfZoomAnchor {
  id: number;
  pageNumber?: number;
  pageX?: number;
  pageY?: number;
  viewportX: number;
  viewportY: number;
  scrollRatioX: number;
  scrollRatioY: number;
}

export type PdfZoomTarget = PdfZoomAnchor | Pick<PdfZoomAnchor, 'viewportX' | 'viewportY'>;

export interface PdfReaderProps {
  fileData: ArrayBuffer;
  initialPage?: number;
  bookmarkFraction?: number;
  readingMode?: ReadingMode;
  onProgressUpdate: (chapterId: string, progressFraction: number, pageIndex: number) => void;
  onToggleControls?: () => void;
  readerZoom?: number;
  zoomAnchor?: PdfZoomAnchor;
  onZoomGesture?: (deltaY: number, point?: { x: number; y: number }) => void;
  invertColors?: boolean;
}

interface PdfSearchPage {
  pageNumber: number;
  text: string;
}

interface PdfZoomPreviewTransform {
  scale: number;
  translateX: number;
  translateY: number;
  horizontalEdge?: 'start' | 'end';
}

function clampHorizontalPreview(
  viewport: HTMLElement,
  stack: HTMLElement,
  preview: PdfZoomPreviewTransform
): PdfZoomPreviewTransform {
  const first = stack.firstElementChild;
  const last = stack.lastElementChild;
  if (!(first instanceof HTMLElement) || !(last instanceof HTMLElement)) return preview;

  const { scale, translateX, translateY } = preview;
  const { scrollLeft, scrollTop, clientWidth, clientHeight } = viewport;
  const left = stack.offsetLeft;
  const top = stack.offsetTop;
  // Adding the transform can make the stack the pages' offset parent.
  const leadingEdge = first.offsetLeft - (first.offsetParent === stack ? 0 : left);
  const trailingEdge = last.offsetLeft + last.offsetWidth - (last.offsetParent === stack ? 0 : left);
  const trailingMargin = viewport.scrollWidth - left - trailingEdge;
  const scaledHeight = stack.offsetHeight * scale;
  const overflowY = Math.max(0, scaledHeight - (clientHeight - 2 * top));
  const scrollableWidth = overflowY > 0 ? clientWidth : viewport.offsetWidth;
  // Match the settled scroll limits at the first and last sheet during the preview.
  const maxX = scrollLeft + leadingEdge * (1 - scale);
  const minX = scrollLeft + scrollableWidth - trailingMargin - left - trailingEdge * scale;
  const centerY = scrollTop + clientHeight / 2 - top - scaledHeight / 2;
  const horizontalEdge = minX >= maxX || translateX >= maxX ? 'start' : translateX <= minX ? 'end' : undefined;
  return {
    scale,
    translateX: Math.min(maxX, Math.max(minX, translateX)),
    translateY: Math.max(centerY - overflowY / 2, Math.min(centerY + overflowY / 2, translateY)),
    horizontalEdge,
  };
}

function getVerticalResizeAnchor(viewport: HTMLElement, stack: HTMLElement, viewportTop: number, zoom: number) {
  const page = findLeadingPage(stack.children, (bounds) => bounds.bottom > viewportTop + 16);
  if (!(page instanceof HTMLElement)) return null;
  const top = page.offsetTop;
  return { page, top, height: page.offsetHeight, scrollTop: viewport.scrollTop, zoom };
}

/**
 * Determines whether a pointer event target resides within selectable PDF text spans.
 *
 * @param target Candidate DOM element receiving pointer interaction.
 * @returns True if target is a text span, textLayer container, or page text content.
 */
const isTextTarget = (target: HTMLElement | null): boolean => {
  if (!target) return false;
  return Boolean(
    target.closest(`.${styles.textLayer}`) ||
    target.tagName === 'SPAN' ||
    target.closest('span')
  );
};

/**
 * Interactive fixed-layout PDF reader component supporting scroll, paginated, and double-sided modes.
 */
export const PdfReader = forwardRef<PdfReaderHandle, PdfReaderProps>(function PdfReader(
  {
    fileData,
    initialPage = 1,
    bookmarkFraction = 0,
    readingMode = 'scroll',
    onProgressUpdate,
    onToggleControls,
    readerZoom = 1,
    zoomAnchor,
    onZoomGesture,
    invertColors = false,
  },
  ref
) {
  const isDoubleSided = readingMode === 'vertical';
  const isHorizontal = readingMode === 'horizontal';
  const isPaginated = readingMode === 'paginated';
  const isVerticalScroll = !isDoubleSided && !isHorizontal && !isPaginated;
  const isContinuous = isVerticalScroll || isHorizontal;

  const [pdfDoc, setPdfDoc] = useState<PdfDocument | null>(null);
  const [currentPage, setPage] = useState<number>(Math.max(1, initialPage));
  const currentPageRef = useRef(currentPage);
  const setCurrentPage = useCallback((page: number) => {
    currentPageRef.current = page;
    setPage(page);
  }, []);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [pageSizes, setPageSizes] = useState<Record<number, PageSize>>({});
  const widestPage = useMemo(
    () => Object.values(pageSizes).reduce((widest, page) => Math.max(widest, page.width), 0) || 612,
    [pageSizes],
  );
  const [measuredLayout, setMeasuredLayout] = useState<{ document: PdfDocument; allPages: boolean }>();
  const pageLayoutReady = isPaginated || (measuredLayout?.document === pdfDoc && (isDoubleSided || measuredLayout.allPages));
  const restoredLayoutRef = useRef<{ document: PdfDocument; mode: ReadingMode } | undefined>(undefined);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [pageWindow, setPageWindow] = useState<PdfPageWindow>();
  const [isPanning, setIsPanning] = useState(false);
  const [isSpaceDown, setIsSpaceDown] = useState(false);

  const resizeAnchorRef = useRef<ReturnType<typeof getVerticalResizeAnchor>>(null);
  const settledResizeAnchorRef = useRef<ReturnType<typeof getVerticalResizeAnchor>>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const pageStackRef = useRef<HTMLDivElement>(null);
  const previewTransformRef = useRef<PdfZoomPreviewTransform | null>(null);
  const deferredRendersRef = useRef(new Set<() => void>());
  const lastZoomAnchorRef = useRef<PdfZoomAnchor | undefined>(undefined);
  const initialPageRef = useRef(initialPage);
  const bookmarkFractionRef = useRef(Math.min(1, Math.max(0, bookmarkFraction)));
  const onProgressUpdateRef = useRef(onProgressUpdate);
  const scrollFrameRef = useRef<number | null>(null);
  const previousReaderZoomRef = useRef(readerZoom);
  const searchIndexRef = useRef<{ document: PdfDocument; promise: Promise<PdfSearchPage[]> } | null>(null);
  const doubleSidedRef = useRef<PdfReaderHandle>(null);

  const isMouseDownRef = useRef(false);
  const isSpaceDownRef = useRef(false);
  const spaceDraggedRef = useRef(false);
  const dragStartRef = useRef<{ x: number; y: number; scrollLeft: number; scrollTop: number }>({
    x: 0,
    y: 0,
    scrollLeft: 0,
    scrollTop: 0,
  });
  const hasDraggedRef = useRef(false);

  onProgressUpdateRef.current = onProgressUpdate;

  useEffect(() => {
    initialPageRef.current = initialPage;
  }, [initialPage]);

  const setPageSize = useCallback((pageNumber: number, size: PageSize) => {
    setPageSizes((previous) => {
      const current = previous[pageNumber];
      if (current && current.width === size.width && current.height === size.height) return previous;
      return { ...previous, [pageNumber]: size };
    });
  }, []);

  const scrollToPage = useCallback(
    (pageNumber: number, behavior: ScrollBehavior = 'smooth') => {
      const viewport = viewportRef.current;
      const page = pageStackRef.current?.querySelector<HTMLElement>(`[data-pdf-page="${pageNumber}"]`);
      if (!viewport || !page) return;

      if (isHorizontal) {
        viewport.scrollTo({ left: Math.max(0, page.offsetLeft - 24), behavior });
      } else if (isPaginated) {
        viewport.scrollTo({ top: 0, left: 0, behavior: 'auto' });
      } else {
        viewport.scrollTo({ top: Math.max(0, page.offsetTop - 16), behavior });
      }
    },
    [isHorizontal, isPaginated]
  );

  const deferWhileZooming = useCallback((resume: () => void) => {
    if (!previewTransformRef.current) return;
    const pending = deferredRendersRef.current;
    pending.add(resume);
    return () => { pending.delete(resume); };
  }, []);

  const clearZoomPreview = useCallback((stack: HTMLElement | null | undefined) => {
    if (stack) {
      stack.style.transform = '';
      stack.style.transformOrigin = '';
    }
    previewTransformRef.current = null;
    const pending = deferredRendersRef.current;
    for (const resume of pending) resume();
    pending.clear();
  }, []);

  const previewZoom = useCallback(
    (nextZoom: number, target?: PdfZoomTarget) => {
      if (isDoubleSided && doubleSidedRef.current) {
        doubleSidedRef.current.previewZoom(nextZoom, target);
        return;
      }

      const viewport = viewportRef.current;
      const pageStack = pageStackRef.current ?? viewport?.querySelector<HTMLElement>('[class*="Stack"]');
      if (!viewport || !pageStack) return;

      const scale = nextZoom / readerZoom;
      if (target && 'id' in target) lastZoomAnchorRef.current = target;
      if (Math.abs(scale - 1) < 1e-7) {
        clearZoomPreview(pageStack);
        return;
      }

      const width = viewport.clientWidth;
      const height = viewport.clientHeight;
      const anchorX = target ? Math.max(0, Math.min(width, target.viewportX)) : width / 2;
      const anchorY = target ? Math.max(0, Math.min(height, target.viewportY)) : height / 2;
      const stackLeft = pageStack.offsetLeft;
      const scrollLeft = viewport.scrollLeft;
      const scrollTop = viewport.scrollTop;
      const stackX = scrollLeft + anchorX - stackLeft;
      const stackY = scrollTop + anchorY - pageStack.offsetTop;

      // Apply each input delta to the current preview so changing direction or
      // moving the pointer does not re-anchor the entire gesture to the old layout.
      const previous = previewTransformRef.current;
      const step = scale / (previous?.scale ?? 1);
      let preview: PdfZoomPreviewTransform = {
        scale,
        translateX: (previous?.translateX ?? 0) * step + stackX * (1 - step),
        translateY: (previous?.translateY ?? 0) * step + stackY * (1 - step),
      };

      if (isHorizontal) {
        preview = clampHorizontalPreview(viewport, pageStack, preview);
      } else if (isVerticalScroll) {
        // Preview the bounds of the settled layout. In particular, zooming out
        // at the top of the document cannot push the first page below its margin.
        const baseWidth = Math.floor(widestPage * getPdfDisplayScale(widestPage, width, readerZoom));
        const previewWidth = baseWidth * scale;
        const inset = Math.max(0, pageStack.offsetWidth - baseWidth) * scale / 2;
        const spareWidth = width - 2 * stackLeft - previewWidth;
        const leftLimit = scrollLeft - inset + Math.max(0, spareWidth) / 2;
        preview.translateX = Math.max(leftLimit + Math.min(0, spareWidth), Math.min(leftLimit, preview.translateX));

        const maxScrollTop = Math.max(0, viewport.scrollHeight - height + pageStack.offsetHeight * (scale - 1));
        preview.translateY = Math.max(scrollTop - maxScrollTop, Math.min(scrollTop, preview.translateY));
      } else if (isPaginated && pageStack.firstElementChild instanceof HTMLElement) {
        const page = pageStack.firstElementChild;
        const stackTop = pageStack.offsetTop;
        const limitX = scrollLeft + (width - 2 * stackLeft - pageStack.offsetWidth * scale) / 2;
        const limitY = scrollTop + (height - 2 * stackTop - pageStack.offsetHeight * scale) / 2;
        if (page.offsetWidth * scale <= width - 2 * stackLeft) preview.translateX = limitX;
        if (page.offsetHeight * scale <= height - 2 * stackTop) preview.translateY = limitY;
      }

      pageStack.style.transformOrigin = '0 0';
      pageStack.style.transform = `matrix(${scale}, 0, 0, ${scale}, ${preview.translateX}, ${preview.translateY})`;
      previewTransformRef.current = preview;
    },
    [readerZoom, isDoubleSided, isHorizontal, isPaginated, isVerticalScroll, clearZoomPreview, widestPage]
  );

  const goToPage = useCallback(
    (pageNum: number, behavior: ScrollBehavior = 'smooth') => {
      const clamped = Math.max(1, Math.min(pageNum, totalPages));
      setCurrentPage(clamped);
      if (isDoubleSided && doubleSidedRef.current) {
        doubleSidedRef.current.goToPage(clamped);
      } else {
        requestAnimationFrame(() => scrollToPage(clamped, behavior));
      }
    },
    [scrollToPage, totalPages, isDoubleSided, setCurrentPage]
  );

  const handleSpreadProgress = useCallback((chapterId: string, fraction: number, pageIndex: number) => {
    setCurrentPage(pageIndex + 1);
    onProgressUpdateRef.current(chapterId, fraction, pageIndex);
  }, [setCurrentPage]);

  const searchPdf = useCallback(
    async (query: string): Promise<ReaderSearchResult[]> => {
      const normalizedQuery = query.trim();
      if (!pdfDoc || normalizedQuery.length < 2) return [];

      if (searchIndexRef.current?.document !== pdfDoc) {
        const document = pdfDoc;
        const promise = (async () => {
          const pages: PdfSearchPage[] = [];
          const batchSize = 6;
          for (let start = 1; start <= document.numPages; start += batchSize) {
            const batch = await Promise.all(
              Array.from(
                { length: Math.min(batchSize, document.numPages - start + 1) },
                async (_, offset) => {
                  const pageNumber = start + offset;
                  try {
                    const page = await document.getPage(pageNumber);
                    const content = await page.getTextContent();
                    let text = '';
                    for (const item of content.items) {
                      if (!('str' in item)) continue;
                      if (text && !/\s$/.test(text) && item.str && !/^\s/.test(item.str)) text += ' ';
                      text += item.str;
                      if (item.hasEOL && !text.endsWith('\n')) text += '\n';
                    }
                    return { pageNumber, text };
                  } catch {
                    return { pageNumber, text: '' };
                  }
                }
              )
            );
            pages.push(...batch);
            await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
          }
          return pages;
        })();
        searchIndexRef.current = { document: pdfDoc, promise };
      }

      const pages = await searchIndexRef.current.promise;
      const results: ReaderSearchResult[] = [];
      for (const page of pages) {
        const matches = findTextMatches(page.text, normalizedQuery, 100 - results.length, true);
        matches.forEach((match, matchIndex) => {
          results.push({
            chapterId: String(page.pageNumber),
            chapterTitle: `Page ${page.pageNumber}`,
            ...createTextExcerpt(page.text, match),
            offset: match.start,
            matchIndex,
            pageNumber: page.pageNumber,
          });
        });
        if (results.length >= 100) break;
      }
      return results;
    },
    [pdfDoc]
  );

  const goToSearchMatch = useCallback(
    async (pageNumber: number, query: string, matchIndex: number) => {
      goToPage(pageNumber, 'auto');
      const viewport = viewportRef.current;
      if (!viewport) return;

      for (let attempt = 0; attempt < 120; attempt++) {
        const page = pageStackRef.current?.querySelector<HTMLElement>(`[data-pdf-page="${pageNumber}"]`);
        const textLayer = page?.querySelector<HTMLElement>(`.${styles.textLayer}`);
        if (textLayer?.textContent?.trim()) {
          const range = findTextRange(textLayer, query, matchIndex, true);
          if (range) {
            showTransientSearchHighlight(range);
            const rect = range.getBoundingClientRect();
            const viewportRect = viewport.getBoundingClientRect();
            viewport.scrollTo({
              top: viewport.scrollTop + rect.top - viewportRect.top - viewport.clientHeight * 0.35,
              left: viewport.scrollLeft + rect.left - viewportRect.left - 24,
              behavior: 'smooth',
            });
            return;
          }
        }
        await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
      }
    },
    [goToPage]
  );

  useImperativeHandle(
    ref,
    () => ({
      goToPage: (pageNum: number) => goToPage(pageNum),
      previewZoom,
      search: searchPdf,
      goToSearchMatch,
      goToProgress: (fraction: number) => {
        const clamped = Math.min(1, Math.max(0, fraction));
        const page = totalPages > 1 ? Math.round(clamped * (totalPages - 1)) + 1 : 1;
        if (isDoubleSided && doubleSidedRef.current) {
          doubleSidedRef.current.goToProgress(fraction);
          return;
        }
        if (isPaginated) {
          goToPage(page, 'auto');
          return;
        }

        const viewport = viewportRef.current;
        if (viewport) {
          if (isHorizontal) {
            viewport.scrollTo({
              left: clamped * Math.max(0, viewport.scrollWidth - viewport.clientWidth),
              behavior: 'smooth',
            });
          } else {
            viewport.scrollTo({
              top: clamped * Math.max(0, viewport.scrollHeight - viewport.clientHeight),
              behavior: 'smooth',
            });
          }
        } else {
          requestAnimationFrame(() => scrollToPage(page));
        }
      },
    }),
    [goToPage, goToSearchMatch, previewZoom, scrollToPage, searchPdf, totalPages, isDoubleSided, isHorizontal, isPaginated]
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setPdfDoc(null);
    setPageSizes({});
    setMeasuredLayout(undefined);
    restoredLayoutRef.current = undefined;
    setPageWindow(undefined);

    if (!fileData || fileData.byteLength < 32) {
      setLoading(false);
      return;
    }

    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(fileData.slice(0)),
      useSystemFonts: true,
    });

    loadingTask.promise
      .then((doc) => {
        if (!active) return;
        setPdfDoc(doc);
        setTotalPages(doc.numPages);
        const start = bookmarkFractionRef.current > 0
          ? Math.round(bookmarkFractionRef.current * (doc.numPages - 1)) + 1
          : Math.max(1, Math.min(initialPageRef.current, doc.numPages));
        setCurrentPage(start);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        console.error('Failed to load PDF document:', reason);
        setError(reason instanceof Error ? reason.message : 'Failed to parse PDF document.');
        setLoading(false);
      });

    return () => {
      active = false;
      void loadingTask.destroy();
    };
  }, [fileData, setCurrentPage]);

  // Pages resolve their size lazily. Book mode needs only the first page
  // for spread geometry; continuous modes need stable dimensions to seek.
  useEffect(() => {
    if (!pdfDoc || isPaginated) return;
    if (measuredLayout?.document === pdfDoc && (measuredLayout.allPages || isDoubleSided)) return;
    let active = true;
    const document = pdfDoc;
    async function measure() {
      const sizes: Record<number, PageSize> = {};
      const count = isDoubleSided ? 1 : document.numPages;
      for (let start = 1; start <= count && active; start += 4) {
        const length = Math.min(4, count - start + 1);
        await Promise.all(Array.from({ length }, async (_, index) => {
          const pageNumber = start + index;
          try {
            const page = await document.getPage(pageNumber);
            const { width, height } = page.getViewport({ scale: 1 });
            sizes[pageNumber] = { width, height };
          } catch {
            // The page renderer can still use the default size.
          }
        }));
      }
      if (!active) return;
      setPageSizes((previous) => ({ ...previous, ...sizes }));
      setMeasuredLayout({ document, allPages: !isDoubleSided });
    }
    void measure();
    return () => { active = false; };
  }, [pdfDoc, isDoubleSided, isPaginated, measuredLayout]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const stack = pageStackRef.current;
      if (isVerticalScroll && stack && !previewTransformRef.current && !resizeAnchorRef.current) {
        // A media query can move the shells before ResizeObserver runs.
        const settled = settledResizeAnchorRef.current;
        resizeAnchorRef.current = settled?.page.parentElement === stack &&
          settled.scrollTop === viewport.scrollTop && settled.zoom === readerZoom
          ? settled
          : getVerticalResizeAnchor(viewport, stack, viewport.getBoundingClientRect().top, readerZoom);
      }
      setLayoutVersion((version) => version + 1);
    });
    observer.observe(viewport);
    return () => {
      observer.disconnect();
      resizeAnchorRef.current = null;
    };
  }, [pdfDoc, isDoubleSided, isVerticalScroll, readerZoom]);

  useLayoutEffect(() => {
    const anchor = resizeAnchorRef.current;
    resizeAnchorRef.current = null;
    const viewport = viewportRef.current;
    if (!anchor || !viewport || !isVerticalScroll || anchor.zoom !== readerZoom ||
      previewTransformRef.current || anchor.page.parentElement !== pageStackRef.current) return;

    const { offsetTop: top, offsetHeight: height } = anchor.page;
    if (top === anchor.top && height === anchor.height) return;
    const localOffset = anchor.scrollTop + 16 - anchor.top;
    // Keep the reading edge inside the same page if that page became shorter.
    const offset = localOffset < anchor.height ? Math.min(localOffset, height - 1) : localOffset;
    viewport.scrollTop = Math.max(0, top + offset - 16);
  }, [layoutVersion, isVerticalScroll, readerZoom]);

  useLayoutEffect(() => {
    if (scrollFrameRef.current !== null) {
      cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    }
    clearZoomPreview(pageStackRef.current);
    lastZoomAnchorRef.current = undefined;
  }, [fileData, readingMode, clearZoomPreview]);

  useLayoutEffect(() => {
    const prevZoom = previousReaderZoomRef.current;
    previousReaderZoomRef.current = readerZoom;
    if (isDoubleSided || prevZoom === readerZoom) return;
    const wasZoomingOut = readerZoom < prevZoom;

    const pageStack = pageStackRef.current ?? viewportRef.current?.querySelector<HTMLElement>('[class*="Stack"]');
    const horizontalEdge = previewTransformRef.current?.horizontalEdge;
    clearZoomPreview(pageStack);

    const viewport = viewportRef.current;
    if (!viewport) return;

    const activeAnchor = zoomAnchor ?? lastZoomAnchorRef.current;
    lastZoomAnchorRef.current = undefined;

    const targetViewportX = activeAnchor?.viewportX ?? viewport.clientWidth / 2;
    const targetViewportY = activeAnchor?.viewportY ?? viewport.clientHeight / 2;

    const page = activeAnchor?.pageNumber
      ? pageStack?.querySelector<HTMLElement>(`[data-pdf-page="${activeAnchor.pageNumber}"]`)
      : null;
    const pageRect = page?.getBoundingClientRect();
    const viewportRect = viewport.getBoundingClientRect();
    const hasRenderedPage = Boolean(page && pageRect && (pageRect.height > 0 || pageRect.width > 0));

    if (hasRenderedPage && page && pageRect) {
      const anchorPageX = activeAnchor?.pageX ?? 0.5;
      const anchorPageY = activeAnchor?.pageY ?? 0.5;

      const currentAnchorViewportX = pageRect.left - viewportRect.left + pageRect.width * anchorPageX;
      const currentAnchorViewportY = pageRect.top - viewportRect.top + pageRect.height * anchorPageY;

      const deltaX = currentAnchorViewportX - targetViewportX;
      const deltaY = currentAnchorViewportY - targetViewportY;

      const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      let nextScrollLeft = Math.max(0, Math.min(maxScrollLeft, Math.round(viewport.scrollLeft + deltaX)));
      if (horizontalEdge === 'start') nextScrollLeft = 0;
      if (horizontalEdge === 'end') nextScrollLeft = maxScrollLeft;
      if (wasZoomingOut && readerZoom <= 1.0 && isPaginated) nextScrollLeft = Math.round(maxScrollLeft / 2);
      const nextScrollTop = Math.max(0, Math.min(maxScrollTop, Math.round(viewport.scrollTop + deltaY)));

      viewport.scrollTo({
        left: nextScrollLeft,
        top: nextScrollTop,
        behavior: 'auto',
      });
      return;
    }

    if (readerZoom <= 1.0 && !isHorizontal) {
      // Zoomed out to <= 100%: reset horizontal scroll to center and preserve vertical scroll
      const maxScrollX = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      viewport.scrollTo({
        left: Math.round(maxScrollX / 2),
        top: viewport.scrollTop,
        behavior: 'auto',
      });
      return;
    }

    const zoomRatio = prevZoom > 0 ? readerZoom / prevZoom : 1;
    const docX = viewport.scrollLeft + targetViewportX;
    const docY = viewport.scrollTop + targetViewportY;

    if (isHorizontal) {
      const nextScrollLeft = Math.max(0, Math.round(docX * zoomRatio - targetViewportX));
      const nextScrollTop = Math.max(0, Math.round((viewport.scrollHeight - viewport.clientHeight) / 2));
      viewport.scrollTo({ left: nextScrollLeft, top: nextScrollTop, behavior: 'auto' });
      return;
    }

    // Continuous vertical scroll: smoothly maintain the reading line without jumping
    const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
    const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const nextScrollTop = Math.max(0, Math.min(maxScrollTop, Math.round(docY * zoomRatio - targetViewportY)));
    const nextScrollLeft = wasZoomingOut && readerZoom <= 1.0
      ? Math.round(maxScrollLeft / 2)
      : Math.max(0, Math.min(maxScrollLeft, Math.round(docX * zoomRatio - targetViewportX)));

    viewport.scrollTo({
      left: nextScrollLeft,
      top: nextScrollTop,
      behavior: 'auto',
    });
  }, [readerZoom, zoomAnchor, isDoubleSided, isHorizontal, isPaginated, clearZoomPreview]);

  // Keep single page centered on page switch in paginated mode
  useEffect(() => {
    if (!isPaginated) return;
    const frame = requestAnimationFrame(() => {
      viewportRef.current?.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    });
    return () => cancelAnimationFrame(frame);
  }, [currentPage, isPaginated]);

  // Ensure paginated mode reports progress when changing pages even without scroll events
  useEffect(() => {
    if (!isPaginated || !pdfDoc || totalPages < 1) return;
    const fraction = totalPages > 1 ? (currentPage - 1) / (totalPages - 1) : 0;
    onProgressUpdateRef.current(String(currentPage), Math.min(1, Math.max(0, fraction)), currentPage - 1);
  }, [currentPage, isPaginated, pdfDoc, totalPages]);

  const updatePageWindow = useCallback((stack: HTMLDivElement, bounds: DOMRect) => {
    // During a gesture keep the already-buffered canvases. Measuring transformed
    // pages every frame would make work grow with document length.
    if (previewTransformRef.current) return;
    const viewport = viewportRef.current;
    if (isVerticalScroll && viewport) {
      settledResizeAnchorRef.current = getVerticalResizeAnchor(viewport, stack, bounds.top, readerZoom);
    }
    const next = getPdfPageWindow(stack.children, bounds, isHorizontal);
    setPageWindow((previous) =>
      previous?.firstVisible === next.firstVisible && previous.lastVisible === next.lastVisible &&
      previous.firstBuffered === next.firstBuffered && previous.lastBuffered === next.lastBuffered ? previous : next
    );
  }, [isHorizontal, isVerticalScroll, readerZoom]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const stack = pageStackRef.current;
    if (isContinuous && viewport && stack) {
      updatePageWindow(stack, viewport.getBoundingClientRect());
    }
  }, [isContinuous, pageLayoutReady, pageSizes, layoutVersion, readerZoom, zoomAnchor, updatePageWindow]);

  const reportScrollPosition = useCallback(() => {
    const viewport = viewportRef.current;
    const stack = pageStackRef.current;
    if (!viewport || !stack || totalPages < 1) return;

    if (isPaginated) return; // Its page-change effect publishes progress once.

    const rect = viewport.getBoundingClientRect();
    if (isContinuous) updatePageWindow(stack, rect);
    const maxScroll = isHorizontal
      ? viewport.scrollWidth - viewport.clientWidth
      : viewport.scrollHeight - viewport.clientHeight;
    const offset = isHorizontal ? viewport.scrollLeft : viewport.scrollTop;
    const edge = isHorizontal ? rect.left + 24 : rect.top + 16;
    const lastPageInView = maxScroll > 1 && offset >= maxScroll - 1;
    const page = lastPageInView
      ? stack.lastElementChild
      : findLeadingPage(stack.children, (bounds) => (isHorizontal ? bounds.right : bounds.bottom) > edge);
    const visiblePage = Number(page?.getAttribute('data-pdf-page'));
    if (!visiblePage) return;
    const fraction = maxScroll > 0 ? Math.min(1, Math.max(0, offset / maxScroll)) : 0;
    setCurrentPage(visiblePage);
    onProgressUpdateRef.current(String(visiblePage), fraction, visiblePage - 1);
  }, [isHorizontal, isPaginated, isContinuous, totalPages, updatePageWindow, setCurrentPage]);

  // Apply a saved fraction once. Every layout change thereafter starts at the
  // page the user was reading in the layout they just left.
  useLayoutEffect(() => {
    if (!pdfDoc || !pageLayoutReady) return;
    const previous = restoredLayoutRef.current;
    if (previous?.document === pdfDoc && previous.mode === readingMode) return;
    restoredLayoutRef.current = { document: pdfDoc, mode: readingMode };
    const viewport = viewportRef.current;
    if (!viewport || isDoubleSided || isPaginated) return;

    const fraction = previous?.document === pdfDoc ? 0 : bookmarkFractionRef.current;
    if (fraction > 0 && isHorizontal) {
      viewport.scrollLeft = fraction * Math.max(0, viewport.scrollWidth - viewport.clientWidth);
    } else if (fraction > 0) {
      viewport.scrollTop = fraction * Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    } else {
      scrollToPage(currentPageRef.current, 'auto');
    }
    reportScrollPosition();
  }, [pdfDoc, pageLayoutReady, readingMode, scrollToPage, isDoubleSided, isHorizontal, isPaginated, reportScrollPosition]);

  const handleScroll = useCallback(() => {
    if (previewTransformRef.current !== null) return;
    if (scrollFrameRef.current !== null) return;
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      if (previewTransformRef.current !== null) return;
      reportScrollPosition();
    });
  }, [reportScrollPosition]);

  useEffect(() => () => {
    if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current);
  }, []);

  useEffect(() => {
    const handleBlur = () => {
      isSpaceDownRef.current = false;
      spaceDraggedRef.current = false;
      setIsSpaceDown(false);
      isMouseDownRef.current = false;
      setIsPanning(false);
    };
    window.addEventListener('blur', handleBlur);
    return () => window.removeEventListener('blur', handleBlur);
  }, []);

  // Native wheel listener for 2D pan, Ctrl+wheel gesture zoom, and horizontal wheel conversion
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const handleWheelNative = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        if (onZoomGesture) {
          e.preventDefault();
          e.stopPropagation();
          const isZoomingIn = e.deltaY < 0;
          const viewportRect = viewport.getBoundingClientRect();
          const point = isZoomingIn
            ? { x: e.clientX, y: e.clientY }
            : {
                x: viewportRect.left + viewportRect.width / 2,
                y: viewportRect.top + viewportRect.height / 2,
              };
          onZoomGesture(e.deltaY, point);
        }
        return;
      }

      if (isHorizontal && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        const bottom = viewport.scrollHeight - viewport.clientHeight;
        const canPanVertically = e.deltaY > 0 ? viewport.scrollTop < bottom - 1 : viewport.scrollTop > 1;
        if (e.shiftKey || !canPanVertically) {
          e.preventDefault();
          viewport.scrollLeft += e.deltaY;
        }
      }
    };

    viewport.addEventListener('wheel', handleWheelNative, { passive: false });
    return () => {
      viewport.removeEventListener('wheel', handleWheelNative);
    };
  }, [isHorizontal, onZoomGesture]);

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest(`.${styles.navZone}`)) return;

    const viewport = viewportRef.current;
    if (!viewport) return;

    const isMiddleClick = e.button === 1;
    const isSpaceActive = isSpaceDownRef.current;

    // Check if user is clicking on selectable text spans
    if (!isMiddleClick && !isSpaceActive && isTextTarget(target)) {
      // Allow browser native text selection to proceed without pan hijacking
      isMouseDownRef.current = false;
      return;
    }

    if (isMiddleClick) {
      e.preventDefault();
    }

    isMouseDownRef.current = true;
    hasDraggedRef.current = false;
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      scrollLeft: viewport.scrollLeft,
      scrollTop: viewport.scrollTop,
    };
  }, []);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isMouseDownRef.current) return;
      if (e.buttons === 0) {
        isMouseDownRef.current = false;
        setIsPanning(false);
        return;
      }

      // If text selection is active, release pan grab
      const selection = window.getSelection();
      if (
        selection &&
        !selection.isCollapsed &&
        selection.toString().length > 0 &&
        !isSpaceDownRef.current &&
        e.button !== 1
      ) {
        isMouseDownRef.current = false;
        setIsPanning(false);
        return;
      }

      const dx = e.clientX - dragStartRef.current.x;
      const dy = e.clientY - dragStartRef.current.y;
      const canPan = readerZoom > 1 || isSpaceDownRef.current || e.button === 1;

      if (!hasDraggedRef.current && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) {
        hasDraggedRef.current = true;
        if (isSpaceDownRef.current) {
          spaceDraggedRef.current = true;
        }
        if (canPan) {
          setIsPanning(true);
          try {
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
          } catch {}
        }
      }

      if (hasDraggedRef.current && canPan) {
        const viewport = viewportRef.current;
        if (viewport) {
          viewport.scrollLeft = dragStartRef.current.scrollLeft - dx;
          viewport.scrollTop = dragStartRef.current.scrollTop - dy;
        }
      }
    },
    [readerZoom]
  );

  const handlePointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!isMouseDownRef.current) return;
    isMouseDownRef.current = false;
    setIsPanning(false);

    try {
      if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) {
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      }
    } catch {}

    if (hasDraggedRef.current) {
      setTimeout(() => {
        hasDraggedRef.current = false;
      }, 100);
    }
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    if (event.key === ' ' || event.code === 'Space') {
      const activeElement = document.activeElement;
      const isInput =
        activeElement instanceof HTMLInputElement ||
        activeElement instanceof HTMLTextAreaElement ||
        activeElement?.getAttribute('contenteditable') === 'true';
      if (!isInput) {
        event.preventDefault();
        if (!isSpaceDownRef.current) {
          isSpaceDownRef.current = true;
          spaceDraggedRef.current = false;
          setIsSpaceDown(true);
        }
        return;
      }
    }

    if (isHorizontal || isPaginated) {
      if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        goToPage(currentPage - 1);
      } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        event.preventDefault();
        goToPage(currentPage + 1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        goToPage(1);
      } else if (event.key === 'End') {
        event.preventDefault();
        goToPage(totalPages);
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        viewport.scrollBy({ top: event.key === 'ArrowDown' ? 64 : -64, behavior: 'auto' });
      }
      return;
    }

    if (event.key === 'PageDown' || event.key === 'ArrowDown') {
      event.preventDefault();
      viewport.scrollBy({ top: Math.max(160, viewport.clientHeight * 0.88), behavior: 'smooth' });
    } else if (event.key === 'PageUp' || event.key === 'ArrowUp') {
      event.preventDefault();
      viewport.scrollBy({ top: -Math.max(160, viewport.clientHeight * 0.88), behavior: 'smooth' });
    } else if (event.key === 'Home') {
      event.preventDefault();
      viewport.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (event.key === 'End') {
      event.preventDefault();
      viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'smooth' });
    }
  };

  const handleKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === ' ' || event.code === 'Space') {
      const wasDown = isSpaceDownRef.current;
      const hadDragged = spaceDraggedRef.current;
      isSpaceDownRef.current = false;
      spaceDraggedRef.current = false;
      setIsSpaceDown(false);

      if (wasDown && !hadDragged) {
        const viewport = viewportRef.current;
        if (!viewport) return;
        if (isHorizontal || isPaginated) {
          goToPage(currentPage + 1);
        } else {
          viewport.scrollBy({ top: Math.max(160, viewport.clientHeight * 0.88), behavior: 'smooth' });
        }
      }
    }
  };

  // Delegate double-sided spread mode to PdfDoubleSidedReader
  if (isDoubleSided && pdfDoc && pageLayoutReady) {
    return (
      <PdfDoubleSidedReader
        ref={doubleSidedRef}
        pdfDoc={pdfDoc}
        totalPages={totalPages}
        initialPage={currentPage}
        pageSizes={pageSizes}
        onProgressUpdate={handleSpreadProgress}
        onToggleControls={onToggleControls}
        readerZoom={readerZoom}
        zoomAnchor={zoomAnchor}
        onZoomGesture={onZoomGesture}
        searchPdf={searchPdf}
        invertColors={invertColors}
      />
    );
  }

  const stackClassName = isHorizontal
    ? styles.horizontalStack
    : isPaginated
      ? styles.paginatedStack
      : styles.pageStack;

  const currentLayoutMode: 'scroll' | 'horizontal' | 'paginated' = isHorizontal
    ? 'horizontal'
    : isPaginated
      ? 'paginated'
      : 'scroll';

  const visiblePages = isPaginated
    ? [currentPage]
    : Array.from({ length: totalPages }, (_, index) => index + 1);

  const pageStack = pdfDoc && pageLayoutReady && (
    <div ref={pageStackRef} className={stackClassName} data-pdf-page-stack={isContinuous || undefined}>
      {visiblePages.map((pageNumber) => {
        const initiallyVisible = isPaginated || pageNumber === initialPageRef.current;
        return (
          <PdfPageView
            key={pageNumber}
            pdfDoc={pdfDoc}
            pageNumber={pageNumber}
            viewportRef={viewportRef}
            pageSize={pageSizes[pageNumber]}
            readerZoom={readerZoom}
            layoutVersion={layoutVersion}
            initiallyVisible={initiallyVisible}
            visibility={isContinuous ? getPdfPageVisibility(pageNumber, pageWindow, initiallyVisible) : undefined}
            onPageSize={setPageSize}
            deferWhileZooming={deferWhileZooming}
            layoutMode={currentLayoutMode}
            invertColors={invertColors}
          />
        );
      })}
    </div>
  );

  return (
    <div
      className={`${styles.container} ${invertColors ? styles.containerInverted : ''} ${readerZoom > 1 ? styles.isZoomed : ''} ${isPanning ? styles.isPanning : ''} ${isSpaceDown ? styles.isHandTool : ''}`}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      tabIndex={0}
      autoFocus
      role="region"
      aria-label="PDF Document Viewer"
    >
      <div
        ref={viewportRef}
        className={styles.viewport}
        data-reader-viewport={
          isHorizontal
            ? 'pdf-horizontal-scroll'
            : isPaginated
              ? 'pdf-page'
              : 'pdf-vertical-scroll'
        }
        data-current-page={currentPage}
        onScroll={handleScroll}
        onClick={(event) => {
          if (hasDraggedRef.current) return;
          if (window.getSelection()?.toString()) return;
          if (event.target === viewportRef.current) onToggleControls?.();
        }}
      >
        {(loading || (pdfDoc && !pageLayoutReady)) && (
          <div className={styles.loadingOverlay}>
            <div className={styles.spinner} />
            <span>Loading PDF document…</span>
          </div>
        )}

        {error && (
          <div className={styles.errorOverlay}>
            <AlertCircle size={32} style={{ color: 'var(--color-danger)' }} />
            <p className={styles.errorText}>{error}</p>
          </div>
        )}

        {pageStack && (
          <div className={`${styles.zoomClip} ${isVerticalScroll ? '' : styles.centeredZoomClip}`}>{pageStack}</div>
        )}
      </div>

      {/* Floating navigation buttons for paginated and horizontal modes */}
      {(isHorizontal || isPaginated) && (
        <>
          <button
            className={`${styles.navZone} ${styles.navLeft}`}
            onClick={() => goToPage(currentPage - 1)}
            disabled={currentPage <= 1}
            title="Previous Page (ArrowLeft)"
            aria-label="Previous Page"
            type="button"
          >
            <div className={styles.navButton}>
              <ChevronLeft size={24} />
            </div>
          </button>
          <button
            className={`${styles.navZone} ${styles.navRight}`}
            onClick={() => goToPage(currentPage + 1)}
            disabled={currentPage >= totalPages}
            title="Next Page (ArrowRight)"
            aria-label="Next Page"
            type="button"
          >
            <div className={styles.navButton}>
              <ChevronRight size={24} />
            </div>
          </button>
          <div className={styles.pageBadge}>
            Page {currentPage} of {totalPages}
          </div>
        </>
      )}
    </div>
  );
});
