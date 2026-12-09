import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { openReaderEpub } from '../formats/engines/epub-document-policy';

describe('EPUB pre-render document policy', () => {
  it('prepares legacy spine HTML and package stylesheets before serialization', async () => {
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip');
    zip.file('META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
      '<rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
    zip.file('OPS/book.opf', '<package version="3.0" unique-identifier="id" xmlns="http://www.idpf.org/2007/opf">' +
      '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">fixture</dc:identifier><dc:title>Fixture</dc:title></metadata>' +
      '<manifest><item id="one" href="text/chapter.html" media-type="text/html"/>' +
      '<item id="two" href="text/notes.xhtml" media-type="application/xhtml+xml"/></manifest>' +
      '<spine><itemref idref="one"/><itemref idref="two"/></spine></package>');
    zip.file('OPS/text/chapter.html', '<!doctype html><html><head><title>Chapter</title>' +
      '<base href="https://example.test/"><link rel="stylesheet" href="../styles/book.css">' +
      '</head><body><p class="intro" style="color: navy">Chapter text &amp; notes</p>' +
      '<iframe src="https://example.test/frame"></iframe>' +
      '<img src="https://example.test/image.png" alt="Publication illustration">' +
      '<a href="notes.xhtml#note">Footnote</a></body></html>');
    zip.file('OPS/text/notes.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head/><body><p id="note">Note</p></body></html>');
    zip.file('OPS/styles/book.css', '@import "nested/palette.css"; @import "https://example.test/theme.css"; ' +
      '.intro { writing-mode: vertical-rl; background-image: url(https://example.test/paper.png); }');
    zip.file('OPS/styles/nested/palette.css', '@media (width > 20px) { .intro { padding: 7px; } }');

    const { book } = openReaderEpub(await zip.generateAsync({ type: 'arraybuffer' }));
    try {
      await book.ready;
      const section = book.spine.get(0);
      const rendererSource = await section.render(book.load.bind(book));
      const template = document.createElement('template');
      template.innerHTML = rendererSource;
      const chapter = template.content;
      expect(chapter.querySelector('p.intro')?.textContent).toBe('Chapter text & notes');
      expect(chapter.querySelector('p.intro')?.getAttribute('style')).toBe('color:navy');
      expect(chapter.querySelector('a')?.getAttribute('href')).toBe('notes.xhtml#note');
      expect(chapter.querySelector('style')?.textContent).toContain('@media (width>20px){.intro{padding:7px}}\n.intro{writing-mode:vertical-rl}');
      expect(chapter.querySelector('base, link, iframe, img[src]')).toBeNull();
      expect(rendererSource).not.toContain('example.test');
      const pendingUrl = book.archive.createUrl('/OPS/text/notes.xhtml', { base64: false });
      const closed = expect(pendingUrl).rejects.toThrow('EPUB archive is closed');
      book.destroy();
      await closed;
    } finally {
      if (book.archive) book.destroy();
    }
  });
});
