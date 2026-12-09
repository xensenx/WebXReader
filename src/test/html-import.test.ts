import { describe, expect, it, vi } from 'vitest';
import { decodeHtmlDocument } from '../core/parsing/html-encoding';
import { parseHtml } from '../core/parsing/html-parser';

describe('HTML import', () => {
  it('keeps explicitly requested legacy decoding when a final character is incomplete', () => {
    expect(decodeHtmlDocument(Uint8Array.of(0x82, 0xa0, 0x82).buffer, 'shift_jis')).toBe('あ�');
  });

  it.each([
    ['<meta data-charset="windows-1252" title="charset=windows-1252">', 'é'],
    ['<meta content="text/html; charset=windows-1252">', 'é'],
    ['<meta content="text/html; charset=windows-1252" http-equiv="Content-Type">', 'Ã©'],
    ['<meta title="a > b" charset=windows-1252>', 'Ã©'],
    ['<?xml version="1.0" encoding="windows-1252"?>', 'Ã©'],
  ])('reads encoding declarations from real attributes in %s', (prefix, expected) => {
    const bytes = new TextEncoder().encode(prefix + '<p>é</p>');
    expect(decodeHtmlDocument(bytes.buffer)).toContain('<p>' + expected + '</p>');
  });

  it.each(['', '</body></html>'])('extracts a body with a greater-than sign in an attribute', (closing) => {
    const { chapters } = parseHtml('<html><head><title>Document</title></head><body title="a > b"><p>Body</p>' + closing);
    expect(chapters[0].content).toBe('<p>Body</p>');
  });

  it.each([
    ['<title>  An ordinary title  </title>', 'An ordinary title'],
    ['<title>  &quot;A &amp; B&quot; &#x2605; &copy;  </title>', '"A & B" ★ ©'],
    ['<title>読書 — مرحبًا — Café 📚</title>', '読書 — مرحبًا — Café 📚'],
    ['<TITLE data-note="a > b">A < B</TITLE >', 'A < B'],
    ['<title>&lt;b&gt;Example&lt;/b&gt; and <i>literal</i></title>', '<b>Example</b> and <i>literal</i>'],
  ])('reads plain-text titles from %s', (title, expected) => {
    const { chapters, metadata } = parseHtml(`<head>${title}</head><body><p>Body</p></body>`);
    expect(metadata.title).toBe(expected);
    expect(chapters[0].title).toBe(expected);
  });

  it.each(['', '<title></title>', '<title> &#160; </title>', '<title-note>Other element</title-note>'])(
    'uses the chapter fallback for a missing or empty title: %s', (title) => {
      const { chapters, metadata } = parseHtml(`<head>${title}</head><body><p>Body</p></body>`);
      expect(metadata.title).toBeUndefined();
      expect(chapters[0].title).toBe('Full Text');
    },
  );

  it('keeps title and adjacent metadata out of active HTML parsing', () => {
    const title = 'Example <img src="/title-resource.png">';
    const description = '<picture>Sample</picture>';
    const setHtml = vi.spyOn(Element.prototype, 'innerHTML', 'set');
    try {
      const { metadata } = parseHtml(`<head><title>${title}</title>
        <meta name="description" content="${description}"><meta name="author" content="Author">
        </head><body><p>Body</p></body>`);

      expect(metadata).toMatchObject({ title, description, author: 'Author' });
      const activeMetadataWrites = setHtml.mock.calls.filter(([html], i) => {
        const node = setHtml.mock.contexts[i] as Element;
        return node.ownerDocument === document && node.localName !== 'template' &&
          (html.includes('/title-resource.png') || html.includes(description));
      });
      expect(activeMetadataWrites).toEqual([]);
    } finally {
      setHtml.mockRestore();
    }
  });

  it('rejects encoded whitespace but accepts structural content', () => {
    expect(() => parseHtml('<p>&nbsp;&#160;</p>')).toThrow(/No readable HTML body/);
    expect(parseHtml('<hr>').chapters[0].content).toBe('<hr>');
    expect(parseHtml('<table><tr><td></td></tr></table>').chapters[0].content).toContain('<table>');
  });
});
