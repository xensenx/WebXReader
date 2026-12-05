import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { PaginatedReader } from '../components/reader/PaginatedReader';
import { ScrollReader } from '../components/reader/ScrollReader';
import { clearDatabase, getBookContent, listBooks, restoreBackup } from '../core/storage/database';
import { sanitizeBookCss, sanitizeReaderHtml } from '../core/parsing/sanitize-reader-html';
import { parseHtml } from '../core/parsing/html-parser';
import type { EpubResourceBook } from '../formats/engines/EpubReader';
import { createEpubImageResources } from '../formats/engines/epub-image-resources';
import { ChapterBody } from '../components/reader/ChapterBody';
import { embeddedImageUrl, epubPackageReference } from '../core/security/url-policy';
import { DEFAULT_SETTINGS } from '../types/book';
import type { BackupData, Book, Chapter } from '../types/book';

const unsafeChapterHtml = [
  '<p onclick="alert(1)">Readable text</p>',
  '<script>alert(2)</script>',
  '<img src="x" onerror="alert(3)">',
  '<svg onload="alert(4)"><circle></circle></svg>',
  '<iframe srcdoc="&lt;script&gt;alert(5)&lt;/script&gt;"></iframe>',
  '<a href="javascript:alert(6)">unsafe link</a>',
].join('');

const raster = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const localBlob = 'blob:' + location.origin + '/reader-raster';
const ownsImageUrl = (url: string) => url === localBlob;

const book: Book = {
  id: 'security-book',
  title: 'Security Test Book',
  author: 'Test Author',
  description: '',
  language: 'en',
  publisher: '',
  publicationDate: '',
  identifiers: {},
  sourceFormat: 'html',
  originalFilename: 'security-test.html',
  fileSize: 1,
  contentHash: 'security-test-hash',
  importedAt: 1,
  updatedAt: 1,
  userTags: [],
  userRating: null,
  favorite: false,
  archived: false,
  readingStatus: 'unread',
  lastOpenedAt: null,
  tableOfContents: [],
  totalChapters: 1,
};

const chapter: Chapter = {
  id: 'security-chapter',
  title: 'Chapter 1',
  content: unsafeChapterHtml,
  level: 0,
  order: 0,
};

function makeBackup(chapters: Chapter[]): BackupData {
  return {
    version: 2,
    exportedAt: Date.now(),
    appVersion: 'test',
    books: [book],
    progress: [],
    bookmarks: [],
    annotations: [],
    settings: DEFAULT_SETTINGS,
    bookSettings: [],
    contents: [{ bookId: book.id, format: 'html', chapters }],
  };
}

function expectSafeChapterDom(element: Element | null): void {
  expect(element).not.toBeNull();
  expect(element?.querySelector('script, img, iframe, object, embed, video, audio, source, svg')).toBeNull();
  expect(element?.querySelector('[onclick], [onerror], [onload]')).toBeNull();
  expect(element?.querySelector('a')?.getAttribute('href')).toBeNull();
  expect(element?.textContent).toContain('Readable text');
}

