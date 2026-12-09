import { afterEach, expect, it, vi } from 'vitest';
import { documentLink, embeddedImageUrl, epubPackageReference, ownedImageBlobUrl, rasterDataUrl, resolveEpubPackagePath, svgFragmentReference } from '../core/security/url-policy';
import { createEpubImageResources } from '../formats/engines/epub-image-resources';
import { epubLinkPage } from '../formats/engines/epub-navigation';
import type { EpubResourceBook } from '../formats/engines/EpubReader';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M/AwMDEwMDAAMYAAQMAA4d/nOIAAAAASUVORK5CYII=';
const pngBytes = Uint8Array.from(atob(png.slice(png.indexOf(',') + 1)), (c) => c.charCodeAt(0));

afterEach(() => vi.unstubAllGlobals());

it.each([
  'data:image/svg+xml;base64,PHN2Zy8+',
  'data:text/html;base64,PGh0bWw+',
  'data:image/png;base64,PGh0bWw+',
  'data:image/jpeg;base64,iVBORw0KGgo=',
  'data:image/png;base64,iVBORw0KGgo===',
  'data:image/png,unencoded',
  '/covers/x.png',
  'https://example.test/img.png',
])('rejects unsupported and network image URLs: %s', (source) => {
  expect(embeddedImageUrl(source)).toBeUndefined();
});

it('accepts a matching supported raster signature and a separately approved Blob URL', () => {
  const blob = 'blob:' + location.origin + '/image-id';
  expect(rasterDataUrl(png)).toBe(png);
  expect(rasterDataUrl(png.replace('image/png', 'IMAGE/PNG'))).toBeTruthy();
  expect(rasterDataUrl('data:image/png;base64,iVBORw0KGgo=')).toBeUndefined();
  expect(ownedImageBlobUrl(blob)).toBeUndefined();
  expect(ownedImageBlobUrl(blob, (candidate) => candidate === blob)).toBe(blob);
  expect(ownedImageBlobUrl('blob:https://other.test/image-id', () => true)).toBeUndefined();
  expect(ownedImageBlobUrl(blob + '#fragment', () => true)).toBeUndefined();
});

it('keeps publication paths and SVG fragments out of the media context', () => {
  expect(epubPackageReference('../images/Illustration 1.png')).toBe('../images/Illustration 1.png');
  expect(epubPackageReference('/OPS/images/Illustration%201.png')).toBe('/OPS/images/Illustration%201.png');
  expect(resolveEpubPackagePath('../images/Illustration 1.png', 'OPS/text/chapter.xhtml'))
    .toBe('/OPS/images/Illustration%201.png');
  expect(embeddedImageUrl('../images/Illustration 1.png')).toBeUndefined();
  expect(svgFragmentReference('#drawing')).toBe('#drawing');
  expect(svgFragmentReference('diagram.svg#drawing')).toBeUndefined();
  expect(svgFragmentReference('https://example.test/diagram.svg#drawing')).toBeUndefined();
});

it.each([
  '//example.test/x', ' /\\example.test/x ', '\\\\example.test\\x', 'https:\\example.test/x',
  'ht\ttps://example.test/x', '\u0000https://example.test/x', 'https:example.test',
  'data:text/plain,hi', 'blob:https://example.test/id', 'file:///sample', 'ftp://example.test/',
  'custom:document', '%2f%2fexample.test/x', 'text/%5cbook.xhtml', 'chapter%GG.xhtml',
])('rejects ambiguous or unsupported links and package references: %s', (source) => {
  expect(documentLink(source)).toBeUndefined();
  expect(epubPackageReference(source)).toBeUndefined();
});

it('classifies supported navigation independently of embedded URLs', () => {
  expect(documentLink('  HTTPS://Example.Test/Page  ')).toEqual({ kind: 'external', href: 'https://example.test/Page' });
  expect(documentLink('mailto:reader@example.test')).toEqual({ kind: 'mail', href: 'mailto:reader@example.test' });
  expect(documentLink('mailto:reader@example.test?subject=Hello%0aWorld')).toBeUndefined();
  expect(documentLink('notes.xhtml#end')).toEqual({ kind: 'internal', href: 'notes.xhtml#end' });
  expect(documentLink('#footnote')).toEqual({ kind: 'internal', href: '#footnote' });
});

