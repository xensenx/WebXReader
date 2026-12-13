import { clamp } from '../../utils';

export interface SelectionPoint {
  x: number;
  y: number;
}

export interface SelectionRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function selectionRect(start: SelectionPoint, end: SelectionPoint): SelectionRect {
  return {
    left: Math.min(start.x, end.x),
    top: Math.min(start.y, end.y),
    right: Math.max(start.x, end.x),
    bottom: Math.max(start.y, end.y),
  };
}

export function intersectsSelection(a: SelectionRect, b: SelectionRect): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

export function sameSelection(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

export function displayedBookRange(books: readonly { id: string }[], anchor: string | null, target: string): string[] {
  const end = books.findIndex((book) => book.id === target);
  if (end < 0) return [];
  const anchorIndex = books.findIndex((book) => book.id === anchor);
  const start = anchorIndex < 0 ? end : anchorIndex;
  return books.slice(Math.min(start, end), Math.max(start, end) + 1).map(({ id }) => id);
}

export function marqueeScrollStep(y: number, top: number, bottom: number, scrollTop: number, maxScroll: number): number {
  const edge = Math.min(64, (bottom - top) / 2);
  if (edge <= 0) return 0;
  const intensity = clamp((y - (bottom - edge)) / edge, 0, 1) - clamp((top + edge - y) / edge, 0, 1);
  return clamp(Math.round(intensity * 18), -scrollTop, Math.max(0, maxScroll - scrollTop)) || 0;
}
