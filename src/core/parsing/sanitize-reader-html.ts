import type { BookFormat } from '../../types/book';
import DOMPurify, { type Config } from 'dompurify';
import { parse, walk } from 'css-tree';
export { sanitizeBookCss } from '../security/author-css';
export { normalizeReaderUrl } from '../security/url-policy';
import { sanitizeBookDeclarations } from '../security/author-css';
import { documentFragmentId, embeddedImageUrl, svgFragmentReference, type OwnsImageUrl } from '../security/url-policy';
import { sanitizeReaderLink } from '../security/reader-links';

export interface SanitizeReaderHtmlOptions {
  allowImages?: boolean;
  allowSvg?: boolean;
  ownsImageUrl?: OwnsImageUrl;
  epub?: boolean;
}

const svgNamespace = 'http://www.w3.org/2000/svg';
const svgLinkElements = new Set(['use', 'lineargradient', 'radialgradient', 'pattern']);
const svgPresentationAttrs = ['fill', 'stroke', 'clip-path'];
const colorFunctions = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch',
  'oklab', 'oklch', 'color', 'color-mix', 'light-dark', 'calc', 'min', 'max', 'clamp']);

function localSvgReference(element: Element, value: string, references: Map<Element, Set<string>>): string | undefined {
  const href = svgFragmentReference(value);
  const svg = element.closest('svg');
  if (!href || !svg) return undefined;
  let ids = references.get(svg);
  if (!ids) {
    ids = new Set(Array.from(svg.querySelectorAll('[id]'), (target) => target.id));
    references.set(svg, ids);
  }
  return ids.has(documentFragmentId(href)) ? href : undefined;
}

function isSafeSvgPresentation(element: Element, value: string, references: Map<Element, Set<string>>): boolean {
  try {
    let safe = true;
    walk(parse(value, { context: 'value' }), (node) => {
      if (node.type === 'Url' && !localSvgReference(element, node.value, references)) safe = false;
      if (node.type === 'Raw' ||
          (node.type === 'Function' && !colorFunctions.has(node.name.toLowerCase()))) safe = false;
    });
    return safe;
  } catch {
    return false;
  }
}

function sanitizeResourceAttributes(fragment: DocumentFragment, options?: SanitizeReaderHtmlOptions): void {
  const references = new Map<Element, Set<string>>();
  let styleFragments: Set<string> | undefined;
  for (const node of fragment.querySelectorAll('a, [src], [href], [xlink\\:href], [fill], [stroke], [clip-path], [target], [rel], [style], [srcset]')) {
    const tag = node.localName.toLowerCase();
    const isSvg = node.namespaceURI === svgNamespace;
    if (tag === 'a') sanitizeReaderLink(node);
    else {
      node.removeAttribute('target');
      node.removeAttribute('rel');
    }

    for (const attr of ['src', 'href', 'xlink:href']) {
      const value = node.getAttribute(attr);
      if (value === null || (tag === 'a' && attr === 'href')) continue;
      let safe: string | undefined;
      if ((tag === 'img' && attr === 'src') || (isSvg && tag === 'image' && attr !== 'src')) {
        safe = embeddedImageUrl(value, options?.ownsImageUrl);
      } else if (isSvg && svgLinkElements.has(tag) && attr !== 'src') {
        safe = localSvgReference(node, value, references);
      }
      if (safe) {
        if (safe !== value) node.setAttribute(attr, safe);
      } else node.removeAttribute(attr);
    }

    // The archive pass has already resolved responsive candidates; check them
    // again after parsing the chapter markup.
    if (node.hasAttribute('srcset')) {
      const candidates = (node.getAttribute('srcset') ?? '').split(/,\s+/);
      if (!options?.epub || !['img', 'source'].includes(tag) || !candidates.every((candidate) => {
        const [url, descriptor, extra] = candidate.trim().split(/\s+/);
        return !extra && (!descriptor || /^(?:[1-9]\d*w|(?:\d+(?:\.\d+)?|\.\d+)x)$/.test(descriptor)) &&
          embeddedImageUrl(url, options.ownsImageUrl);
      })) node.removeAttribute('srcset');
    }
    if (node.hasAttribute('style')) {
      styleFragments ??= new Set(Array.from(fragment.querySelectorAll('svg [id]'), (target) => target.id));
      const value = sanitizeBookDeclarations(node.getAttribute('style') ?? '', {
        resolve: (url, kind) => kind === 'image' ? embeddedImageUrl(url, options?.ownsImageUrl) : undefined,
        fragments: styleFragments,
      });
      if (value) node.setAttribute('style', value);
      else node.removeAttribute('style');
    }

    for (const attr of svgPresentationAttrs) {
      const value = node.getAttribute(attr);
      if (value !== null && (!isSvg || !isSafeSvgPresentation(node, value, references))) node.removeAttribute(attr);
    }
  }
}

