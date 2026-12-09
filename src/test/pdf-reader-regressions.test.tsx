import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { pdfjsLib } from '../core/parsing/pdf-init';
import { parsePdf } from '../core/parsing/pdf-parser';
import { PdfDoubleSidedReader } from '../formats/engines/PdfDoubleSidedReader';
import { PdfReader, type PdfReaderHandle } from '../formats/engines/PdfReader';
import type { PdfDocument } from '../formats/engines/PdfPageView';

vi.mock('../core/parsing/pdf-init', () => ({ pdfjsLib: { getDocument: vi.fn() } }));

const page = {
  getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale }),
  render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockCanvas() {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  return drawImage;
}

it('imports PDF metadata and renders the cover through the display API', async () => {
  mockCanvas();
  const renderCover = vi.fn(page.render);
  const destroy = vi.fn();
  const coverImage = 'data:image/jpeg;base64,AA==';
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(coverImage);
  vi.mocked(pdfjsLib.getDocument).mockReturnValue({
    promise: Promise.resolve({
      numPages: 1,
      getMetadata: async () => ({ info: { Title: 'Sample PDF' } }),
      getOutline: async () => null,
      getPage: async () => ({ ...page, render: renderCover }),
    }),
    destroy,
  } as unknown as ReturnType<typeof pdfjsLib.getDocument>);

  const bytes = Uint8Array.of(37, 80, 68, 70);
  await expect(parsePdf(bytes.buffer)).resolves.toMatchObject({
    metadata: { title: 'Sample PDF' }, coverImage, totalPages: 1,
  });
  expect(pdfjsLib.getDocument).toHaveBeenLastCalledWith({ data: bytes, useSystemFonts: true });
  expect(renderCover).toHaveBeenCalledOnce();
  expect(destroy).toHaveBeenCalledOnce();
});

it('paints a blank portrait turn copy when its source finishes rendering', async () => {
  vi.stubGlobal('innerWidth', 500);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('stf__block') ? parseFloat(this.closest<HTMLElement>('.stf__parent')!.style.height) : 0;
  });
  const drawImage = mockCanvas();
  let finishFirstPaint!: () => void;
  const firstPaint = new Promise<void>((resolve) => { finishFirstPaint = resolve; });
  const doc = {
    getPage: async (number: number) => number === 1
      ? { ...page, render: () => ({ promise: firstPaint, cancel: vi.fn() }) }
      : page,
  } as unknown as PdfDocument;
  const ref = createRef<PdfReaderHandle>();
  const { container, getByRole } = render(
    <PdfDoubleSidedReader ref={ref} pdfDoc={doc} totalPages={3} pageSizes={{}} onProgressUpdate={vi.fn()} />,
  );
  const canvases = () => container.querySelectorAll<HTMLCanvasElement>('[data-pdf-canvas="1"]');
  const [source] = canvases();

  fireEvent.click(getByRole('button', { name: /next page/i }));
  const copy = Array.from(canvases()).find((canvas) => canvas !== source);
  expect(copy?.width).toBe(0);

  await act(async () => finishFirstPaint());
  expect(source.width).toBeGreaterThan(0);
  expect(copy?.width).toBe(source.width);
  expect(copy?.height).toBe(source.height);
  expect(drawImage).toHaveBeenCalledWith(source, 0, 0);

  act(() => ref.current?.goToPage(1));
  await waitFor(() => expect(Array.from(canvases())).toEqual([source]));
  expect(source.width).toBeGreaterThan(0);
});

it('evicts an old bitmap after a failed rerender and retries it when returning', async () => {
  mockCanvas();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const failure = new Error('PDF render failed');
  let failNextPageOne = false;
  const doc = {
    getPage: async (number: number) => {
      if (number === 1 && failNextPageOne) {
        failNextPageOne = false;
        return { ...page, render: () => ({ promise: Promise.reject(failure), cancel: vi.fn() }) };
      }
      return page;
    },
  } as unknown as PdfDocument;
  const ref = createRef<PdfReaderHandle>();
  const props = { ref, pdfDoc: doc, totalPages: 12, pageSizes: {}, onProgressUpdate: vi.fn() };
  const { container, rerender } = render(<PdfDoubleSidedReader {...props} />);
  const canvas = container.querySelector<HTMLCanvasElement>('[data-pdf-canvas="1"]')!;
  await waitFor(() => expect(canvas.width).toBeGreaterThan(0));

  failNextPageOne = true;
  rerender(<PdfDoubleSidedReader {...props} readerZoom={2} />);
  await waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.any(String), failure));
  expect(canvas.width).toBeGreaterThan(0);

  act(() => ref.current?.goToPage(9));
  expect(canvas.width).toBe(0);
  expect(canvas.height).toBe(0);
  act(() => ref.current?.goToPage(1));
  await waitFor(() => expect(canvas.width).toBeGreaterThan(0));
});

it('keeps the reading offset when page heights change and leaves scroll alone otherwise', async () => {
  let notifyResize: () => void = () => {};
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { notifyResize = callback; }
    observe() {}
    disconnect() {}
  });
  vi.spyOn(pdfjsLib, 'getDocument').mockReturnValue({
    promise: Promise.resolve({ numPages: 3, getPage: async () => page }),
    destroy: vi.fn(),
  } as unknown as ReturnType<typeof pdfjsLib.getDocument>);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const { container } = render(<PdfReader fileData={new ArrayBuffer(32)} onProgressUpdate={vi.fn()} />);
  const viewport = container.querySelector<HTMLElement>('[data-reader-viewport]')!;
  let width = 644;
  let gap = 18;
  Object.defineProperties(viewport, {
    clientWidth: { get: () => width },
    scrollTo: { value: vi.fn() },
  });
  await waitFor(() => expect(container.querySelectorAll('[data-pdf-page]')).toHaveLength(3));
  expect(pdfjsLib.getDocument).toHaveBeenLastCalledWith({ data: new Uint8Array(32), useSystemFonts: true });
  const sheets = Array.from(container.querySelectorAll<HTMLElement>('[data-pdf-page]'));
  sheets.forEach((sheet, index) => {
    Object.defineProperties(sheet, {
      offsetHeight: { get: () => parseInt(sheet.style.height, 10) },
      offsetTop: { get: () => 24 + sheets.slice(0, index).reduce((top, previous) => top + previous.offsetHeight + gap, 0) },
    });
    sheet.getBoundingClientRect = () => new DOMRect(0, sheet.offsetTop - viewport.scrollTop, 600, sheet.offsetHeight);
  });

  const secondPage = sheets[1];
  viewport.scrollTop = secondPage.offsetTop + 100;
  const initialScrollTop = viewport.scrollTop;
  const setScrollTop = vi.spyOn(viewport, 'scrollTop', 'set');
  act(notifyResize);
  expect(setScrollTop).not.toHaveBeenCalled();

  width = 450;
  gap = 10; // Responsive CSS can update the gap before ResizeObserver runs.
  act(notifyResize);
  expect(viewport.scrollTop).not.toBe(initialScrollTop);
  expect(viewport.scrollTop - secondPage.offsetTop).toBe(100);
});
