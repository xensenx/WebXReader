import { describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import {
  ZIP_LIMITS,
  openBudgetedZip,
  preflightZipCentralDirectory,
  readZipEntryLimited,
} from '../core/parsing/zip-budget';
import {
  extractSevenZipWithBudget,
  validateSevenZipListing,
} from '../core/parsing/sevenzip-budget';
import { removeDirRecursive, walkDirectoryWithStats, type SevenZipFS } from '../core/parsing/sevenzip-common';
import { openLocalEpub } from '../core/parsing/epub-archive';
import { parseDocx } from '../core/parsing/docx-parser';
import { parseFb2 } from '../core/parsing/fb2-parser';
import { parseZip } from '../core/parsing/zip-parser';
import { parseCbz } from '../core/parsing/cbz-parser';
import { parseCb7 } from '../core/parsing/cb7-parser';
import { extractCoverDataUrl } from '../core/parsing/comic-archive';
import { createSyntheticCb7, SAMPLE_JPEG } from './comic-test-helpers';
import { ParserResourceError } from '../core/security/resource-budget';

/** Build a raw stored ZIP binary where header metadata can be customized. */
function buildRawStoredZip(
  entries: Array<{
    name: string;
    data: Uint8Array;
    declaredUncompressedSize?: number;
    versionMadeBy?: number;
    externalAttr?: number;
  }>,
): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const local = new Uint8Array(30 + nameBytes.length + entry.data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint32(18, entry.data.length, true);
    lv.setUint32(22, entry.declaredUncompressedSize ?? entry.data.length, true);
    local.set(nameBytes, 30);
    local.set(entry.data, 30 + nameBytes.length);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, entry.versionMadeBy ?? 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(20, entry.data.length, true);
    cv.setUint32(24, entry.declaredUncompressedSize ?? entry.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(38, entry.externalAttr ?? 0, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.length;
  }

  const cdSize = cdParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + eocd.length);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

const SAMPLE_PNG_BYTES = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  ),
);

