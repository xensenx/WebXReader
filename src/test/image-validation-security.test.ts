import { afterEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import {
  COVER_LIMITS,
  embeddedRasterUrl,
  inspectRasterHeader,
  validateImageDimensionValues,
  validateRasterBytes,
} from '../core/parsing/embedded-raster';
import { parseImage, parsePngHeader } from '../core/parsing/image-parser';
import { sanitizeSvgMarkup } from '../core/parsing/sanitize-reader-html';
import { parseFb2 } from '../core/parsing/fb2-parser';
import { parseMht } from '../core/parsing/mht-parser';
import { inlineKindleImages } from '../core/parsing/kindle-images';
import { extractEpubCover } from '../core/parsing/epub-cover';
import { openBudgetedZip } from '../core/parsing/zip-budget';
import { getBookCoverSources, getStoredBookCover } from '../assets/covers/default-book-cover';
import { computeSafeCanvasSize, getPageRasterScale, releaseCanvas } from '../formats/engines/page-raster-budget';
import { createEpubImageResources } from '../formats/engines/epub-image-resources';
import { prepareCoverFile } from '../utils/cover-image';
import { rasterDataUrl } from '../core/security/url-policy';
import { SAMPLE_JPEG } from './comic-test-helpers';

const VALID_PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M/AwMDEwMDAAMYAAQMAA4d/nOIAAAAASUVORK5CYII=',
    'base64',
  ),
);

function buildPngHeader(width: number, height: number, bitDepth = 8, colorType = 6): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false); // IHDR length
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes[24] = bitDepth;
  bytes[25] = colorType;
  return bytes;
}

