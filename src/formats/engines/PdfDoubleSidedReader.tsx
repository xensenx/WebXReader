import { useReaderPrivacy } from '../../features/reader/reader-privacy';
/**
 * Double-sided PDF Reader powered by PageFlip and PDF.js.
 *
 * Presents PDF documents as realistic two-page facing spreads with 3D page curl,
 * interactive 2D zoom/pan with left/center/right focus, and always-visible navigation buttons.
 */

import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useImperativeHandle,
  forwardRef,
  type KeyboardEvent,
} from 'react';
import { OnDemandPageFlip } from './on-demand-page-flip';
import 'page-flip/src/Style/stPageFlip.css';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { PdfDocument, PdfRenderTask, PageSize } from './PdfPageView';
import type { PdfReaderHandle, PdfZoomAnchor, PdfZoomTarget } from './PdfReader';
import type { ReaderSearchResult } from '../../components/reader/search-types';
import { computeSafeCanvasSize, getPageRasterScale, releaseCanvas } from './page-raster-budget';
import styles from './PdfDoubleSidedReader.module.css';

interface SpreadRender {
  zoom: number;
  task?: PdfRenderTask;
}

export interface PdfDoubleSidedReaderProps {
  pdfDoc: PdfDocument;
  totalPages: number;
  initialPage?: number;
  pageSizes: Record<number, PageSize>;
  onProgressUpdate: (chapterId: string, progressFraction: number, pageIndex: number) => void;
  onToggleControls?: () => void;
  readerZoom?: number;
  zoomAnchor?: PdfZoomAnchor;
  onZoomGesture?: (deltaY: number, point?: { x: number; y: number }) => void;
  searchPdf?: (query: string) => Promise<ReaderSearchResult[]>;
  invertColors?: boolean;
}

/**
 * Double-sided PDF reader presenting facing spreads with 3D paper curl and 2D zoom/pan.
 */