describe('archive expansion budgets', () => {
  it('limits actual ZIP entry output while preserving small and 0-byte compressed pages', async () => {
    const zip = new JSZip();
    zip.file('safe/empty.txt', new Uint8Array(0));
    zip.file('safe/cover.png', new Uint8Array([1, 2, 3]));
    const bytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
    const loaded = await openBudgetedZip(bytes);
    expect((await readZipEntryLimited(loaded.file('safe/empty.txt')!)).byteLength).toBe(0);
    expect((await readZipEntryLimited(loaded.file('safe/cover.png')!)).byteLength).toBe(3);
    await expect(readZipEntryLimited(loaded.file('safe/cover.png')!, 2)).rejects.toThrow('expanded byte limit');
  });

  it('rejects excess entries, POSIX symlinks, traversal, control chars, depth, and duplicates in binary preflight before JSZip loads', async () => {
    const loadSpy = vi.spyOn(JSZip, 'loadAsync');
    try {
      const symlinkZip = buildRawStoredZip([
        {
          name: 'link.txt',
          data: new TextEncoder().encode('/etc/passwd'),
          versionMadeBy: (3 << 8) | 20,
          externalAttr: 0o120777 << 16,
        },
      ]);
      await expect(openBudgetedZip(symlinkZip)).rejects.toThrow(/symbolic links/i);

      const dupZip = buildRawStoredZip([
        { name: 'dir/file.txt', data: new Uint8Array([1]) },
        { name: 'dir\\file.txt', data: new Uint8Array([2]) },
      ]);
      await expect(openBudgetedZip(dupZip)).rejects.toThrow(/duplicate entry paths/i);

      const traversalZip = buildRawStoredZip([
        { name: 'safe/../escape.txt', data: new Uint8Array([1]) },
      ]);
      await expect(openBudgetedZip(traversalZip)).rejects.toThrow(/Unsafe archive entry path/i);

      const controlCharZip = buildRawStoredZip([
        { name: 'bad\u0000name.txt', data: new Uint8Array([1]) },
      ]);
      await expect(openBudgetedZip(controlCharZip)).rejects.toThrow(/control character/i);

      const deepPath = `${Array.from({ length: ZIP_LIMITS.depth + 1 }, (_, i) => `d${i}`).join('/')}/a.txt`;
      const deepZip = buildRawStoredZip([{ name: deepPath, data: new Uint8Array([1]) }]);
      await expect(openBudgetedZip(deepZip)).rejects.toThrow(/depth limit/i);

      const manyZip = buildRawStoredZip([
        { name: 'a.txt', data: new Uint8Array([1]) },
        { name: 'b.txt', data: new Uint8Array([2]) },
      ]);
      await expect(openBudgetedZip(manyZip, { maxEntries: 1 })).rejects.toThrow(/entry count limit/i);

      expect(loadSpy).not.toHaveBeenCalled();
    } finally {
      loadSpy.mockRestore();
    }
  });

  it('aborts spoofed headers and meters third-party entry.async and internalStream calls cumulatively', async () => {
    const spoofed = buildRawStoredZip([
      {
        name: 'spoof.bin',
        data: new Uint8Array(64),
        declaredUncompressedSize: 4,
      },
    ]);
    const spoofedZip = await openBudgetedZip(spoofed);
    await expect(readZipEntryLimited(spoofedZip.file('spoof.bin')!)).rejects.toThrow(
      /declared size|size mismatch/i,
    );

    const zip = new JSZip();
    zip.file('a.bin', new Uint8Array(60));
    const loaded = await openBudgetedZip(await zip.generateAsync({ type: 'arraybuffer' }), {
      totalBytes: 100,
    });
    const ab = await loaded.file('a.bin')!.async('arraybuffer');
    expect(ab.byteLength).toBe(60);
    await expect(loaded.file('a.bin')!.async('uint8array')).rejects.toThrow(ParserResourceError);

    const bomb = new JSZip();
    bomb.file('big.bin', new Uint8Array(200 * 1024).fill(0x41));
    const bombBuf = await bomb.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
    await expect(openBudgetedZip(bombBuf, { maxEntryBytes: 32 * 1024 })).rejects.toThrow(/expanded byte limit/i);
    const bombLoaded = await openBudgetedZip(bombBuf);
    await expect(readZipEntryLimited(bombLoaded.file('big.bin')!, 32 * 1024)).rejects.toThrow(/expanded byte limit/i);
  });

  it('closes unbudgeted extraction bypasses in EPUB and DOCX parsers', async () => {
    const loadSpy = vi.spyOn(JSZip, 'loadAsync');
    try {
      const epubBook = openLocalEpub(new ArrayBuffer(12));
      await expect(epubBook.ready).rejects.toThrow(/central directory|zip/i);
      epubBook.destroy();

      const docx = new JSZip();
      docx.file(
        '[Content_Types].xml',
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      );
      docx.file(
        'word/document.xml',
        '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>',
      );
      const docxBytes = await docx.generateAsync({ type: 'arraybuffer' });
      const callsBefore = loadSpy.mock.calls.length;
      const parsed = await parseDocx(docxBytes);
      expect(parsed.rawText).toContain('Hello');
      // Only openBudgetedZip loaded the ZIP; mammoth used { file } without invoking JSZip.loadAsync.
      expect(loadSpy.mock.calls.length - callsBefore).toBe(1);

      await expect(parseDocx(docxBytes, { budgetOptions: { totalBytes: 10 } })).rejects.toThrow(
        ParserResourceError,
      );
    } finally {
      loadSpy.mockRestore();
    }
  });

  it('validates 7-Zip listings strictly against symlinks, special entries, ambiguous lines, and size limits', () => {
    const oversized = ['----------', 'Path = page.png', 'Size = 60000000', 'Folder = -', ''];
    expect(() => validateSevenZipListing(oversized)).toThrow('expanded size limit');

    const symlinkAttr = [
      '----------',
      'Path = link.jpg',
      'Size = 12',
      'Attributes = A lrwxrwxrwx',
      '',
    ];
    expect(() => validateSevenZipListing(symlinkAttr)).toThrow(/symbolic links/i);

    const dosReparse = ['----------', 'Path = junction', 'Size = 0', 'Attributes = D L', ''];
    expect(() => validateSevenZipListing(dosReparse)).toThrow(/symbolic links/i);

    const specialDevice = [
      '----------',
      'Path = devnode',
      'Size = 0',
      'Attributes = crw-rw-rw-',
      '',
    ];
    expect(() => validateSevenZipListing(specialDevice)).toThrow(/special file/i);

    const duplicateKey = [
      '----------',
      'Path = book/ch1.txt',
      'Path = evil.txt',
      'Size = 5',
      '',
    ];
    expect(() => validateSevenZipListing(duplicateKey)).toThrow(/Ambiguous 7-Zip listing/i);

    const rarValid = [
      '--',
      'Path = /in.rar',
      'Type = Rar',
      '',
      '----------',
      'Path = café/01.jpg',
      'Folder = -',
      'Size = 4',
      'Attributes = A',
      'Volume Index = ',
      '',
    ];
    expect(validateSevenZipListing(rarValid)).toEqual([
      { path: 'café/01.jpg', size: 4, isDirectory: false },
    ]);
  });

  it('prevents MEMFS symlink following and directory cycles during walk and cleanup, and restores hooks', () => {
    const unlinked: string[] = [];
    const rmdirs: string[] = [];
    let statCalledOnLink = false;

    const mockFs: SevenZipFS = {
      readdir: (p) => (p === '/out' ? ['.', '..', 'sub', 'sym'] : p === '/out/sub' ? ['.', '..', 'loop'] : []),
      lstat: (p) => {
        if (p === '/out') return { mode: 0o040755, size: 0, dev: 1, ino: 1 };
        if (p === '/out/sub') return { mode: 0o040755, size: 0, dev: 1, ino: 2 };
        if (p === '/out/sym') return { mode: 0o120777, size: 10, dev: 1, ino: 3 };
        if (p === '/out/sub/loop') return { mode: 0o040755, size: 0, dev: 1, ino: 1 }; // cycle back to /out
        throw new Error('ENOENT');
      },
      stat: (p) => {
        if (p === '/out/sym') statCalledOnLink = true;
        return mockFs.lstat!(p);
      },
      isDir: (m) => (m & 0o170000) === 0o040000,
      isFile: (m) => (m & 0o170000) === 0o100000,
      isLink: (m) => (m & 0o170000) === 0o120000,
      unlink: (p) => unlinked.push(p),
      rmdir: (p) => rmdirs.push(p),
      analyzePath: () => ({ exists: true }),
    };

    expect(() => walkDirectoryWithStats(mockFs, '/out')).toThrow(/symbolic link|cycle/i);
    expect(statCalledOnLink).toBe(false);

    removeDirRecursive(mockFs, '/out');
    expect(unlinked).toContain('/out/sym');
    expect(rmdirs).toContain('/out/sub');
    expect(statCalledOnLink).toBe(false);

    const origWrite = () => 0;
    const origSymlink = () => 0;
    const mockModule = {
      FS: {
        ...mockFs,
        write: origWrite,
        symlink: origSymlink,
      },
      callMain: () => {
        (mockModule.FS as { symlink: () => unknown }).symlink();
        return 0;
      },
    };
    expect(() => extractSevenZipWithBudget(mockModule as never, '/out', ['x'])).toThrow(/symbolic link/i);
    expect(mockModule.FS.write).toBe(origWrite);
    expect(mockModule.FS.symlink).toBe(origSymlink);
  });

  it('enforces coverBytes (5 MiB) before decoding and falls back to smaller candidates across ZIP/CBZ/CB7/FB2', async () => {
    const oversized = new Uint8Array(ZIP_LIMITS.coverBytes + 1024);
    expect(await extractCoverDataUrl(oversized, 'image/png')).toBeUndefined();

    const oversizedPayloadZip = await createSyntheticCb7([
      { name: '01_huge.jpg', content: Buffer.alloc(ZIP_LIMITS.coverBytes + 64, 0xff) },
      { name: '02_small.jpg', content: SAMPLE_JPEG },
    ]);
    const cb7 = await parseCb7(oversizedPayloadZip);
    expect(cb7.coverImage).toContain('data:image/');

    const oversizedStored = buildRawStoredZip([
      { name: 'cover.png', data: new Uint8Array(ZIP_LIMITS.coverBytes + 1024).fill(0x41) },
      { name: 'page.png', data: SAMPLE_PNG_BYTES },
    ]);
    expect(preflightZipCentralDirectory(oversizedStored).entryCount).toBe(2);
    const parsedZip = await parseZip(oversizedStored, { filename: 'fallback.zip' });
    expect(parsedZip.coverImage).toContain('data:image/png;base64,');

    const cbzWithOversizedFirst = buildRawStoredZip([
      { name: '01.png', data: new Uint8Array(ZIP_LIMITS.coverBytes + 1024).fill(0x41) },
      { name: '02.png', data: SAMPLE_PNG_BYTES },
    ]);
    const parsedCbz = await parseCbz(cbzWithOversizedFirst.buffer as ArrayBuffer);
    expect(parsedCbz.coverImage).toContain(Buffer.from(SAMPLE_PNG_BYTES).toString('base64'));

    const hugeBase64 = 'A'.repeat(Math.ceil(ZIP_LIMITS.coverBytes / 3) * 4 + 8);
    const fb2 = `<?xml version="1.0"?><FictionBook xmlns:l="http://www.w3.org/1999/xlink"><description><title-info><book-title>Big Cover</book-title><coverpage><image l:href="#c"/></coverpage></title-info></description><body><section><p>Hi</p></section></body><binary id="c" content-type="image/jpeg">${hugeBase64}</binary></FictionBook>`;
    const fb2Result = await parseFb2(fb2);
    expect(fb2Result.coverImage).toBeUndefined();
  });

  it('stops nested FB2 ZIP expansion at two levels', async () => {
    let payload: Uint8Array = new TextEncoder().encode('<FictionBook><body><section><p>text</p></section></body></FictionBook>');
    for (let level = 0; level < 3; level++) {
      const zip = new JSZip();
      zip.file('story.fb2', payload);
      payload = await zip.generateAsync({ type: 'uint8array' });
    }
    await expect(parseFb2(payload.buffer as ArrayBuffer)).rejects.toThrow('nesting limit');
  });
});
