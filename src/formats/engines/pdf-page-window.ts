import { findLeadingPage } from './visible-page';

export interface PdfPageWindow {
  firstVisible: number;
  lastVisible: number;
  firstBuffered: number;
  lastBuffered: number;
}

export type PdfPageVisibility = 'offscreen' | 'buffered' | 'visible';

const PAGE_RENDER_MARGIN = 600;

export function getPdfPageWindow(pages: HTMLCollection, bounds: DOMRect, horizontal = false): PdfPageWindow {
  const start = horizontal ? bounds.left : bounds.top;
  const end = horizontal ? bounds.right : bounds.bottom;
  const firstPageAt = (edge: number) => {
    const page = findLeadingPage(pages, (pageBounds) => (horizontal ? pageBounds.right : pageBounds.bottom) >= edge);
    return page ? Number(page.getAttribute('data-pdf-page')) : pages.length + 1;
  };
  const lastPageAt = (edge: number) => {
    const page = findLeadingPage(pages, (pageBounds) => (horizontal ? pageBounds.left : pageBounds.top) <= edge, true);
    return page ? Number(page.getAttribute('data-pdf-page')) : 0;
  };
  return {
    firstVisible: firstPageAt(start),
    lastVisible: lastPageAt(end),
    firstBuffered: firstPageAt(start - PAGE_RENDER_MARGIN),
    lastBuffered: lastPageAt(end + PAGE_RENDER_MARGIN),
  };
}

export function getPdfPageVisibility(pageNumber: number, bounds: PdfPageWindow | undefined, initiallyVisible: boolean): PdfPageVisibility {
  if (!bounds) return initiallyVisible ? 'visible' : 'offscreen';
  if (pageNumber >= bounds.firstVisible && pageNumber <= bounds.lastVisible) return 'visible';
  if (pageNumber >= bounds.firstBuffered && pageNumber <= bounds.lastBuffered) return 'buffered';
  return 'offscreen';
}
