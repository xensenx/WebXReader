import { describe, expect, it } from 'vitest';
import { displayedBookRange, intersectsSelection, marqueeScrollStep, sameSelection, selectionRect } from '../features/library/library-selection';

describe('library selection geometry', () => {
  it('normalizes drags in every direction and includes intersecting card boundaries', () => {
    const box = { left: 10, right: 50, top: 20, bottom: 80 };
    for (const [start, end] of [
      [{ x: 10, y: 20 }, { x: 50, y: 80 }],
      [{ x: 50, y: 80 }, { x: 10, y: 20 }],
      [{ x: 50, y: 20 }, { x: 10, y: 80 }],
      [{ x: 10, y: 80 }, { x: 50, y: 20 }],
    ]) expect(selectionRect(start, end)).toEqual(box);

    expect(intersectsSelection(box, { left: 45, right: 60, top: 75, bottom: 100 })).toBe(true);
    expect(intersectsSelection(box, { left: 50, right: 60, top: 25, bottom: 30 })).toBe(true);
    expect(intersectsSelection(box, { left: 51, right: 60, top: 25, bottom: 30 })).toBe(false);
    expect(intersectsSelection(box, { left: 25, right: 30, top: 81, bottom: 100 })).toBe(false);
  });

  it('scrolls toward the active edge, scales the speed and clamps to the scroll range', () => {
    expect(marqueeScrollStep(235, 50, 420, 200, 1000)).toBe(0);
    expect(marqueeScrollStep(388, 50, 420, 200, 1000)).toBe(9);
    expect(marqueeScrollStep(82, 50, 420, 200, 1000)).toBe(-9);
    expect(marqueeScrollStep(500, 50, 420, 997, 1000)).toBe(3);
    expect(marqueeScrollStep(35, 50, 420, 4, 1000)).toBe(-4);
    expect(marqueeScrollStep(35, 50, 420, 0, 1000)).toBe(0);
    expect(marqueeScrollStep(500, 75, 75, 0, 1000)).toBe(0);
  });
});

describe('displayed selection order', () => {
  it('finds ranges in the supplied order using stable IDs and ignores absent anchors', () => {
    const books = ['c', 'a', 'e', 'b'].map((id) => ({ id }));
    expect(displayedBookRange(books, 'a', 'b')).toEqual(['a', 'e', 'b']);
    expect(displayedBookRange(books, 'b', 'a')).toEqual(['a', 'e', 'b']);
    expect(displayedBookRange(books, 'hidden', 'a')).toEqual(['a']);
    expect(displayedBookRange(books, null, 'missing')).toEqual([]);
    expect(sameSelection(new Set(['a', 'b']), new Set(['b', 'a']))).toBe(true);
    expect(sameSelection(new Set(['a', 'b']), new Set(['a', 'c']))).toBe(false);
  });
});
