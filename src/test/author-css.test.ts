import { describe, expect, it } from 'vitest';
import {
  authorCssImports, registerAuthorFonts, sanitizeBookCss, sanitizeBookDeclarations, scopeBookCss,
} from '../core/security/author-css';

describe('Publisher CSS policy', () => {
  it('preserves typography, layout and nested conditional rules', () => {
    const result = sanitizeBookCss(`
      /* Publisher formatting */
      @media (min-width: 30em) {
        @supports (writing-mode: vertical-rl) {
          ruby { ruby-position: over; }
          .vertical { writing-mode: vertical-rl; text-align: justify; }
        }
        table { border-collapse: collapse; break-inside: avoid; }
      }
      li { list-style-type: square; background: linear-gradient(white, wheat); }
    `);
    expect(result).toContain('@media (min-width:30em){@supports (writing-mode:vertical-rl){ruby{ruby-position:over}');
    expect(result).toContain('writing-mode:vertical-rl;text-align:justify');
    expect(result).toContain('border-collapse:collapse;break-inside:avoid');
    expect(result).toContain('linear-gradient(white,wheat)');
  });

  it('extracts package imports as AST nodes for resolution and omits imports from output', () => {
    const sheet = '@im\\70 ort /* layer */ "nested/layout.css" screen; @import url(theme.css); p { color: navy }';
    expect(authorCssImports(sheet)).toEqual([
      { url: 'nested/layout.css', media: 'screen' },
      { url: 'theme.css', media: undefined },
    ]);
    expect(sanitizeBookCss(sheet)).toBe('p{color:navy}');
  });

  it('removes unapproved resources from custom properties and nested image functions', () => {
    const result = sanitizeBookDeclarations(`
      --paper: url(https://example.test/paper.png);
      --safe: linear-gradient(white, beige);
      background: cross-fade(url(https://example.test/texture.png), transparent);
      background-image: image-set("https://example.test/image.png" 1x);
      color: var(--ink, black);
      clip-path: url(#clip);
    `, { fragments: new Set(['clip']) });
    expect(result).toContain('--safe:linear-gradient(white,beige)');
    expect(result).toContain('color:var(--ink,black)');
    expect(result).toContain('clip-path:url(#clip)');
    expect(result).not.toMatch(/example\.test|--paper|background/);
  });

  it('keeps verified font sources and assigns a publication-specific font name', () => {
    const sheet = `
      @font-face { font-family: "Reader Serif"; src: url(https://example.test/other.woff2), url(../font.woff2) format("woff2"); }
      .intro { font: italic 18px/1.5 "Reader Serif", serif; }
      p { font-family: Reader Serif, serif; }
    `;
    const font = 'data:font/woff2;base64,d09GMgAAAAAAAAAA';
    const fonts = new Map<string, string>();
    registerAuthorFonts(sheet, fonts, 'wxr-fixture');
    const result = sanitizeBookCss(sheet, { fonts, resolve: (url, kind) =>
      url === '../font.woff2' && kind === 'font' ? font : undefined,
    });
    expect(result).toContain('@font-face{font-family:"wxr-fixture-1";src:url(' + font + ')format("woff2")}');
    expect(result).toContain('font:italic 18px/1.5"wxr-fixture-1",serif');
    expect(result).toContain('p{font-family:"wxr-fixture-1",serif}');
    expect(result).not.toContain('example.test');
  });

  it('drops parser recovery fragments and keeps selectors within each chapter', () => {
    const clean = sanitizeBookCss(`
      p { broken value; color: red; }
      @page { margin: 50px; }
      @counter-style pub { system: cyclic; symbols: "a"; }
      @keyframes pulse { from { opacity: 0; } to { opacity: 1; } }
      body + .other { color: red; }
      @media print { html body .chapter { color: black; } }
      p { position: fixed; }
    `);
    const result = scopeBookCss(clean, 'chapter-1');
    expect(result).toBe(':where([data-epub-style="chapter-1"]) p{color:red}' +
      '@media print{:where([data-epub-style="chapter-1"]) .chapter{color:black}}');
    expect(scopeBookCss(clean, 'chapter-2')).not.toContain('chapter-1');
  });
});
