import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({
  open: vi.fn(async () => 1),
  size: vi.fn(async () => ({ width: 600, height: 800 })),
  sizes: vi.fn(async () => [{ width: 600, height: 800 }]),
  search: vi.fn(async () => []),
  cancelSearch: vi.fn(),
  render: vi.fn(),
  close: vi.fn(),
}));
vi.mock('../formats/engines/djvu-render-session', () => ({ createDjvuRenderSession: () => session }));

import { DjvuReader } from '../formats/engines/DjvuReader';

const raster = (size: number) => ({ width: size, height: size, pixels: new Uint8Array(size * size * 4) });

describe('DjVu page canvas lifecycle', () => {
  const descriptors = new Map<string, PropertyDescriptor | undefined>();

  beforeEach(() => {
    for (const [key, value] of [['clientWidth', 800], ['clientHeight', 600]] as const) {
      descriptors.set(key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key));
      Object.defineProperty(HTMLElement.prototype, key, { configurable: true, get: () => value });
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ putImageData: vi.fn() } as never);
    Element.prototype.scrollTo = vi.fn() as never;
    vi.stubGlobal('ImageData', class {
      data: Uint8ClampedArray;
      constructor(data: Uint8ClampedArray) { this.data = data; }
    });
  });

  afterEach(() => {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    session.render.mockReset();
  });

  it('keeps the current bitmap while a zoomed raster is pending and releases it on unmount', async () => {
    session.render.mockResolvedValueOnce(raster(12)).mockReturnValue(new Promise(() => {}));
    const props = { fileData: new ArrayBuffer(16), readingMode: 'paginated' as const, onProgressUpdate: vi.fn() };
    const { container, rerender, unmount } = render(<DjvuReader {...props} readerZoom={1} />);

    await waitFor(() => expect(container.querySelector('canvas')?.dataset.rendered).toBe('true'));
    const canvas = container.querySelector('canvas')!;
    expect(canvas.width).toBe(12);
    const firstDpi = session.render.mock.calls[0][1];

    rerender(<DjvuReader {...props} readerZoom={1.5} />);
    await waitFor(() => expect(session.render).toHaveBeenCalledTimes(2));
    expect(session.render.mock.calls[1][1]).toBeGreaterThan(firstDpi);
    await act(async () => { await Promise.resolve(); });
    // The previous raster remains visible until its replacement is drawn.
    expect(canvas.width).toBe(12);
    expect(container.querySelector('canvas')).toBe(canvas);

    unmount();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });
});
