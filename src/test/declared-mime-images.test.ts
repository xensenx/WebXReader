import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFb2 } from '../core/parsing/fb2-parser';
import { parseMht } from '../core/parsing/mht-parser';
import { createEpubImageResources } from '../formats/engines/epub-image-resources';
import { SAMPLE_JPEG } from './comic-test-helpers';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M/AwMDEwMDAAMYAAQMAA4d/nOIAAAAASUVORK5CYII=', 'base64');
const pngB64 = png.toString('base64');
const jpegB64 = SAMPLE_JPEG.toString('base64');

afterEach(() => vi.unstubAllGlobals());

describe('images accepted by validated content, not declared MIME labels', () => {
  it('keeps FB2 covers and illustrations whose content-type is wrong, still blocking SVG', async () => {
    const fb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns:l="http://www.w3.org/1999/xlink">
  <description><title-info><book-title>Mislabeled</book-title><coverpage><image l:href="#cover"/></coverpage></title-info></description>
  <body><section><p>Text</p><image l:href="#legacy"/><image l:href="#vector"/></section></body>
  <binary id="cover" content-type="image/jpeg">${pngB64}</binary>
  <binary id="legacy" content-type="image/pjpeg">${jpegB64}</binary>
  <binary id="vector" content-type="image/svg+xml">${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>').toString('base64')}</binary>
</FictionBook>`;
    const result = await parseFb2(fb2);
    expect(result.coverImage).toBe(`data:image/png;base64,${pngB64}`);
    expect(result.chapters[0].content).toContain(`data:image/jpeg;base64,${jpegB64}`);
    expect(result.chapters[0].content).not.toContain('image/svg+xml');
  });

  it('inlines MHT parts with legacy or wrong image labels under their detected type', async () => {
    const part = (id: string, type: string, body: string) =>
      ['--b', `Content-Type: ${type}`, 'Content-Transfer-Encoding: base64', `Content-ID: <${id}>`, '', body];
    const mht = [
      'MIME-Version: 1.0', 'Content-Type: multipart/related; boundary="b"', '',
      '--b', 'Content-Type: text/html; charset=utf-8', '',
      '<html><body><p>Prose</p><img src="cid:a"><img src="cid:b"><img src="cid:c"><img src="cid:d"></body></html>',
      ...part('a', 'image/pjpeg', jpegB64),
      ...part('b', 'image/x-png', pngB64),
      ...part('c', 'image/jpeg', pngB64),
      ...part('d', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')),
      '--b--',
    ].join('\r\n');
    const content = (await parseMht(mht)).chapters[0].content!;
    expect(content).toContain(`data:image/jpeg;base64,${jpegB64}`);
    expect(content.split(`data:image/png;base64,${pngB64}`)).toHaveLength(3);
    expect(content).not.toContain('image/svg+xml');
  });

  it('re-types a mislabeled EPUB raster as an archive-owned image URL', async () => {
    const archiveUrl = `blob:${location.origin}/archive-entry`;
    const typedUrl = `blob:${location.origin}/typed-entry`;
    const created: Blob[] = [];
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn((blob: Blob) => { created.push(blob); return typedUrl; });
      static revokeObjectURL = vi.fn();
    });
    // An extensionless or misnamed entry: PNG bytes under a document type.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, blob: async () => new Blob([new Uint8Array(png)], { type: 'application/xhtml+xml' }),
    })));
    const urlCache: Record<string, string> = { '/art': archiveUrl };
    const resources = createEpubImageResources({
      archive: { urlCache, zip: {}, createUrl: async () => archiveUrl },
      spine: { get: () => undefined },
    } as never);
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = '<img src="/art">';
    await resources.prepare({ document: doc });

    expect(doc.querySelector('img')?.getAttribute('src')).toBe(typedUrl);
    expect(created[0].type).toBe('image/png');
    expect(resources.ownsImageUrl(typedUrl)).toBe(true);
    expect(resources.ownsImageUrl(archiveUrl)).toBe(false);
    // Registered with the archive so destroying the book revokes it.
    expect(Object.values(urlCache)).toContain(typedUrl);
  });

  it('does not mint image URLs after the EPUB archive is closed', async () => {
    const archiveUrl = `blob:${location.origin}/archive-entry`;
    const createObjectURL = vi.fn();
    vi.stubGlobal('URL', class extends URL { static createObjectURL = createObjectURL; static revokeObjectURL = vi.fn(); });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob([new Uint8Array(png)], { type: '' }) })));
    const resources = createEpubImageResources({
      archive: { urlCache: { '/art': archiveUrl }, createUrl: async () => archiveUrl },
      spine: { get: () => undefined },
    } as never);
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = '<img src="/art">';
    await resources.prepare({ document: doc });
    expect(doc.querySelector('img')?.hasAttribute('src')).toBe(false);
    expect(createObjectURL).not.toHaveBeenCalled();
  });
});
