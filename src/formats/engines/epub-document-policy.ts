import { openLocalEpub, type OpenLocalEpubOptions } from '../../core/parsing/epub-archive';
import { sanitizeReaderFragment } from '../../core/parsing/sanitize-reader-html';
import { bytesToBase64 } from '../../core/parsing/zip-budget';
import {
  authorCssImports, authorCssResources, registerAuthorFonts, safeMediaQuery,
  sanitizeBookCss, sanitizeBookDeclarations, type CssResourceKind,
} from '../../core/security/author-css';
import { resolveEpubPackagePath } from '../../core/security/url-policy';
import { generateId } from '../../utils';
import { createEpubImageResources } from './epub-image-resources';

const htmlNamespace = 'http://www.w3.org/1999/xhtml';
type Section = { index: number; href?: string; url?: string };
type Sheet = { text: string; path: string; media: string[] };

function withMedia(css: string, conditions: string[]): string {
  return conditions.reduceRight((text, condition) => text && '@media ' + condition + '{' + text + '}', css);
}

function detectFont(bytes: Uint8Array): string | undefined {
  if (bytes.length < 12) return undefined;
  const signature = String.fromCharCode(...bytes.subarray(0, 4));
  if (signature === 'wOF2') return 'font/woff2';
  if (signature === 'wOFF') return 'font/woff';
  if (signature === 'OTTO') return 'font/otf';
  if (signature === '\x00\x01\x00\x00' || signature === 'true') return 'font/ttf';
  return undefined;
}

