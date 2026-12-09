import { embeddedRasterUrl } from './embedded-raster';
import { KINDLE_LIMITS, ParserBudget } from '../security/resource-budget';

const MAX_EMBEDDED_IMAGE_CHARS = 24 * 1024 * 1024;
const OVER_IMAGE_ALLOWANCE = Symbol('over inline image allowance');

export function inlineKindleImages(
  html: string,
  firstImageRecord: number,
  readRecord: (index: number) => Uint8Array | null,
  budget = new ParserBudget('Kindle book', KINDLE_LIMITS),
): string {
  if (firstImageRecord < 0 || !/<(?:img|image)\b/i.test(html)) return html;
  const template = document.createElement('template');
  template.innerHTML = html;
  const images = new Map<number, string | undefined>();
  let remaining = MAX_EMBEDDED_IMAGE_CHARS;

  for (const element of template.content.querySelectorAll('img, svg image')) {
    budget.charge('operations', 1);
    const recindex = element.getAttribute('recindex') ?? element.getAttribute('hirecindex');
    const href = element.getAttribute('src') ?? element.getAttribute('href') ?? element.getAttribute('xlink:href') ?? '';
    const embed = /^kindle:embed:([0-9a-v]+)(?:\?|$)/i.exec(href)?.[1];
    const reference = embed ? Number.parseInt(embed, 32)
      : recindex && /^\d+$/.test(recindex) ? Number(recindex) : 0;
    if (!Number.isSafeInteger(reference) || reference < 1) continue;
    const index = firstImageRecord + reference - 1;
    if (!images.has(index)) {
      budget.charge('allocations', 64);
      let source: string | undefined;
      try {
        source = embeddedRasterUrl(readRecord(index), (chars) => {
          // Past the inline image allowance, omit the image and keep the book.
          if (chars > remaining) throw OVER_IMAGE_ALLOWANCE;
          budget.charge('allocations', chars * 4);
        });
      } catch (error) {
        if (error !== OVER_IMAGE_ALLOWANCE) throw error;
      }
      images.set(index, source);
    }
    const source = images.get(index);
    if (!source || source.length > remaining) continue;
    budget.charge('allocations', source.length * 2);
    remaining -= source.length;

    if (element.localName === 'image') {
      const image = template.content.ownerDocument.createElement('img');
      image.src = source;
      element.replaceWith(image);
      // A Kindle SVG wrapper containing only one image is represented by a regular image.
      const parent = image.parentElement;
      if (parent?.localName === 'svg' && parent.children.length === 1) parent.replaceWith(image);
    } else {
      element.setAttribute('src', source);
    }
  }
  return template.innerHTML;
}