it('resolves only archive paths, checks owned image bytes, and reuses the approved replacement', async () => {
  const blob = 'blob:' + location.origin + '/owned-image';
  const falseImage = 'blob:' + location.origin + '/mislabelled-image';
  const request = vi.fn(async (input: string) => ({
    ok: true,
    blob: async () => new Blob([input === blob ? pngBytes : '<html>sample</html>'], { type: 'image/png' }),
  }));
  vi.stubGlobal('fetch', request);
  const urlCache: Record<string, string> = {};
  const createUrl = vi.fn(async (path: string) => {
    if (path === '/OPS/images/page.png') return urlCache[path] = blob;
    if (path === '/OPS/images/mismatch.png') return urlCache[path] = falseImage;
    throw new Error('missing entry');
  });
  const book = {
    archive: { createUrl, urlCache },
    spine: { get: () => ({ url: '/OPS/text/chapter.xhtml' }) },
  } as unknown as EpubResourceBook;
  const doc = document.implementation.createHTMLDocument();
  doc.body.innerHTML = `<img src="../images/page.png"><img src="../images/page.png">
    <svg><image xlink:href="../images/page.png"></image></svg>
    <img src="../images/mismatch.png"><img src="/missing.png">
    <img src="${location.origin}/direct.png"><img src="blob:${location.origin}/unowned">
    <picture><source srcset="../images/page.png 2x"><img src="${png}"></picture>`;
  const resources = createEpubImageResources(book);
  await resources.prepare({ document: doc, sectionIndex: 1 });

  expect(Array.from(doc.querySelectorAll('img'), (img) => img.getAttribute('src')))
    .toEqual([blob, blob, null, null, null, null, png]);
  expect(doc.querySelector('image')?.getAttribute('href')).toBe(blob);
  expect(doc.querySelector('source')?.getAttribute('srcset')).toBe(blob + ' 2x');
  expect(resources.ownsImageUrl(blob)).toBe(true);
  expect(resources.ownsImageUrl(falseImage)).toBe(false);
  expect(createUrl.mock.calls.filter(([path]) => path === '/OPS/images/page.png')).toHaveLength(1);
  expect(request.mock.calls).toEqual([[blob], [falseImage]]);
});

it('keeps verified standalone SVGs in an isolated image URL and rejects lookalikes', async () => {
  const svgBlob = 'blob:' + location.origin + '/standalone-vector';
  const wrongBlob = svgBlob + '-wrong';
  const markup = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="20" height="20"/></svg>';
  const request = vi.fn(async (value: string) => ({
    ok: true,
    blob: async () => new Blob([value === svgBlob ? markup : '<html>sample</html>'], { type: 'image/svg+xml' }),
  }));
  vi.stubGlobal('fetch', request);
  const book = {
    archive: {
      urlCache: { '/art.svg': svgBlob, '/wrong.svg': wrongBlob },
      createUrl: async (path: string) => path === '/art.svg' ? svgBlob : wrongBlob,
    },
    spine: { get: () => undefined },
  } as unknown as EpubResourceBook;
  const doc = document.implementation.createHTMLDocument();
  const expected = 'data:image/svg+xml;base64,' + btoa(markup);
  doc.body.innerHTML = '<img src="/art.svg"><img src="/wrong.svg">';
  const resources = createEpubImageResources(book);
  expect(embeddedImageUrl(expected, resources.ownsImageUrl)).toBeUndefined();
  await resources.prepare({ document: doc });

  expect(Array.from(doc.querySelectorAll('img'), (img) => img.getAttribute('src'))).toEqual([expected, null]);
  expect(embeddedImageUrl(expected)).toBeUndefined();
  expect(embeddedImageUrl(expected, resources.ownsImageUrl)).toBe(expected);
  expect(embeddedImageUrl(expected, createEpubImageResources(book).ownsImageUrl)).toBeUndefined();
  expect(embeddedImageUrl(svgBlob, resources.ownsImageUrl)).toBeUndefined();
  expect(documentLink(expected)).toBeUndefined();

  const reusedDoc = document.implementation.createHTMLDocument();
  const lazy = reusedDoc.createElement('img');
  lazy.setAttribute('data-original', expected);
  reusedDoc.body.append(lazy);
  await resources.prepare({ document: reusedDoc });
  expect(lazy.getAttribute('src')).toBe(expected);
  expect(request.mock.calls).toEqual([[svgBlob], [wrongBlob]]);

  lazy.removeAttribute('src');
  lazy.setAttribute('data-original', expected);
  await createEpubImageResources(book).prepare({ document: reusedDoc });
  expect(lazy.getAttribute('src')).toBeNull();
});