/**
 * Sanitizes book HTML before it is persisted or inserted into the reader DOM.
 * Keep this allowlist shared by HTML/Markdown imports, backup restoration, and
 * the reader rendering boundary so stored content cannot become trusted later.
 *
 * @param content - Untrusted HTML string or unknown content
 * @param options - Optional configuration to permit safe images and inline SVGs
 * @returns Sanitized, safe HTML string
 */
export function sanitizeReaderHtml(
  content: unknown,
  options?: SanitizeReaderHtmlOptions
): string {
  if (typeof content !== 'string') return '';
  const fragment = sanitizeReaderFragment(content, options);
  if (!fragment) return '';
  const template = document.createElement('template');
  template.content.appendChild(fragment);
  return template.innerHTML;
}

export function sanitizeReaderFragment(content: string, options?: SanitizeReaderHtmlOptions): DocumentFragment | undefined {
  const allowImages = Boolean(options?.allowImages);
  const allowSvg = Boolean(options?.allowSvg);

  const allowedTags = [
    'p', 'br', 'strong', 'em', 'b', 'i', 'u', 's', 'del', 'ins',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'ul', 'ol', 'li',
    'blockquote', 'pre', 'code',
    'a',
    'table', 'caption', 'thead', 'tbody', 'tr', 'th', 'td',
    'hr', 'div', 'span', 'sup', 'sub',
    'figure', 'figcaption', 'section', 'article',
  ];

  const allowedAttrs = ['href', 'alt', 'title', 'class', 'id', 'target', 'rel'];
  const forbidTags = ['script', 'style', 'iframe', 'object', 'embed', 'video', 'audio', 'source'];

  if (allowImages) {
    allowedTags.push('img');
    allowedAttrs.push('src', 'width', 'height', 'loading');
  } else {
    forbidTags.push('img');
  }

  if (allowSvg) {
    allowedTags.push(
      'svg', 'image', 'g', 'path', 'circle', 'rect', 'line', 'polyline',
      'polygon', 'ellipse', 'defs', 'use', 'clippath', 'pattern', 'text', 'tspan',
      'symbol', 'lineargradient', 'radialgradient', 'stop'
    );
    allowedAttrs.push(
      'viewBox', 'xmlns', 'xmlns:xlink', 'xlink:href', 'fill', 'stroke',
      'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'd', 'transform',
      'preserveAspectRatio', 'x', 'y', 'width', 'height', 'opacity', 'clip-path',
      'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'points',
      'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform',
      'patternUnits', 'patternTransform', 'clipPathUnits'
    );
  }
  if (options?.epub) {
    allowedTags.push('main', 'header', 'footer', 'aside', 'nav', 'address', 'dl', 'dt', 'dd',
      'ruby', 'rb', 'rt', 'rp', 'rtc', 'small', 'q', 'abbr', 'cite', 'kbd', 'samp', 'mark',
      'wbr', 'col', 'colgroup', 'tfoot', 'picture', 'source');
    allowedAttrs.push('lang', 'xml:lang', 'dir', 'colspan', 'rowspan', 'scope', 'start',
      'value', 'type', 'srcset', 'sizes', 'media', 'style');
    forbidTags.splice(forbidTags.indexOf('source'), 1);
  }

  if (DOMPurify.isSupported) {
    const config: Config = {
      ALLOWED_TAGS: allowedTags,
      ALLOWED_ATTR: allowedAttrs,
      ALLOW_DATA_ATTR: false,
      FORBID_TAGS: forbidTags,
      // This is a preliminary filter. The inert fragment is checked per element
      // before serialization because href has different meanings on a, image and use.
      ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|blob|data):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i,
    };
    let fragment: DocumentFragment;
    if (options?.epub) {
      // Keep supplied markup in a template-owned document throughout filtering.
      fragment = document.createElement('template').content;
      const wrapper = fragment.ownerDocument.createElement('div');
      wrapper.innerHTML = content;
      DOMPurify.sanitize(wrapper, { ...config, IN_PLACE: true });
      while (wrapper.firstChild) fragment.appendChild(wrapper.firstChild);
    } else {
      fragment = DOMPurify.sanitize(content, { ...config, RETURN_DOM_FRAGMENT: true });
    }
    sanitizeResourceAttributes(fragment, options);
    return fragment;
  }

  // Fail closed: regex filtering is not safe sanitization.
  // If DOMPurify is unavailable the caller must not trust the output.
  console.error(
    'sanitizeReaderHtml: DOMPurify is unavailable — returning empty string for safety.',
  );
  return undefined;
}