export const PdfDoubleSidedReader = forwardRef<PdfReaderHandle, PdfDoubleSidedReaderProps>(
  function PdfDoubleSidedReader(
    {
      pdfDoc,
      totalPages,
      initialPage = 1,
      pageSizes,
      onProgressUpdate,
      onToggleControls,
      readerZoom = 1,
      zoomAnchor,
      onZoomGesture,
      searchPdf,
      invertColors = false,
    },
    ref
  ) {
    const privateReader = useReaderPrivacy();
    const containerRef = useRef<HTMLDivElement>(null);
    const bookStageRef = useRef<HTMLDivElement>(null);
    const bookContainerRef = useRef<HTMLDivElement>(null);
    const pageFlipMountRef = useRef<HTMLDivElement | null>(null);
    const pageFlipRef = useRef<OnDemandPageFlip | null>(null);

    const [currentPageIndex, setCurrentPageIndex] = useState<number>(Math.max(0, initialPage - 1));
    const pageIndexRef = useRef(currentPageIndex);
    const [isPanning, setIsPanning] = useState(false);
    const [sideFocus, setSideFocus] = useState<'left' | 'center' | 'right' | 'custom'>('center');
    const [spreadDimensions, setSpreadDimensions] = useState<{
      pageWidth: number;
      pageHeight: number;
      isPortrait: boolean;
    } | null>(null);

    const isMouseDownRef = useRef(false);
    const dragStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
    const panStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
    const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
    const hasDraggedRef = useRef(false);
    const canvasesRef = useRef(new Map<number, HTMLCanvasElement>());
    const populatedCanvasesRef = useRef(new Set<number>());
    const renderJobsRef = useRef(new Map<number, SpreadRender>());
    const readerZoomRef = useRef(1);
    const committedZoomRef = useRef(1);
    const onProgressUpdateRef = useRef(onProgressUpdate);
    onProgressUpdateRef.current = onProgressUpdate;

    /**
     * Calculates single-page and two-page spread dimensions based on viewport bounds.
     */
    const baseWidth = pageSizes[1]?.width ?? 612;
    const baseHeight = pageSizes[1]?.height ?? 792;
    const calculateDimensions = useCallback(() => {
      const container = containerRef.current;
      if (!container) return null;

      const viewportW = container.clientWidth || window.innerWidth;
      const viewportH = container.clientHeight || window.innerHeight;

      const baseW = Math.max(1, baseWidth);
      const baseH = Math.max(1, baseHeight);
      const isPortrait = viewportW < 680;

      const maxPageW = Math.max(1, isPortrait ? viewportW - 48 : (viewportW - 80) / 2);
      const maxPageH = Math.max(1, viewportH - 64);

      const scale = Math.min(maxPageW / baseW, maxPageH / baseH);
      const pageWidth = Math.max(1, Math.floor(baseW * scale));
      const pageHeight = Math.max(1, Math.floor(baseH * scale));

      return { pageWidth, pageHeight, isPortrait };
    }, [baseWidth, baseHeight]);

    /**
     * Renders a given PDF page to its canvas element within the PageFlip mount.
     */
    const renderPageToCanvas = useCallback(
      async (pageNum: number, currentZoom: number) => {
        if (!pdfDoc || pageNum < 1 || pageNum > totalPages) return;

        const canvas = canvasesRef.current.get(pageNum);
        if (!canvas || !spreadDimensions) return;

        const jobs = renderJobsRef.current;
        const previous = jobs.get(pageNum);
        if (previous && previous.zoom >= currentZoom) return;
        previous?.task?.cancel();
        const job: SpreadRender = { zoom: currentZoom };
        jobs.set(pageNum, job);

        try {
          const page = await pdfDoc.getPage(pageNum);
          if (jobs.get(pageNum) !== job) return;
          const baseViewport = page.getViewport({ scale: 1 });
          const scale = Math.min(spreadDimensions.pageWidth / baseViewport.width, spreadDimensions.pageHeight / baseViewport.height);
          const viewport = page.getViewport({ scale });

          const preferredDpr = Math.min(2.5, (window.devicePixelRatio || 1) * Math.max(1, currentZoom));
          const targetDpr = getPageRasterScale(viewport.width, viewport.height, preferredDpr, 4096, 4_000_000);
          const safeSize = targetDpr > 0
            ? computeSafeCanvasSize(viewport.width * targetDpr, viewport.height * targetDpr, 4096, 4_000_000)
            : null;
          if (!safeSize) {
            jobs.delete(pageNum);
            return;
          }

          const stagingCanvas = document.createElement('canvas');
          stagingCanvas.width = safeSize.width;
          stagingCanvas.height = safeSize.height;

          try {
            const ctx = stagingCanvas.getContext('2d', { alpha: false });
            if (!ctx) {
              jobs.delete(pageNum);
              return;
            }

            const task = page.render({
              canvas: stagingCanvas,
              canvasContext: ctx,
              viewport,
              transform: targetDpr === 1 ? undefined : [targetDpr, 0, 0, targetDpr, 0, 0],
            });
            job.task = task;
            await task.promise;
            if (jobs.get(pageNum) !== job) return;
            job.task = undefined;

            // Double-buffered copy to visible canvas prevents blank flickering
            populatedCanvasesRef.current.add(pageNum);
            canvas.width = safeSize.width;
            canvas.height = safeSize.height;
            const visibleCtx = canvas.getContext('2d', { alpha: false });
            if (visibleCtx) {
              visibleCtx.drawImage(stagingCanvas, 0, 0);
              pageFlipRef.current?.refreshCanvasCopy(canvas);
            } else {
              jobs.delete(pageNum);
            }
          } finally {
            releaseCanvas(stagingCanvas);
          }
        } catch (err) {
          if (jobs.get(pageNum) !== job) return;
          jobs.delete(pageNum);
          if (err instanceof Error && err.name === 'RenderingCancelledException') return;
          if (!privateReader) console.error(`Failed to render page ${pageNum} in double-sided mode:`, err);
        }
      },
      [pdfDoc, privateReader, totalPages, spreadDimensions]
    );

    /**
     * Lazy-renders pages adjacent to the current viewport to conserve resources.
     * Pages far outside the nearby buffer are cleared to release GPU canvas memory.
     */
    const renderNearbyPages = useCallback(
      (activePageNum: number, zoom: number) => {
        const start = Math.max(1, activePageNum - 2);
        const end = Math.min(totalPages, activePageNum + 3);
        renderJobsRef.current.forEach((job, p) => {
          if (p >= start && p <= end) return;
          renderJobsRef.current.delete(p);
          job.task?.cancel();
        });
        // A failed higher resolution render can leave an older bitmap in place.
        populatedCanvasesRef.current.forEach((p) => {
          if (p >= start && p <= end) return;
          populatedCanvasesRef.current.delete(p);
          const distantCanvas = canvasesRef.current.get(p);
          if (distantCanvas) {
            distantCanvas.width = 0;
            distantCanvas.height = 0;
          }
        });

        for (const offset of [0, 1, -1, 2, -2, 3]) {
          const page = activePageNum + offset;
          if (page >= start && page <= end) void renderPageToCanvas(page, zoom);
        }
      },
      [renderPageToCanvas, totalPages]
    );

    /**
     * Computes pan boundary limits to constrain viewport motion during zooming.
     */
    const calculateMaxPan = useCallback(
      (zoomLevel = readerZoomRef.current) => {
        const container = containerRef.current;
        const dims = spreadDimensions;
        if (!dims || !container) return { maxX: 0, maxY: 0, spreadW: 0, spreadH: 0 };

        const spreadW = dims.isPortrait ? dims.pageWidth : dims.pageWidth * 2;
        const spreadH = dims.pageHeight;
        const scaledW = spreadW * zoomLevel;
        const scaledH = spreadH * zoomLevel;
        const viewportW = container.clientWidth || window.innerWidth;
        const viewportH = container.clientHeight || window.innerHeight;

        const sideCenterOffset = dims.isPortrait ? 0 : (spreadW / 4) * zoomLevel;
        const overflowX = Math.max(0, (scaledW - viewportW) / 2);
        const maxX = Math.max(sideCenterOffset, overflowX + 48);

        const overflowY = Math.max(0, (scaledH - viewportH) / 2);
        const maxY = overflowY > 0 ? overflowY + 48 : 48;

        return { maxX, maxY, spreadW, spreadH };
      },
      [spreadDimensions]
    );

    const applyPan = useCallback((x: number, y: number) => {
      panRef.current = { x, y };
      bookStageRef.current?.style.setProperty('--pdf-pan-x', `${x}px`);
      bookStageRef.current?.style.setProperty('--pdf-pan-y', `${y}px`);
    }, []);

    /**
     * Focuses the camera onto the left page, spine center, or right page when zoomed.
     */
    const focusSide = useCallback(
      (side: 'left' | 'center' | 'right', zoomLevel = readerZoomRef.current) => {
        const { maxX, spreadW } = calculateMaxPan(zoomLevel);
        let targetX = 0;
        if (side === 'left') {
          targetX = Math.min(maxX, (spreadW / 4) * zoomLevel);
        } else if (side === 'right') {
          targetX = Math.max(-maxX, -(spreadW / 4) * zoomLevel);
        } else {
          targetX = 0;
        }

        applyPan(targetX, 0);
        setSideFocus(side);
      },
      [calculateMaxPan, applyPan]
    );

    useLayoutEffect(() => {
      const container = containerRef.current;
      if (!container) return;
      const measure = () => {
        const dims = calculateDimensions();
        if (!dims) return;
        setSpreadDimensions((previous) => previous?.pageWidth === dims.pageWidth &&
          previous.pageHeight === dims.pageHeight && previous.isPortrait === dims.isPortrait ? previous : dims);
      };
      measure();
      if (typeof ResizeObserver === 'undefined') return;
      let timer: number;
      const observer = new ResizeObserver(() => {
        window.clearTimeout(timer);
        timer = window.setTimeout(measure, 90);
      });
      observer.observe(container);
      return () => {
        observer.disconnect();
        window.clearTimeout(timer);
      };
    }, [calculateDimensions]);

    // Rebuild the fixed-size sheets only after their fitted dimensions change.
    useEffect(() => {
      const bookContainer = bookContainerRef.current;
      const dims = spreadDimensions;
      if (!bookContainer || !dims || totalPages < 1) return;

      // Create dedicated mount container
      const mountEl = document.createElement('div');
      mountEl.style.width = `${dims.isPortrait ? dims.pageWidth : dims.pageWidth * 2}px`;
      mountEl.style.height = `${dims.pageHeight}px`;
      pageFlipMountRef.current = mountEl;
      bookContainer.appendChild(mountEl);

      let initialStart = Math.max(0, Math.min(totalPages - 1, pageIndexRef.current));
      if (!dims.isPortrait && initialStart % 2 !== 0) {
        initialStart -= 1;
      }
      const canvases = canvasesRef.current;
      const renderJobs = renderJobsRef.current;
      const populatedCanvases = populatedCanvasesRef.current;

      // Balance two-page spread with an even number of sheets
      const totalSheets = !dims.isPortrait && totalPages % 2 !== 0 ? totalPages + 1 : totalPages;
      for (let p = 1; p <= totalSheets; p++) {
        const sheet = document.createElement('div');
        sheet.className = styles.pageSheet;
        sheet.dataset.density = 'soft';
        sheet.setAttribute('aria-label', p <= totalPages ? `Page ${p}` : 'End of Book');

        const canvas = document.createElement('canvas');
        canvas.width = 0;
        canvas.height = 0;
        canvas.setAttribute('data-pdf-canvas', String(p));
        canvases.set(p, canvas);
        sheet.appendChild(canvas);

        const isLeft = (p - 1) % 2 === 0;
        const spineShadow = document.createElement('div');
        spineShadow.className = isLeft ? styles.spineShadowLeft : styles.spineShadowRight;
        sheet.appendChild(spineShadow);

        const pageEdge = document.createElement('div');
        pageEdge.className = isLeft ? styles.pageEdgeLeft : styles.pageEdgeRight;
        sheet.appendChild(pageEdge);

        mountEl.appendChild(sheet);
      }

      const pageFlip = new OnDemandPageFlip(mountEl, {
        width: dims.pageWidth,
        height: dims.pageHeight,
        size: 'fixed',
        minWidth: dims.pageWidth,
        maxWidth: dims.pageWidth,
        minHeight: dims.pageHeight,
        maxHeight: dims.pageHeight,
        drawShadow: true,
        maxShadowOpacity: 0.45,
        showCover: false,
        usePortrait: dims.isPortrait,
        startPage: initialStart,
        flippingTime: 430,
        useMouseEvents: readerZoomRef.current <= 1,
        showPageCorners: true,
        disableFlipByClick: true,
        autoSize: false,
      });

      pageFlipRef.current = pageFlip;
      pageFlip.loadFromHTML(mountEl.querySelectorAll(`.${styles.pageSheet}`));
      pageFlip.configureCanvasBook();
      setCurrentPageIndex(initialStart);

      pageFlip.on('flip', (e) => {
        const newIdx = typeof e.data === 'number' ? e.data : pageFlip.getCurrentPageIndex();
        pageIndexRef.current = newIdx;
        setCurrentPageIndex(newIdx);
        const pageNum = newIdx + 1;
        const fraction = totalPages > 1 ? newIdx / (totalPages - 1) : 0;
        onProgressUpdateRef.current(String(pageNum), Math.min(1, Math.max(0, fraction)), newIdx);
        renderNearbyPages(pageNum, committedZoomRef.current);
      });

      renderNearbyPages(initialStart + 1, committedZoomRef.current);

      return () => {
        try {
          pageFlip.destroy();
        } catch {}
        pageFlipRef.current = null;
        pageFlipMountRef.current = null;
        mountEl.remove();
        renderJobs.forEach((job) => job.task?.cancel());
        renderJobs.clear();
        canvases.clear();
        populatedCanvases.clear();
      };
    }, [totalPages, spreadDimensions, renderNearbyPages]);

    // Re-render nearby pages at higher resolution when zoom level settles
    useEffect(() => {
      if (readerZoom > 1) {
        const timer = window.setTimeout(() => renderNearbyPages(pageIndexRef.current + 1, readerZoom), 30);
        return () => window.clearTimeout(timer);
      }
    }, [readerZoom, renderNearbyPages]);

    const previewZoom = useCallback((zoom: number, target?: PdfZoomTarget) => {
      const previous = readerZoomRef.current;
      if (previous === zoom) return;
      readerZoomRef.current = zoom;
      bookStageRef.current?.style.setProperty('--pdf-reader-zoom', String(zoom));

      if ((previous <= 1) !== (zoom <= 1)) pageFlipRef.current?.setPointerInput(zoom <= 1);
      if (zoom <= 1) {
        applyPan(0, 0);
        setSideFocus('center');
        return;
      }

      let { x, y } = panRef.current;
      const container = containerRef.current;
      if (zoom > previous && container) {
        const width = container.clientWidth || window.innerWidth;
        const height = container.clientHeight || window.innerHeight;
        const anchorX = (target?.viewportX ?? width / 2) - width / 2;
        const anchorY = (target?.viewportY ?? height / 2) - height / 2;
        const scale = zoom / previous;
        x = anchorX + (x - anchorX) * scale;
        y = anchorY + (y - anchorY) * scale;
      } else {
        const ratio = (zoom - 1) / Math.max(0.01, previous - 1);
        x *= ratio;
        y *= ratio;
      }
      const { maxX, maxY } = calculateMaxPan(zoom);
      applyPan(Math.max(-maxX, Math.min(maxX, x)), Math.max(-maxY, Math.min(maxY, y)));
      setSideFocus('custom');
    }, [applyPan, calculateMaxPan]);

    useLayoutEffect(() => {
      if (committedZoomRef.current === readerZoom) return;
      committedZoomRef.current = readerZoom;
      previewZoom(readerZoom, zoomAnchor);
    }, [readerZoom, zoomAnchor, previewZoom]);

    useLayoutEffect(() => {
      const { maxX, maxY } = calculateMaxPan();
      const { x, y } = panRef.current;
      applyPan(Math.max(-maxX, Math.min(maxX, x)), Math.max(-maxY, Math.min(maxY, y)));
    }, [calculateMaxPan, applyPan]);

    // Apply color inversion to mounted PageFlip spread
    useEffect(() => {
      if (pageFlipMountRef.current) {
        if (invertColors) {
          pageFlipMountRef.current.classList.add(styles.pageInverted);
        } else {
          pageFlipMountRef.current.classList.remove(styles.pageInverted);
        }
      }
    }, [invertColors, renderNearbyPages]);

    // Native wheel listener for 2D pan and Ctrl+wheel zooming
    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      const handleWheelNative = (e: WheelEvent) => {
        if (e.ctrlKey || e.metaKey) {
          if (onZoomGesture) {
            e.preventDefault();
            onZoomGesture(e.deltaY, { x: e.clientX, y: e.clientY });
          }
          return;
        }

        if (readerZoomRef.current > 1) {
          e.preventDefault();
          const { maxX, maxY } = calculateMaxPan();
          const nextX = Math.max(-maxX, Math.min(maxX, panRef.current.x - (e.shiftKey ? e.deltaY : e.deltaX)));
          const nextY = Math.max(-maxY, Math.min(maxY, panRef.current.y - (e.shiftKey ? 0 : e.deltaY)));
          applyPan(nextX, nextY);
          setSideFocus('custom');
        }
      };

      container.addEventListener('wheel', handleWheelNative, { passive: false });
      return () => {
        container.removeEventListener('wheel', handleWheelNative);
      };
    }, [onZoomGesture, calculateMaxPan, applyPan]);

    const turnAdjacent = useCallback((direction: -1 | 1) => {
      const flip = pageFlipRef.current;
      if (!flip) return;
      flip.settleTurn();
      const index = flip.getCurrentPageIndex();
      if (direction === -1 && index > 0) flip.flipPrev();
      if (direction === 1 && index + (spreadDimensions?.isPortrait ? 1 : 2) < totalPages) flip.flipNext();
    }, [spreadDimensions, totalPages]);

    const turnToPage = useCallback(
      (pageNumber: number) => {
        let targetIdx = Math.max(0, Math.min(totalPages - 1, pageNumber - 1));
        if (spreadDimensions && !spreadDimensions.isPortrait && targetIdx % 2 !== 0) {
          targetIdx -= 1;
        }
        const flip = pageFlipRef.current;
        if (flip) {
          flip.settleTurn();
          flip.turnToPage(targetIdx);
        } else {
          pageIndexRef.current = targetIdx;
          setCurrentPageIndex(targetIdx);
        }
      },
      [totalPages, spreadDimensions]
    );

    useImperativeHandle(
      ref,
      () => ({
        goToPage: (pageNum: number) => turnToPage(pageNum),
        goToProgress: (fraction: number) => {
          const clamped = Math.min(1, Math.max(0, fraction));
          const page = totalPages > 1 ? Math.round(clamped * (totalPages - 1)) + 1 : 1;
          turnToPage(page);
        },
        previewZoom,
        search: async (query: string) => {
          return searchPdf ? searchPdf(query) : [];
        },
        goToSearchMatch: async (pageNumber: number) => { turnToPage(pageNumber); },
      }),
      [turnToPage, totalPages, searchPdf, previewZoom]
    );

    const handlePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 && e.button !== 1) return;
      const target = e.target as HTMLElement;
      if (target.closest(`.${styles.navZone}`) || target.closest(`.${styles.sideFocusControls}`)) return;

      if (readerZoomRef.current <= 1) return;
      isMouseDownRef.current = true;
      hasDraggedRef.current = false;
      dragStartRef.current = { x: e.clientX, y: e.clientY };
      panStartRef.current = { ...panRef.current };
    }, []);

    const handlePointerMove = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (!isMouseDownRef.current) return;
        if (e.buttons === 0) {
          isMouseDownRef.current = false;
          setIsPanning(false);
          return;
        }

        const dx = e.clientX - dragStartRef.current.x;
        const dy = e.clientY - dragStartRef.current.y;

        if (!hasDraggedRef.current && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) {
          hasDraggedRef.current = true;
          if (readerZoomRef.current > 1) {
            setIsPanning(true);
            setSideFocus('custom');
            try {
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            } catch {}
          }
        }

        if (hasDraggedRef.current && readerZoomRef.current > 1) {
          const { maxX, maxY } = calculateMaxPan();
          const nextX = Math.max(-maxX, Math.min(maxX, panStartRef.current.x + dx));
          const nextY = Math.max(-maxY, Math.min(maxY, panStartRef.current.y + dy));
          applyPan(nextX, nextY);
        }
      },
      [calculateMaxPan, applyPan]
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

    const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === ' ' && (e.target as HTMLElement).closest('button')) return;
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        turnAdjacent(-1);
      } else if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
        e.preventDefault();
        turnAdjacent(1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        turnToPage(1);
      } else if (e.key === 'End') {
        e.preventDefault();
        turnToPage(totalPages);
      }
    };

    const isPortrait = spreadDimensions?.isPortrait ?? false;
    const isFirstPage = currentPageIndex <= 0;
    const isLastPage = currentPageIndex >= totalPages - (isPortrait ? 1 : 2);

    return (
      <div
        ref={containerRef}
        className={`${styles.container} ${invertColors ? styles.containerInverted : ''} ${readerZoom > 1 ? styles.isZoomed : ''} ${isPanning ? styles.isPanning : ''}`}
        onKeyDown={handleKeyDown}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        data-reader-viewport="pdf-double-sided"
        tabIndex={0}
        autoFocus
        role="region"
        aria-label="Double-sided PDF spread viewer"
      >
        <div
          ref={bookStageRef}
          className={styles.bookStage}
          onClick={(e) => {
            if (hasDraggedRef.current) return;
            const target = e.target as HTMLElement;
            if (!target.closest(`.${styles.pageSheet}`)) {
              onToggleControls?.();
            }
          }}
        >
          <div ref={bookContainerRef} className={styles.bookContainer} style={spreadDimensions ? {
            width: spreadDimensions.pageWidth * (isPortrait ? 1 : 2),
            height: spreadDimensions.pageHeight,
          } : undefined} />
        </div>

        {/* Floating previous page button */}
        <button
          className={`${styles.navZone} ${styles.navLeft}`}
          onClick={() => turnAdjacent(-1)}
          disabled={isFirstPage}
          title="Previous Page (ArrowLeft)"
          aria-label="Previous Page"
          type="button"
        >
          <div className={styles.navButton}>
            <ChevronLeft size={24} />
          </div>
        </button>

        {/* Floating next page button */}
        <button
          className={`${styles.navZone} ${styles.navRight}`}
          onClick={() => turnAdjacent(1)}
          disabled={isLastPage}
          title="Next Page (ArrowRight)"
          aria-label="Next Page"
          type="button"
        >
          <div className={styles.navButton}>
            <ChevronRight size={24} />
          </div>
        </button>

        {/* Side focus controls when zoomed in */}
        {readerZoom > 1 && !isPortrait && (
          <div className={styles.sideFocusControls} aria-label="Page focus regions">
            <button
              className={`${styles.sideFocusBtn} ${sideFocus === 'left' ? styles.sideFocusBtnActive : ''}`}
              onClick={() => focusSide('left')}
              type="button"
            >
              Left Page
            </button>
            <button
              className={`${styles.sideFocusBtn} ${sideFocus === 'center' ? styles.sideFocusBtnActive : ''}`}
              onClick={() => focusSide('center')}
              type="button"
            >
              Center
            </button>
            <button
              className={`${styles.sideFocusBtn} ${sideFocus === 'right' ? styles.sideFocusBtnActive : ''}`}
              onClick={() => focusSide('right')}
              type="button"
            >
              Right Page
            </button>
          </div>
        )}

        {/* Page progress badge */}
        <div className={styles.pageBadge}>
          {spreadDimensions?.isPortrait
            ? `Page ${currentPageIndex + 1} of ${totalPages}`
            : `Pages ${currentPageIndex + 1}–${Math.min(totalPages, currentPageIndex + 2)} of ${totalPages}`}
        </div>
      </div>
    );
  }
);