it('uses decoded lazy attributes only to resolve verified resource URLs in image contexts', async () => {
  const archiveImage = 'blob:' + location.origin + '/illustration';
  const mismatchedImage = 'blob:' + location.origin + '/not-issued-for-this-entry';
  const path = '/art/flower&fern.png';
  const request = vi.fn(async () => ({ ok: true, blob: async () => new Blob([pngBytes], { type: 'image/png' }) }));
  vi.stubGlobal('fetch', request);
  const createUrl = vi.fn(async (entry: string) => {
    if (entry === path) return archiveImage;
    if (entry === '/art/mismatch.png') return mismatchedImage;
    throw new Error('missing entry');
  });
  const book = {
    archive: { createUrl, urlCache: { [path]: archiveImage, '/art/mismatch.png': archiveImage } },
    spine: { get: () => undefined },
  } as unknown as EpubResourceBook;
  const doc = new DOMParser().parseFromString(
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:other="urn:test:other"><body>' +
    '<img data-src="/art/flower&amp;fern.png"/>' +
    `<img data-original="${png}"/>` +
    '<img data-src="/art/mismatch.png"/>' +
    `<img data-original="${png}&amp;caption=&lt;flower&gt;"/>` +
    '<other:img data-original="/art/flower&amp;fern.png"/>' +
    '<picture><source srcset="/art/flower&amp;fern.png 2x"/></picture>' +
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="/art/flower&amp;fern.png"/></svg>' +
    '</body></html>', 'application/xhtml+xml',
  );
  const resources = createEpubImageResources(book);
  const images = await resources.prepare({ document: doc });
  expect(images.map((image) => image.getAttribute('src'))).toEqual([archiveImage, png, null, null]);
  expect(doc.getElementsByTagNameNS('urn:test:other', 'img')[0].getAttribute('src')).toBeNull();
  expect(doc.querySelector('source')?.getAttribute('srcset')).toBe(archiveImage + ' 2x');
  expect(doc.querySelector('image')?.getAttribute('href')).toBe(archiveImage);
  expect(createUrl.mock.calls.filter(([entry]) => entry === path)).toHaveLength(1);
  expect(request.mock.calls).toEqual([[archiveImage]]);
});

it('routes alternate EPUB chapter and footnote links to matching pages', () => {
  const pages = [
    { sectionHref: 'text/body.xhtml', sectionIndex: 0, columnPageIndex: 0, fragments: new Map([['end note', 1]]) },
    { sectionHref: 'text/body.xhtml', sectionIndex: 0, columnPageIndex: 1 },
    { sectionHref: 'notes/index.xhtml', sectionIndex: 1, columnPageIndex: 0, fragments: new Map([['second', 1]]) },
    { sectionHref: 'notes/index.xhtml', sectionIndex: 1, columnPageIndex: 1 },
  ];
  expect(epubLinkPage(pages, 0, '#end%20note')).toBe(1);
  expect(epubLinkPage(pages, 1, '../notes/index.xhtml#second')).toBe(3);
  expect(epubLinkPage(pages, 1, '../notes/index.xhtml')).toBe(2);
  expect(epubLinkPage(pages, 0, '/not-in-the-book.xhtml')).toBe(-1);
});