function buildGif(width: number, height: number, frames = 1): Uint8Array {
  const bytes = new Uint8Array(13 + frames * 12 + 1);
  bytes.set(new TextEncoder().encode('GIF89a'), 0);
  const view = new DataView(bytes.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  bytes[10] = 0x00;
  let pos = 13;
  for (let i = 0; i < frames; i++) {
    bytes[pos] = 0x2c;
    view.setUint16(pos + 5, width, true);
    view.setUint16(pos + 7, height, true);
    bytes[pos + 9] = 0x00;
    bytes[pos + 10] = 0x02; // LZW min code size
    bytes[pos + 11] = 0x00; // sub-block terminator
    pos += 12;
  }
  bytes[pos] = 0x3b;
  return bytes;
}

function buildWebpLossless(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(25);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  bytes.set(new TextEncoder().encode('WEBP'), 8);
  bytes.set(new TextEncoder().encode('VP8L'), 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, 5, true);
  bytes[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  view.setUint32(21, packed, true);
  return bytes;
}

function buildBmp(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(26);
  bytes[0] = 0x42;
  bytes[1] = 0x4d;
  const view = new DataView(bytes.buffer);
  view.setUint32(14, 12, true); // BITMAPCOREHEADER
  view.setUint16(18, width, true);
  view.setUint16(20, height, true);
  return bytes;
}

function buildMinimalAvif(width: number, height: number, decoy?: { width: number; height: number }): Uint8Array {
  const ftyp = Uint8Array.from([
    0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, // ftyp
    0x61, 0x76, 0x69, 0x66, // avif
    0, 0, 0, 0,
    0x6d, 0x69, 0x66, 0x31, // mif1
  ]);
  const ispe = new Uint8Array(20);
  const iv = new DataView(ispe.buffer);
  iv.setUint32(0, 20, false);
  ispe.set(new TextEncoder().encode('ispe'), 4);
  iv.setUint32(12, width, false);
  iv.setUint32(16, height, false);

  const firstIspe = decoy ? new Uint8Array(ispe) : undefined;
  if (firstIspe && decoy) {
    const firstView = new DataView(firstIspe.buffer);
    firstView.setUint32(12, decoy.width, false);
    firstView.setUint32(16, decoy.height, false);
  }
  const ipco = new Uint8Array(8 + ispe.length + (firstIspe?.length ?? 0));
  new DataView(ipco.buffer).setUint32(0, ipco.length, false);
  ipco.set(new TextEncoder().encode('ipco'), 4);
  if (firstIspe) ipco.set(firstIspe, 8);
  ipco.set(ispe, 8 + (firstIspe?.length ?? 0));

  const iprp = new Uint8Array(8 + ipco.length);
  new DataView(iprp.buffer).setUint32(0, iprp.length, false);
  iprp.set(new TextEncoder().encode('iprp'), 4);
  iprp.set(ipco, 8);

  const pitm = Uint8Array.from([0, 0, 0, 14, 0x70, 0x69, 0x74, 0x6d, 0, 0, 0, 0, 0, 1]);
  const ipma = Uint8Array.from([0, 0, 0, 17, 0x69, 0x70, 0x6d, 0x61, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 1]);
  // The ipma box includes one primary-item association with property index 1.
  new DataView(ipma.buffer).setUint32(0, ipma.length, false);
  if (decoy) ipma[ipma.length - 1] = 2;
  const iprpWithAssociation = new Uint8Array(iprp.length + ipma.length);
  iprpWithAssociation.set(iprp);
  iprpWithAssociation.set(ipma, iprp.length);
  new DataView(iprpWithAssociation.buffer).setUint32(0, iprpWithAssociation.length, false);
  const meta = new Uint8Array(12 + pitm.length + iprpWithAssociation.length);
  new DataView(meta.buffer).setUint32(0, meta.length, false);
  meta.set(new TextEncoder().encode('meta'), 4);
  meta.set(pitm, 12);
  meta.set(iprpWithAssociation, 12 + pitm.length);

  const out = new Uint8Array(ftyp.length + meta.length);
  out.set(ftyp, 0);
  out.set(meta, ftyp.length);
  return out;
}

afterEach(() => vi.unstubAllGlobals());

describe('Batch 03C: Shared image validation policy', () => {
  it('validates headers and extracts dimensions across supported raster formats', () => {
    expect(inspectRasterHeader(VALID_PNG)).toEqual({ mime: 'image/png', width: 2, height: 2 });
    expect(inspectRasterHeader(SAMPLE_JPEG)).toEqual({ mime: 'image/jpeg', width: 1, height: 1 });
    expect(inspectRasterHeader(buildGif(320, 240, 2))).toEqual({
      mime: 'image/gif',
      width: 320,
      height: 240,
      frames: 2,
      animatedPixels: 2 * 320 * 240,
    });
    expect(inspectRasterHeader(buildWebpLossless(640, 480))).toEqual({
      mime: 'image/webp',
      width: 640,
      height: 480,
    });
    expect(inspectRasterHeader(buildBmp(128, 64))).toEqual({ mime: 'image/bmp', width: 128, height: 64 });
    expect(inspectRasterHeader(buildMinimalAvif(800, 600))).toEqual({
      mime: 'image/avif',
      width: 800,
      height: 600,
    });
    expect(inspectRasterHeader(buildMinimalAvif(800, 600, { width: 20_000, height: 20_000 }))).toEqual({
      mime: 'image/avif', width: 800, height: 600,
    });
    const malformedAvif = buildMinimalAvif(800, 600);
    new DataView(malformedAvif.buffer).setUint32(20, malformedAvif.length + 1, false);
    expect(validateRasterBytes(malformedAvif)).toBeUndefined();
    const unassociatedAvif = buildMinimalAvif(800, 600);
    unassociatedAvif[unassociatedAvif.length - 1] = 0;
    expect(validateRasterBytes(unassociatedAvif)).toBeUndefined();
    const sequenceAvif = buildMinimalAvif(800, 600);
    sequenceAvif.set(new TextEncoder().encode('avis'), 8);
    expect(validateRasterBytes(sequenceAvif)).toBeUndefined();
  });

  it('rejects malformed signatures, header bombs, pixel overflows, and multi-frame bombs', () => {
    // Plain text starting with "BM" must not be detected as BMP
    expect(inspectRasterHeader(new TextEncoder().encode('BM short text without DIB'))).toBeNull();
    // Invalid PNG bit depth / color type
    expect(inspectRasterHeader(buildPngHeader(10, 10, 1, 6))).toBeNull();
    // Zero dimension
    expect(inspectRasterHeader(buildPngHeader(0, 10))).toBeNull();

    // Dimension > 16384 or total pixels > 64 MP
    const widePng = buildPngHeader(20000, 10);
    expect(validateRasterBytes(widePng)).toBeUndefined();
    const mpBombPng = buildPngHeader(10000, 10000); // 100 MP > 64 MP
    expect(validateRasterBytes(mpBombPng)).toBeUndefined();
    expect(embeddedRasterUrl(mpBombPng)).toBeUndefined();

    // High-res image allowed for document images (10000x6000 = 60 MP)
    expect(validateRasterBytes(buildPngHeader(10000, 6000))?.width).toBe(10000);
    // Cover-specific limit (40 MP) rejects 60 MP
    expect(
      validateRasterBytes(buildPngHeader(10000, 6000), {
        maxDimension: COVER_LIMITS.maxDimension,
        maxPixels: COVER_LIMITS.maxPixels,
      }),
    ).toBeUndefined();

    // GIF animated pixel cap (> 256 MP)
    const animBomb = buildGif(4000, 4000, 20); // 320 MP
    expect(validateRasterBytes(animBomb)).toBeUndefined();

    // Safe arithmetic check prevents Infinity / overflow
    expect(validateImageDimensionValues(Number.MAX_SAFE_INTEGER, 2)).toBe(false);
    expect(validateImageDimensionValues(NaN, 10)).toBe(false);

    // data: URL with crafted oversized IHDR is rejected even when magic bytes match
    const oversizedIhdrUrl = `data:image/png;base64,${Buffer.from(mpBombPng).toString('base64')}`;
    expect(rasterDataUrl(oversizedIhdrUrl)).toBeUndefined();
  });

  it('rejects standalone PNG/JPEG header bombs before thumbnail encoding', async () => {
    const giantPng = buildPngHeader(30000, 30000);
    expect(() => parsePngHeader(giantPng)).toThrow(/Invalid PNG image dimensions/i);
    await expect(parseImage(giantPng, { filename: 'bomb.png' })).rejects.toThrow(/dimensions/i);
  });
});

describe('Batch 03C: FB2, MHT, and Kindle embedded image protections', () => {
  it('omits SVG and header-bomb binaries in FB2 and keeps validated rasters without losing prose', async () => {
    const validB64 = Buffer.from(VALID_PNG).toString('base64');
    const bombB64 = Buffer.from(buildPngHeader(12000, 12000)).toString('base64');
    const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');

    const fb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns:l="http://www.w3.org/1999/xlink">
  <description><title-info>
    <book-title>Illustrated Book</book-title>
    <coverpage><image l:href="#svgcover"/></coverpage>
  </title-info></description>
  <body>
    <section>
      <p>Readable opening paragraph.</p>
      <image l:href="#badmime"/>
      <image l:href="#bomb"/>
      <image l:href="#good"/>
    </section>
  </body>
  <binary id="svgcover" content-type="image/svg+xml">${svgB64}</binary>
  <binary id="badmime" content-type="image/jpeg">${validB64}</binary>
  <binary id="bomb" content-type="image/png">${bombB64}</binary>
  <binary id="good" content-type="image/png">${validB64}</binary>
</FictionBook>`;

    const result = await parseFb2(fb2);
    expect(result.coverImage).toBeUndefined();
    expect(result.rawText).toContain('Readable opening paragraph.');
    expect(result.chapters[0].content).toContain(`data:image/png;base64,${validB64}`);
    // Rejected images did not leak into chapter HTML
    expect(result.chapters[0].content).not.toContain(bombB64);
    expect(result.chapters[0].content).not.toContain(svgB64);
  });

  it('validates MHT image MIME/transfer decoding, omits SVG/header-bombs, and preserves fallback covers', async () => {
    const validPngB64 = Buffer.from(VALID_PNG).toString('base64');
    const validJpegB64 = Buffer.from(SAMPLE_JPEG).toString('base64');
    const bombB64 = Buffer.from(buildPngHeader(12000, 12000)).toString('base64');
    const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>').toString('base64');

    const mht = [
      'MIME-Version: 1.0',
      'Content-Type: multipart/related; boundary="b"',
      '',
      '--b',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<html><body><p>MHT Prose</p><img src="cid:svg"><img src="cid:bomb"><img src="cid:ok"></body></html>',
      '--b',
      'Content-Type: image/svg+xml',
      'Content-Transfer-Encoding: base64',
      'Content-ID: <svg>',
      '',
      svgB64,
      '--b',
      'Content-Type: image/png',
      'Content-Transfer-Encoding: base64',
      'Content-ID: <bomb>',
      '',
      bombB64,
      '--b',
      'Content-Type: image/jpeg',
      'Content-Transfer-Encoding: base64',
      'Content-ID: <ok>',
      '',
      validJpegB64,
      '--b',
      'Content-Type: image/png',
      'Content-Transfer-Encoding: base64',
      'Content-ID: <extra>',
      '',
      validPngB64,
      '--b--',
    ].join('\r\n');

    const res = await parseMht(mht);
    expect(res.rawText).toContain('MHT Prose');
    expect(res.coverImage).toBe(`data:image/jpeg;base64,${validJpegB64}`);
    expect(res.chapters[0].content).toContain(`data:image/jpeg;base64,${validJpegB64}`);
    expect(res.chapters[0].content).not.toContain('image/svg+xml');
    expect(res.chapters[0].content).not.toContain(bombB64);
  });

  it('skips oversized or header-bomb Kindle embedded image records safely', () => {
    const html = '<p>Story</p><img recindex="1"><img recindex="2">';
    const bomb = buildPngHeader(20000, 20000);
    const out = inlineKindleImages(html, 10, (idx) => (idx === 10 ? bomb : VALID_PNG));
    expect(out).toContain('Story');
    expect(out).not.toContain(Buffer.from(bomb).toString('base64'));
    expect(out).toContain(`data:image/png;base64,${Buffer.from(VALID_PNG).toString('base64')}`);
  });
});

describe('Batch 03C: SVG containment and persisted cover safety', () => {
  it('sanitizes standalone SVGs, strips active/external payloads, rejects huge dimensions, and keeps safe vectors', () => {
    const safeVector = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g"><stop offset="0%" stop-color="#000"/></linearGradient></defs><path d="M0 0h100v100z" fill="url(#g)"/></svg>';
    expect(sanitizeSvgMarkup(safeVector)).toBeTruthy();

    const unsafeSvg = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>evil()</script><foreignObject><div>x</div></foreignObject><image href="https://evil.test/x.png"/><rect width="10" height="10"/></svg>';
    const cleaned = sanitizeSvgMarkup(unsafeSvg);
    expect(cleaned).toBeDefined();
    expect(cleaned).not.toContain('script');
    expect(cleaned).not.toContain('onload');
    expect(cleaned).not.toContain('foreignObject');
    expect(cleaned).not.toContain('evil.test');

    // Reject oversized viewBox / widthxheight and DTD entity payloads
    expect(sanitizeSvgMarkup('<svg xmlns="http://www.w3.org/2000/svg" width="99999" height="99999"><rect/></svg>')).toBeUndefined();
    expect(sanitizeSvgMarkup('<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg"/>')).toBeUndefined();
  });

  it('sanitizes SVG covers during EPUB cover extraction and EPUB resource loading, and blocks unsafe stored covers', async () => {
    const zip = new JSZip();
    zip.file('META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
    zip.file('OPS/book.opf', '<package version="3.0" xmlns="http://www.idpf.org/2007/opf"><manifest><item id="c" href="cover.svg" media-type="image/svg+xml" properties="cover-image"/></manifest><spine><itemref idref="c"/></spine></package>');
    zip.file('OPS/cover.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 50 50"><script>alert(1)</script><circle cx="25" cy="25" r="20"/></svg>');

    const cover = await extractEpubCover(await openBudgetedZip(await zip.generateAsync({ type: 'arraybuffer' })));
    expect(cover).toMatch(/^data:image\/svg\+xml;base64,/);
    const decodedCover = atob(cover!.split(',')[1]);
    expect(decodedCover).toContain('circle');
    expect(decodedCover).not.toContain('script');

    const unsafeStored = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')}`;
    expect(getStoredBookCover(unsafeStored)).toBeUndefined();
    expect(getStoredBookCover('javascript:alert(1)')).toBeUndefined();
    expect(getStoredBookCover(cover)).toBe(cover);
    expect(getBookCoverSources({ sourceFormat: 'epub', coverImage: unsafeStored })).toEqual(['/covers/epub-default-cover.svg']);

    // Verify EPUB runtime resource loader sanitizes SVGs containing scripts
    const svgBlobUrl = `blob:${location.origin}/dirty-svg`;
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      blob: async () => new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script><rect width="10" height="10"/></svg>'], { type: 'image/svg+xml' }),
    })));
    const resources = createEpubImageResources({
      archive: { urlCache: { '/art.svg': svgBlobUrl }, createUrl: async () => svgBlobUrl },
      spine: { get: () => undefined },
    } as never);
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = '<img src="/art.svg">';
    await resources.prepare({ document: doc });
    const src = doc.querySelector('img')?.getAttribute('src');
    expect(src).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(atob(src!.split(',')[1])).not.toContain('script');
  });

  it('rejects uploaded header-bomb PNGs before calling createImageBitmap', async () => {
    const createBitmapSpy = vi.fn();
    vi.stubGlobal('createImageBitmap', createBitmapSpy);
    const file = new File([buildPngHeader(20000, 20000) as BlobPart], 'huge.png', { type: 'image/png' });
    await expect(prepareCoverFile(file)).rejects.toThrow(/corrupted, oversized, or not a supported/i);
    expect(createBitmapSpy).not.toHaveBeenCalled();
  });
});

describe('Batch 03C: Canvas allocation safety', () => {
  it('handles non-finite inputs, extreme aspect ratios, and rounding bounds safely', () => {
    expect(getPageRasterScale(NaN, 100, 2, 4096, 8_000_000)).toBe(0);
    expect(getPageRasterScale(100, -5, 2, 4096, 8_000_000)).toBe(0);
    expect(computeSafeCanvasSize(Infinity, 100)).toBeNull();
    expect(computeSafeCanvasSize(0, 100)).toBeNull();

    const extreme = computeSafeCanvasSize(10, 500_000, 1200, 1_500_000);
    expect(extreme).not.toBeNull();
    expect(extreme!.height).toBeLessThanOrEqual(1200);
    expect(extreme!.width * extreme!.height).toBeLessThanOrEqual(1_500_000);

    const mockCanvas = { width: 1024, height: 1024 } as HTMLCanvasElement;
    releaseCanvas(mockCanvas);
    expect(mockCanvas.width).toBe(0);
    expect(mockCanvas.height).toBe(0);
  });
});