export function openReaderEpub(bytes: ArrayBuffer, options?: OpenLocalEpubOptions) {
  const book = openLocalEpub(bytes, options);
  const imageResources = createEpubImageResources(book);
  const prefix = 'wxr-epub-' + generateId();
  const fonts = new Map<string, string>();
  const sheets = new Map<string, Promise<string | undefined>>();
  const fontUrls = new Map<string, Promise<string | undefined>>();
  const chapters = new WeakMap<Document, Promise<void>>();
  const htmlStyles = new WeakMap<Document, Text>();

  function readStylesheet(path: string) {
    let text = sheets.get(path);
    if (!text) {
      text = Promise.resolve().then(() => book.archive.getText(path)).catch(() => undefined);
      sheets.set(path, text);
    }
    return text;
  }

  async function expandImports(sheet: Sheet, ancestors: ReadonlySet<string> = new Set()): Promise<Sheet[]> {
    const imported: Sheet[] = [];
    // Cap recursion through stylesheet imports, independently of archive I/O.
    if (ancestors.size < 32) {
      for (const item of authorCssImports(sheet.text)) {
        const path = resolveEpubPackagePath(item.url, sheet.path);
        if (!path || path === sheet.path || ancestors.has(path)) continue;
        const text = await readStylesheet(path);
        if (typeof text === 'string') {
          const media = item.media ? [...sheet.media, item.media] : sheet.media;
          imported.push(...await expandImports({ text, path, media }, new Set([...ancestors, sheet.path])));
        }
      }
    }
    return [...imported, sheet];
  }

  function resolveFont(url: string, base: string): Promise<string | undefined> | undefined {
    const path = resolveEpubPackagePath(url, base);
    if (!path) return undefined;
    let result = fontUrls.get(path);
    if (!result) {
      result = Promise.resolve().then(async () => {
        const blob = await book.archive.getBlob(path);
        if (!blob) return undefined;
        const type = detectFont(new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
        if (type) return 'data:' + type + ';base64,' + bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
        return undefined;
      }).catch(() => undefined);
      fontUrls.set(path, result);
    }
    return result;
  }

  async function prepareChapter(doc: Document, section: Section): Promise<void> {
    const body = doc.querySelector('body');
    const chapterHead = doc.querySelector('head') ?? doc.createElementNS(htmlNamespace, 'head');
    if (!body) throw new Error('Invalid EPUB chapter document');
    if (!chapterHead.parentElement) doc.documentElement.prepend(chapterHead);
    const path = resolveEpubPackagePath(section.url ?? section.href ?? '') ?? '/';
    const contents = { document: doc, sectionIndex: section.index };
    const titleText = doc.querySelector('title')?.textContent;
    const fragments = new Set(Array.from(doc.querySelectorAll('svg [id]'), (node) => node.id));
    const sources: Sheet[] = [];

    for (const node of doc.querySelectorAll('style, link')) {
      const mediaText = node.getAttribute('media')?.trim();
      const media = mediaText ? safeMediaQuery(mediaText) : undefined;
      if (!mediaText || media) {
        if (node.localName === 'style') {
          sources.push(...await expandImports({ text: node.textContent ?? '', path, media: media ? [media] : [] }));
        } else if (node.getAttribute('rel')?.toLowerCase().split(/\s+/).includes('stylesheet')) {
          const local = resolveEpubPackagePath(node.getAttribute('href') ?? '', path);
          const text = local && await readStylesheet(local);
          if (local && typeof text === 'string') {
            sources.push(...await expandImports({ text, path: local, media: media ? [media] : [] }));
          }
        }
      }
      node.remove();
    }

    for (const source of sources) registerAuthorFonts(source.text, fonts, prefix);
    async function cssOptions(text: string, base: string, inline = false) {
      const images = new Map<string, string>();
      const typefaces = new Map<string, string>();
      await Promise.all(authorCssResources(text, inline).map(async ({ url, kind }) => {
        const replacement = kind === 'font'
          ? await resolveFont(url, base)
          : await imageResources.resolve(url, contents, base);
        if (replacement) (kind === 'font' ? typefaces : images).set(url, replacement);
      }));
      return { fonts, fragments, resolve: (url: string, kind: CssResourceKind) =>
        (kind === 'font' ? typefaces : images).get(url) };
    }

    const sheets = await Promise.all(sources.map(async (sheet) =>
      withMedia(sanitizeBookCss(sheet.text, await cssOptions(sheet.text, sheet.path)), sheet.media)));
    const inline = [doc.documentElement, body, ...body.querySelectorAll('[style]')];
    await Promise.all(inline.map(async (node) => {
      const raw = node.getAttribute('style');
      if (raw) {
        const clean = sanitizeBookDeclarations(raw, await cssOptions(raw, path, true));
        if (clean) node.setAttribute('style', clean);
        else node.removeAttribute('style');
      }
    }));
    await imageResources.prepare(contents);

    const fragment = sanitizeReaderFragment(body.innerHTML, {
      epub: true, allowImages: true, allowSvg: true, ownsImageUrl: imageResources.ownsImageUrl,
    });
    if (fragment) body.replaceChildren(fragment);
    else body.replaceChildren();
    for (const element of [doc.documentElement, body]) {
      for (const attr of Array.from(element.attributes)) {
        if (!['xmlns', 'xmlns:epub', 'id', 'class', 'lang', 'xml:lang', 'dir', 'style'].includes(attr.name)) {
          element.removeAttributeNode(attr);
        }
      }
    }
    for (const element of Array.from(doc.documentElement.children)) {
      if (element !== chapterHead && element !== body) element.remove();
    }
    chapterHead.replaceChildren();
    for (const attr of Array.from(chapterHead.attributes)) chapterHead.removeAttributeNode(attr);
    if (titleText) {
      const title = doc.createElementNS(htmlNamespace, 'title');
      title.textContent = titleText;
      chapterHead.appendChild(title);
    }
    const css = sheets.join('\n');
    if (css) {
      const style = doc.createElementNS(htmlNamespace, 'style');
      if (/[&<>]/.test(css)) {
        const text = doc.createTextNode('/*' + prefix + '*/' + css);
        style.appendChild(text);
        htmlStyles.set(doc, text);
      } else style.textContent = css;
      chapterHead.appendChild(style);
    }
    body.setAttribute('data-epub-style', prefix + '-' + section.index);
  }

  function prepare(doc: Document, section: Section): Promise<void> {
    let pending = chapters.get(doc);
    if (!pending) {
      pending = prepareChapter(doc, section);
      chapters.set(doc, pending);
    }
    return pending;
  }

  // The spine awaits content hooks before XML serialization and iframe loading.
  book.spine.hooks.content.register(prepare);
  book.spine.hooks.serialize.register((markup: string, section: { document: Document; output: string }) => {
    // The iframe parses HTML raw-text styles. XML entities in CSS, including
    // media range operators, would be interpreted literally there. Only restore
    // the AST-sanitized text node identified by our generated comment.
    const text = htmlStyles.get(section.document);
    if (text) section.output = markup.replace(new XMLSerializer().serializeToString(text), () => text.data);
  });
  return { book, imageResources, prepare };
}