describe('Reader chapter HTML security', () => {
  afterEach(async () => {
    cleanup();
    await clearDatabase();
  });

  it('splits nested HTML headings without losing their fragment targets or markup', () => {
    const { chapters } = parseHtml(
      '<main><article><h1 id="intro">Intro</h1><p><em>First</em></p>' +
      '<section><h2 id="details">Details</h2><p>Second</p></section></article></main>',
    );

    expect(chapters.map(({ title }) => title)).toEqual(['Intro', 'Details']);
    expect(chapters[0].content).toContain('<em>First</em>');
    expect(chapters[1].content).toContain('<section><p>Second</p></section>');
    expect(chapters[1].content).toContain('id="details"');
  });

  it('sanitizes chapter HTML when restoring a backup', async () => {
    await restoreBackup(makeBackup([chapter]));

    const restoredContent = await getBookContent(book.id);
    const wrapper = document.createElement('div');
    wrapper.innerHTML = restoredContent?.chapters?.[0]?.content ?? '';
    expectSafeChapterDom(wrapper);
  });

  it('sanitizes legacy chapter HTML at both reader rendering boundaries', () => {
    const settings = {
      fontFamily: 'serif',
      fontSize: 18,
      lineHeight: 1.7,
      paragraphSpacing: 1,
      letterSpacing: 0,
      wordSpacing: 0,
      textAlign: 'left' as const,
      textIndent: 0,
      maxContentWidth: 720,
      contentMargin: 24,
      readingMode: 'scroll' as const,
      theme: 'dark' as const,
      readerSheetColor: 'paper' as const,
      expandContent: false,
    };

    const scroll = render(
      <ScrollReader chapters={[chapter]} settings={settings} onProgressUpdate={vi.fn()} />,
    );
    expectSafeChapterDom(scroll.container.querySelector('[data-chapter-body="true"]'));
    scroll.unmount();

    const paginated = render(
      <PaginatedReader chapters={[chapter]} settings={settings} onProgressUpdate={vi.fn()} />,
    );
    expectSafeChapterDom(paginated.container.querySelector('[data-chapter-body="true"]'));
    paginated.unmount();
  });

  it('rejects malformed chapter records before storing restored books', async () => {
    const malformedBackup = makeBackup([
      { ...chapter, content: 123 as unknown as string },
    ]);

    await expect(restoreBackup(malformedBackup)).rejects.toThrow('Invalid content payload in backup');
    expect(await listBooks()).toHaveLength(0);
  });

  describe('F01: EPUB author CSS sanitization and <style> breakout protection', () => {
    it('neutralizes </style> breakout attempts and active markup in CSS', () => {
      const maliciousCss = `
        p { color: red; }
        </style><img src="x" onerror="alert(1)">
        body { font-size: 16px; }
      `;
      const sanitized = sanitizeBookCss(maliciousCss);

      expect(sanitized).not.toContain('</style');
      expect(sanitized).not.toContain('<img');
      expect(sanitized).toContain('p{color:red}');
      expect(sanitized).not.toContain('font-size:16px');
    });

    it('strips @import rules that could load remote stylesheets', () => {
      const maliciousCss = `
        @import url('https://attacker.com/evil.css');
        @import "http://attacker.com/leak.css";
        .chapter { margin: 10px; }
      `;
      const sanitized = sanitizeBookCss(maliciousCss);

      expect(sanitized).not.toContain('@import');
      expect(sanitized).not.toContain('attacker.com');
      expect(sanitized).toContain('margin:10px');
    });

    it('strips external network url() references from CSS', () => {
      const maliciousCss = `
        .bg-1 { background-image: url('https://attacker.com/track.png'); }
        .bg-2 { background-image: url("http://attacker.com/leak.jpg"); }
        .bg-3 { background-image: url(//attacker.com/proto.png); }
        .bg-safe-data { background-image: url(data:image/png;base64,iVBORw0KGgo=); }
        .bg-safe-blob { background-image: url('blob:http://localhost:5173/123'); }
      `;
      const sanitized = sanitizeBookCss(maliciousCss);

      expect(sanitized).not.toContain('https://attacker.com');
      expect(sanitized).not.toContain('http://attacker.com');
      expect(sanitized).not.toContain('//attacker.com');
      expect(sanitized).toContain('data:image/png;base64,iVBORw0KGgo=');
      expect(sanitized).not.toContain('blob:http://localhost:5173/123');
    });

    it.each([
      String.raw`url(\68ttps://attacker.test/x)`,
      String.raw`u\72l(https://attacker.test/x)`,
      String.raw`u\000072l("\68 ttps://attacker.test/x")`,
      String.raw`URL("//attacker.test/x")`,
    ])('removes decoded external CSS resource %s', (source) => {
      expect(sanitizeBookCss(`a { background: ${source}; color: red; }`)).not.toContain('attacker.test');
    });

    it.each(['image-set', '-webkit-image-set', String.raw`i\6d age-set`])(
      'removes quoted external candidates in %s and preserves the local candidate', (name) => {
        const css = sanitizeBookCss(String.raw`a { background: ${name}("\68 ttps://attacker.test/x" 1x, "${raster}" 2x); }`);
        expect(css).toContain('image-set(');
        expect(css).not.toContain('attacker.test');
        expect(css).toContain(raster);
      },
    );

    it('rejects a remote image() source and retains a valid local declaration', () => {
      const clean = sanitizeBookCss('a{background-image:url(' + raster + ');background-image:image("https://example.test/x")}');
      expect(clean).not.toContain('https://example.test/x');
      expect(clean).toContain(raster);
    });

    it('validates escaped URLs, archive replacements and verified fragments', () => {
      const css = String.raw`a { background-image: u\72l("${raster}"); cursor: url(\62 lob:https://local/id);
        clip-path: url(#fragment); list-style-image: url(../local.png); content: "https://example.test"; }`;
      const clean = sanitizeBookCss(css, {
        fragments: new Set(['fragment']),
        resolve: (url) => url === '../local.png' ? raster : undefined,
      });
      expect(clean).toContain('background-image:url("' + raster + '")');
      expect(clean).toContain('clip-path:url(#fragment)');
      expect(clean).toContain('list-style-image:url(' + raster + ')');
      expect(clean).toContain('content:"https://example.test"');
      expect(clean).not.toContain('blob:');
    });

    it('neutralizes HTML comments and legacy expression / -moz-binding constructs', () => {
      const complexCss = `
        <!-- HTML comment in CSS -->
        body { width: expression(alert(1)); }
        div { -moz-binding: url('http://evil.com/xbl'); }
      `;
      const sanitized = sanitizeBookCss(complexCss);

      expect(sanitized).not.toContain('<!--');
      expect(sanitized).not.toContain('-->');
      expect(sanitized).not.toContain('expression(');
      expect(sanitized).not.toContain('-moz-binding:');
    });
  });

  describe('F04: Reader network containment and local-first resource policy', () => {
    it('disallows network and unowned URLs on embedded images while allowing verified local images', () => {
      const htmlWithImages = `
        <img src="https://attacker.com/tracker.png" alt="tracker" />
        <img src="http://attacker.com/http-tracker.png" alt="http-tracker" />
        <img src="//attacker.com/proto-tracker.png" alt="proto-tracker" />
        <img src="/covers/same-origin.png" alt="same-origin" />
        <img src="../relative.png" alt="relative" />
        <img src="${localBlob}" alt="local-page" />
        <img src="${localBlob}-unknown" alt="unowned" />
        <img src="${raster}" srcset="/secondary.png 2x" data-src="/lazy.png" alt="data-page" />
        <img src="data:image/png;base64,PGh0bWw+" alt="wrong type" />
      `;

      const sanitized = sanitizeReaderHtml(htmlWithImages, { allowImages: true, ownsImageUrl });

      // External network URLs stripped of src attribute
      expect(sanitized).not.toContain('https://attacker.com');
      expect(sanitized).not.toContain('http://attacker.com');
      expect(sanitized).not.toContain('//attacker.com');

      // Safe local/inlined images retain their src
      const { container } = render(<div dangerouslySetInnerHTML={{ __html: sanitized }} />);
      expect(Array.from(container.querySelectorAll('img[src]'), (image) => image.getAttribute('src')))
        .toEqual([localBlob, raster]);
      expect(container.querySelector('[srcset], [data-src]')).toBeNull();
    });

    it('disallows external network URLs on SVG <image> elements', () => {
      const svgWithImages = `
        <svg viewBox="0 0 100 100">
          <image href="https://attacker.com/leak.png" width="100" height="100" />
          <image href="${localBlob}" width="100" height="100" />
          <image xlink:href="${raster}" />
          <image href="data:image/svg+xml;base64,PHN2Zy8+" />
        </svg>
      `;

      const sanitized = sanitizeReaderHtml(svgWithImages, { allowImages: true, allowSvg: true, ownsImageUrl });

      expect(sanitized).not.toContain('https://attacker.com/leak.png');
      expect(sanitized).toContain(localBlob);
      expect(sanitized).toContain(raster);
      expect(sanitized).not.toContain('data:image/svg+xml');
    });

    it('keeps SVG references within the local illustration and rejects other resource URLs', () => {
      const html = `
        <svg viewBox="0 0 20 20">
          <defs><path id="shape" d="M0 0h10v10z"/>
            <linearGradient id="shade"><stop offset="0" stop-color="blue" /></linearGradient>
          </defs>
          <use href="#shape" xlink:href="/other.svg#shape" fill="url(#shade)" />
          <use xlink:href="#shape" />
          <use href="art.svg#shape" xlink:href="#outside" />
          <rect id="remote-paint" width="20" height="20" fill="url(/paint.svg#shade)" stroke="rgb(0 0 0)" />
        </svg>
        <svg><path id="outside" /></svg>`;
      const options = { allowImages: true, allowSvg: true };
      const clean = sanitizeReaderHtml(html, options);
      const { container } = render(<div dangerouslySetInnerHTML={{ __html: sanitizeReaderHtml(clean, options) }} />);
      const [localUse, xlinkUse, rejectedUse] = container.querySelectorAll('use');
      expect(localUse.getAttribute('href')).toBe('#shape');
      expect(localUse.getAttribute('xlink:href')).toBeNull();
      expect(localUse.getAttribute('fill')).toBe('url(#shade)');
      expect(xlinkUse.getAttribute('xlink:href')).toBe('#shape');
      expect(rejectedUse.hasAttributes()).toBe(false);
      expect(container.querySelector('#remote-paint')?.getAttribute('fill')).toBeNull();
      expect(container.querySelector('#remote-paint')?.getAttribute('stroke')).toBe('rgb(0 0 0)');
    });

    it('preserves external hyperlinks for user-initiated navigation but strips javascript: URLs', () => {
      const links = `
        <a href="https://en.wikipedia.org/wiki/Special:Search" target="untrusted" rel="opener" ping="/ping">Wikipedia</a>
        <a href="mailto:reader@example.test" target="_top" rel="opener">Mail</a>
        <a href="javascript:alert(1)">Exploit</a>
      `;

      const sanitized = sanitizeReaderHtml(links);

      expect(sanitized).toContain('https://en.wikipedia.org/wiki/Special:Search');
      expect(sanitized).not.toContain('javascript:');
      const { container } = render(<div dangerouslySetInnerHTML={{ __html: sanitized }} />);
      const [web, mail, blocked] = container.querySelectorAll('a');
      expect(web).toHaveAttribute('target', '_blank');
      expect(web).toHaveAttribute('rel', 'noopener noreferrer');
      expect(web).not.toHaveAttribute('ping');
      expect(mail).toHaveAttribute('href', 'mailto:reader@example.test');
      expect(mail).not.toHaveAttribute('target');
      expect(mail).not.toHaveAttribute('rel');
      expect(blocked).not.toHaveAttribute('href');
    });

    it.each(['ht\ttps://attacker.test/x', 'ht\ntps://attacker.test/x', 'htt\rps://attacker.test/x'])('blocks browser-normalized image URLs: %s', async (source) => {
      expect(embeddedImageUrl(source)).toBeUndefined();
      expect(epubPackageReference(source)).toBeUndefined();
      const doc = document.implementation.createHTMLDocument();
      doc.body.innerHTML = '<img><svg><image /></svg>';
      doc.querySelector('img')!.setAttribute('src', source);
      doc.querySelector('image')!.setAttribute('href', source);
      const clean = sanitizeReaderHtml(doc.body.innerHTML, { allowImages: true, allowSvg: true });
      expect(clean).not.toContain('attacker.test');
      await createEpubImageResources({} as EpubResourceBook).prepare({ document: doc });
      expect(doc.querySelector('img')!.hasAttribute('src')).toBe(false);
      expect(doc.querySelector('image')!.hasAttribute('href')).toBe(false);
    });

    it('retains supported raster srcset entries and rejects unresolved, unowned and unsupported candidates', async () => {
      const doc = document.implementation.createHTMLDocument();
      doc.body.innerHTML = '<img>';
      const image = doc.querySelector('img')!;
      image.setAttribute('srcset', raster + ' 1x, blob:https://local/id 2x, file:///sample 3x, https://attacker.test/x 4x, missing.png 5x');
      await createEpubImageResources({} as EpubResourceBook).prepare({ document: doc });
      expect(image.getAttribute('srcset')).toBe(raster + ' 1x');
    });

    it('navigates footnotes in chapter content without changing the application route', () => {
      const targetScroll = vi.fn();
      const { container, getByText } = render(<section data-reader-viewport="test">
        <ChapterBody className="test" preserveAlignment html={sanitizeReaderHtml('<a href="#note%201">Read note</a><a href="/missing.xhtml">Unavailable</a>')} />
        <ChapterBody className="test" preserveAlignment html={sanitizeReaderHtml('<p id="note 1">Footnote</p>')} />
      </section>);
      Object.defineProperty(getByText('Footnote'), 'scrollIntoView', { value: targetScroll });
      expect(fireEvent.click(getByText('Read note'))).toBe(false);
      expect(fireEvent.click(getByText('Unavailable'))).toBe(false);
      expect(targetScroll).toHaveBeenCalledOnce();
      expect(container.querySelector('[id="note 1"]')).toBeInTheDocument();
    });
  });

  describe('F15: Chapter splitting text node escaping', () => {
    it('escapes angle brackets in raw text nodes rather than reintroducing them as literal markup', () => {
      const htmlText = `
        <h1>Chapter 1</h1>
        &lt;img src="x" onerror="alert(1)"&gt;
        <p>Legitimate paragraph</p>
      `;

      const { chapters } = parseHtml(htmlText);
      expect(chapters.length).toBeGreaterThan(0);
      const chapterContent = chapters[0].content;

      // The raw text node was escaped with &lt; rather than becoming a live <img> tag
      expect(chapterContent).not.toContain('<img');
      expect(chapterContent).toContain('&lt;img');
    });
  });
});