/**
 * Escapes special HTML characters in strings for safe insertion into markup text contexts.
 *
 * @param str - Input string
 * @returns Escaped text string safe against HTML tag injection
 */
export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Escapes special characters in strings for safe insertion into HTML attribute values.
 *
 * @param str - Input string
 * @returns Escaped attribute string safe against quote breakout
 */
export function escapeAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Older web archives use fixed-size, single-cell tables to position prose. */
function normalizeMhtTables(content: DocumentFragment): void {
  for (const table of Array.from(content.querySelectorAll('table')).reverse()) {
    const row = table.rows[0];
    const cell = row?.cells[0];
    const fixedSize = [table, cell].some((element) =>
      element?.hasAttribute('height') || element?.hasAttribute('width')
    );
    if (fixedSize && table.rows.length === 1 && row.cells.length === 1 &&
        cell.tagName === 'TD' && !table.caption) {
      const wrapper = document.createElement('div');
      wrapper.id = table.id;
      for (const element of [row.parentElement, row, cell]) {
        if (!element?.id || element === table) continue;
        const anchor = document.createElement('span');
        anchor.id = element.id;
        wrapper.append(anchor);
      }
      wrapper.append(...cell.childNodes);
      if (!wrapper.id) wrapper.removeAttribute('id');
      table.replaceWith(wrapper);
    }
  }
  for (const element of content.querySelectorAll('table, thead, tbody, tfoot, tr, td, th')) {
    element.removeAttribute('width');
    element.removeAttribute('height');
  }
}

export function allowsEmbeddedReaderImages(format?: BookFormat): boolean {
  return format === 'mht' || format === 'mobi' || format === 'azw3' || format === 'fb2' || format === 'docx';
}

export function sanitizeBookChapter(content: unknown, format?: BookFormat): string {
  if (!allowsEmbeddedReaderImages(format)) return sanitizeReaderHtml(content);
  return sanitizeEmbeddedReaderHtml(content, format === 'mht');
}

/** Preserves raster images already embedded in a local document. */
function sanitizeEmbeddedReaderHtml(content: unknown, normalizeTables: boolean): string {
  const template = document.createElement('template');
  template.innerHTML = sanitizeReaderHtml(content, { allowImages: true });
  for (const image of template.content.querySelectorAll('img')) {
    image.setAttribute('decoding', 'async');
  }
  if (normalizeTables) normalizeMhtTables(template.content);
  return template.innerHTML;
}

export function sanitizeMhtReaderHtml(content: unknown): string {
  return sanitizeEmbeddedReaderHtml(content, true);
}
