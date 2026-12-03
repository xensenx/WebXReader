import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  useReaderZoom,
  clampReaderZoom,
  getWheelDeltaPixels,
  getTouchZoomGesture,
  MIN_READER_ZOOM,
  MAX_READER_ZOOM,
  MIN_PDF_ZOOM,
  MAX_PDF_ZOOM,
} from '../components/reader/hooks/useReaderZoom';

describe('useReaderZoom Hook and Math Helpers', () => {
  it('clamps zoom within bounds for reflowable formats', () => {
    expect(clampReaderZoom(0.1, false)).toBe(MIN_READER_ZOOM);
    expect(clampReaderZoom(5.0, false)).toBe(MAX_READER_ZOOM);
    expect(clampReaderZoom(1.456, false)).toBe(1.46);
  });

  it('clamps zoom continuously within bounds for fixed-layout formats', () => {
    expect(clampReaderZoom(0.1, true)).toBe(MIN_PDF_ZOOM);
    expect(clampReaderZoom(10.0, true)).toBe(MAX_PDF_ZOOM);
    expect(clampReaderZoom(1.45678, true)).toBe(1.45678);
  });

  it('calculates wheel delta in pixels for line, page, and pixel modes', () => {
    const pixelEvent = { deltaMode: WheelEvent.DOM_DELTA_PIXEL, deltaY: 50 } as WheelEvent;
    expect(getWheelDeltaPixels(pixelEvent)).toBe(50);

    const lineEvent = { deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: 3 } as WheelEvent;
    expect(getWheelDeltaPixels(lineEvent)).toBe(48);

    const viewport = { clientHeight: 800 } as HTMLElement;
    const pageEvent = { deltaMode: WheelEvent.DOM_DELTA_PAGE, deltaY: 2 } as WheelEvent;
    expect(getWheelDeltaPixels(pageEvent, viewport)).toBe(1600);
  });

  it('calculates touch gesture pinch distance and center point', () => {
    const touchList = [
      { clientX: 100, clientY: 100 },
      { clientX: 100, clientY: 200 },
    ] as unknown as TouchList;

    const gesture = getTouchZoomGesture(touchList);
    expect(gesture).not.toBeNull();
    expect(gesture?.distance).toBe(100);
    expect(gesture?.point).toEqual({ x: 100, y: 150 });
  });

  it('finds a vertical PDF zoom anchor near the viewport without scanning the document', () => {
    vi.useFakeTimers();
    try {
      const stage = document.createElement('div');
      const viewport = document.createElement('div');
      viewport.dataset.readerViewport = 'pdf-vertical-scroll';
      viewport.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
      const stack = document.createElement('div');
      stack.dataset.pdfPageStack = 'true';
      viewport.appendChild(stack);
      stage.appendChild(viewport);
      const readPageBounds = vi.fn((index: number) => new DOMRect(40, index * 100 - 40000, 720, 90));
      for (let index = 0; index < 512; index++) {
        const page = document.createElement('div');
        page.dataset.pdfPage = String(index + 1);
        page.getBoundingClientRect = () => readPageBounds(index);
        stack.appendChild(page);
      }
      const stageRef = { current: stage };
      const previewZoom = vi.fn();
      const pdfReaderRef = { current: {
        previewZoom, goToPage: vi.fn(), goToProgress: vi.fn(),
        search: vi.fn(async () => []), goToSearchMatch: vi.fn(async () => {}),
      } };
      const { result } = renderHook(() => useReaderZoom({ sourceFormat: 'pdf', readerStageRef: stageRef, previewRefs: { pdfReaderRef } }));
      act(() => result.current.zoomBy(1.1, { x: 16, y: 335 }));
      expect(previewZoom).toHaveBeenCalledWith(1.1, { viewportX: 16, viewportY: 335 });
      expect(readPageBounds).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(150));
      expect(result.current.zoomAnchor?.pageNumber).toBe(404);
      expect(readPageBounds.mock.calls.length).toBeLessThan(16);
    } finally {
      vi.useRealTimers();
    }
  });

  it('manages reader zoom state, zoomBy, zoomTo, and resetZoom', () => {
    const stageElement = document.createElement('div');
    const stageRef = { current: stageElement };

    const { result } = renderHook(() =>
      useReaderZoom({
        sourceFormat: 'epub',
        readerStageRef: stageRef,
      })
    );

    expect(result.current.readerZoom).toBe(1);

    // Zoom in
    act(() => {
      result.current.zoomBy(1.2);
    });
    expect(result.current.readerZoom).toBeCloseTo(1.2, 2);

    // Zoom to specific target
    act(() => {
      result.current.zoomTo(2.0);
    });
    expect(result.current.readerZoom).toBe(2);

    // Reset zoom
    act(() => {
      result.current.resetZoom();
    });
    expect(result.current.readerZoom).toBe(1);
    expect(result.current.readerZoomRef.current).toBe(1);
  });

  it('previews horizontal EPUB zoom immediately and only commits the last scale', () => {
    vi.useFakeTimers();
    try {
      const stage = document.createElement('div');
      const viewport = document.createElement('div');
      viewport.dataset.readerViewport = 'epub-horizontal-scroll';
      viewport.getBoundingClientRect = () => new DOMRect(20, 40, 800, 600);
      Object.defineProperties(viewport, {
        clientWidth: { value: 800 },
        clientHeight: { value: 600 },
      });
      stage.appendChild(viewport);
      const stageRef = { current: stage };
      const previewZoom = vi.fn();
      const epubReaderRef = { current: {
        previewZoom, goToHref: vi.fn(), goToCfi: vi.fn(), goToProgress: vi.fn(),
        search: vi.fn(async () => []), goToSearchMatch: vi.fn(async () => {}),
      } };
      const { result } = renderHook(() => useReaderZoom({
        sourceFormat: 'epub', readerStageRef: stageRef, previewRefs: { epubReaderRef },
      }));

      act(() => result.current.zoomTo(1.2, { x: 220, y: 340 }));
      expect(previewZoom).toHaveBeenLastCalledWith(1.2, expect.objectContaining({ viewportX: 200, viewportY: 300 }));
      act(() => vi.advanceTimersByTime(90));
      act(() => result.current.zoomTo(1.4, { x: 240, y: 360 }));
      expect(previewZoom).toHaveBeenLastCalledWith(1.4, expect.objectContaining({ viewportX: 220, viewportY: 320 }));
      act(() => vi.advanceTimersByTime(90));
      expect(result.current.readerZoom).toBe(1);

      act(() => vi.advanceTimersByTime(40));
      expect(result.current.readerZoom).toBe(1.4);
      expect(result.current.zoomAnchor?.viewportX).toBe(220);
      expect(previewZoom).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
