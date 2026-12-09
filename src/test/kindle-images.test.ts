import { expect, it } from 'vitest';
import { inlineKindleImages } from '../core/parsing/kindle-images';
import { sanitizeBookChapter } from '../core/parsing/sanitize-reader-html';
import { SAMPLE_JPEG } from './comic-test-helpers';

it('keeps local MOBI and KF8 raster records through the reader sanitizer', () => {
  for (const [format, markup, record] of [
    ['mobi', '<img recindex="2" alt="Map">', 11],
    ['azw3', '<svg><image xlink:href="kindle:embed:000A?mime=image/jpeg"/></svg>', 19],
  ] as const) {
    const withInline = inlineKindleImages(markup + '<img src="https://example.org/remote.jpg">', 10,
      (index) => index === record ? SAMPLE_JPEG : null);
    const html = sanitizeBookChapter(withInline, format);
    expect(html).toContain('data:image/jpeg;base64,');
    expect(html).not.toContain('https://example.org');
  }
});

it('omits inline images past the output allowance instead of failing the whole book', () => {
  const dataUrlLength = `data:image/jpeg;base64,${SAMPLE_JPEG.toString('base64')}`.length;
  const references = Math.ceil((24 * 1024 * 1024) / dataUrlLength) + 10;
  const markup = '<p>Story text</p>' + '<img recindex="1">'.repeat(references);
  let html = '';
  expect(() => { html = inlineKindleImages(markup, 10, (index) => index === 10 ? SAMPLE_JPEG : null); }).not.toThrow();
  const inlined = html.split('data:image/jpeg;base64,').length - 1;
  expect(html).toContain('Story text');
  expect(inlined).toBeGreaterThan(0);
  expect(inlined).toBeLessThan(references);
  expect(inlined * dataUrlLength).toBeLessThanOrEqual(24 * 1024 * 1024);
});
