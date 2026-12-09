import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addBook,
  clearDatabase,
  clearSettings,
  exportBackup,
  exportBackupStream,
  getBook,
  getBookContent,
  getBookSettings,
  getProgress,
  getSettings,
  listAnnotations,
  listBooks,
  listBookmarks,
  listProgress,
  listSeries,
  restoreBackup,
  saveAnnotation,
  saveBookContent,
  saveBookmark,
  saveProgress,
  saveSeries,
  saveSettings,
} from '../core/storage/database';
import { BACKUP_LIMITS, assertBackupJsonSize } from '../core/storage/backup-validation';
import { restoreLibraryBackup } from '../features/export/backup-service';
import { DEFAULT_SETTINGS, type BackupData, type Book, type Chapter } from '../types/book';

const VALID_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const VALID_SVG_DATA_URL =
  `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>')}`;

const MALICIOUS_SVG_DATA_URL =
  `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script><rect width="10" height="10"/></svg>')}`;

function createBook(overrides: Partial<Book> = {}): Book {
  return {
    id: 'book-1',
    title: 'Backup Validation Book',
    author: 'Test Author',
    description: 'Clean synopsis',
    language: 'en',
    publisher: 'Local Press',
    publicationDate: '2026-01-01',
    identifiers: { isbn: '978-0-00-000000-1' },
    sourceFormat: 'epub',
    originalFilename: 'sample.epub',
    fileSize: 512,
    contentHash: 'hash-book-1',
    importedAt: 1000,
    updatedAt: 2000,
    userTags: ['fiction', 'classic'],
    userRating: 5,
    favorite: true,
    archived: false,
    readingStatus: 'reading',
    lastOpenedAt: 3000,
    tableOfContents: [
      { id: 'toc-1', title: 'Chapter 1', href: 'OEBPS/ch1.xhtml#p1', level: 0, order: 0 },
    ],
    totalChapters: 1,
    ...overrides,
  };
}

function createValidEnvelope(overrides: Partial<BackupData> = {}): BackupData {
  return {
    version: 2,
    exportedAt: 1_700_000_000_000,
    appVersion: '1.0.0',
    books: [],
    progress: [],
    bookmarks: [],
    annotations: [],
    settings: { ...DEFAULT_SETTINGS },
    bookSettings: [],
    contents: [],
    series: [],
    ...overrides,
  };
}

function createNestedChapters(depth: number): Chapter[] {
  let leaf: Chapter = { id: `ch-${depth}`, title: `Level ${depth}`, level: depth, order: 0 };
  for (let current = depth - 1; current >= 0; current--) {
    leaf = {
      id: `ch-${current}`,
      title: `Level ${current}`,
      level: current,
      order: 0,
      children: [leaf],
    };
  }
  return [leaf];
}

describe('Backup Validation & Remediation (WXR-2026-09)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await clearDatabase();
    await clearSettings();
  });

  it('counts serialized UTF-8 bytes including JSON escapes', () => {
    const json = JSON.stringify({ title: '雪', note: '\n' });
    const bytes = new TextEncoder().encode(json).byteLength;
    expect(() => assertBackupJsonSize(json, bytes)).not.toThrow();
    expect(() => assertBackupJsonSize(json, bytes - 1)).toThrow(/JSON limit/);
  });

  it('rejects malformed envelopes and unsupported or future backup versions', async () => {
    await expect(restoreBackup(null as unknown as BackupData)).rejects.toThrow('Invalid or unsupported backup format');
    await expect(restoreBackup([] as unknown as BackupData)).rejects.toThrow('Invalid or unsupported backup format');
    await expect(restoreBackup(createValidEnvelope({ version: 0 }))).rejects.toThrow('Invalid or unsupported backup format');
    await expect(restoreBackup(createValidEnvelope({ version: 3 }))).rejects.toThrow('Invalid or unsupported backup format');
    await expect(
      restoreBackup(createValidEnvelope({ exportedAt: Number.NaN })),
    ).rejects.toThrow('Invalid or unsupported backup format');
    await expect(
      restoreBackup({ ...createValidEnvelope(), books: 'not-an-array' } as unknown as BackupData),
    ).rejects.toThrow('Invalid or unsupported backup format');
    await expect(
      restoreBackup({ ...createValidEnvelope(), settings: 'invalid-settings' } as unknown as BackupData),
    ).rejects.toThrow('Invalid or unsupported backup format');
  });

  it('supports backward-compatible v1 backups without contents array', async () => {
    const v1Book = createBook({ id: 'v1-book', sourceFormat: 'txt', contentHash: 'hash-v1', tableOfContents: [] });
    const v1Backup = {
      version: 1,
      exportedAt: 1_700_000_000_000,
      appVersion: '0.9.0',
      books: [v1Book],
      progress: [],
      bookmarks: [],
      annotations: [],
      settings: { ...DEFAULT_SETTINGS, theme: 'light' as unknown as BackupData['settings']['theme'] },
      bookSettings: [],
    } as unknown as BackupData;

    const result = await restoreBackup(v1Backup);
    expect(result.booksRestored).toBe(1);
    expect(result.errors).toContain('Backup does not contain content for "Backup Validation Book"');
    expect((await getBook('v1-book'))?.sourceFormat).toBe('txt');
    // Legacy 'light' theme migrates safely to 'dark'.
    expect((await getSettings())?.theme).toBe('dark');
  });

  it('round-trips a full v2 library through JSON stream export and file restore', async () => {
    const book = createBook({ coverImage: VALID_PNG_DATA_URL });
    await addBook(book);
    await saveBookContent({
      bookId: book.id,
      format: 'epub',
      originalFile: new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer,
      chapters: [
        { id: 'c1', title: 'One', content: '<p>Hello world</p>', href: 'Text/ch1.xhtml', level: 0, order: 0 },
      ],
    });
    await saveProgress({
      bookId: book.id,
      chapterId: 'c1',
      chapterProgress: 0.4,
      overallProgress: 0.4,
      scrollPosition: 120,
      pageIndex: 0,
      readingMode: 'paginated',
      epubCfi: 'epubcfi(/6/2!/4/2/1:0)',
      lastUpdatedAt: 5000,
    });
    await saveBookmark({
      id: 'bm-1',
      bookId: book.id,
      chapterId: 'c1',
      position: 0.25,
      epubCfi: 'epubcfi(/6/2!/4/2/1:10)',
      selectedText: 'Important quote & <note>',
      label: 'Key scene',
      createdAt: 5100,
    });
    await saveAnnotation({
      id: 'ann-1',
      bookId: book.id,
      chapterId: 'c1',
      startOffset: 0,
      endOffset: 5,
      selectedText: 'Hello',
      note: 'Preserve plain-text punctuation: a < b & c > d',
      highlightColor: 'blue',
      contextBefore: '',
      contextAfter: ' world',
      createdAt: 5200,
      updatedAt: 5200,
    });
    await saveSeries({
      id: 'series-1',
      title: 'Test Series',
      bookIds: [book.id],
      coverImage: VALID_PNG_DATA_URL,
    });
    await saveSettings({ ...DEFAULT_SETTINGS, theme: 'sepia', libraryName: 'Clean Archive' });

    const exported = await exportBackup();
    expect(exported.version).toBe(2);
    expect(exported.books).toHaveLength(1);
    const streamJson = await new Response(await exportBackupStream()).text();
    await clearDatabase();
    await clearSettings();

    const file = new File([streamJson], 'roundtrip.json', { type: 'application/json' });
    const restored = await restoreLibraryBackup(file);

    expect(restored.booksRestored).toBe(1);
    const restoredBook = await getBook(book.id);
    expect(restoredBook?.coverImage).toBe(VALID_PNG_DATA_URL);
    expect(restoredBook?.tableOfContents[0].href).toBe('OEBPS/ch1.xhtml#p1');
    expect((await getBookContent(book.id))?.chapters?.[0].content).toContain('<p>Hello world</p>');
    expect((await getProgress(book.id))?.epubCfi).toBe('epubcfi(/6/2!/4/2/1:0)');
    expect((await listBookmarks(book.id))[0].selectedText).toBe('Important quote & <note>');
    expect((await listAnnotations(book.id))[0].note).toBe('Preserve plain-text punctuation: a < b & c > d');
    expect((await listSeries())[0].coverImage).toBe(VALID_PNG_DATA_URL);
    expect((await getSettings())?.theme).toBe('sepia');
  });

  it('prevents prototype pollution and strips arbitrary extra properties from restored records', async () => {
    const rawJson = JSON.stringify({
      version: 2,
      exportedAt: 1_700_000_000_000,
      extraTopLevel: 'malicious',
      __proto__: { pollutedEnvelope: true },
      books: [
        {
          id: 'safe-id',
          title: 'Safe Title',
          sourceFormat: 'txt',
          contentHash: 'safe-hash',
          identifiers: {
            isbn: '1234',
            __proto__: 'evil',
            constructor: 'evil',
          },
          evilProperty: 'should-be-stripped',
          __proto__: { pollutedBook: true },
        },
      ],
      contents: [
        {
          bookId: 'safe-id',
          format: 'txt',
          rawText: 'Plain text body',
          extraContentProp: true,
        },
      ],
      progress: [
        {
          bookId: 'safe-id',
          chapterId: 'ch-1',
          chapterProgress: 0.5,
          overallProgress: 0.5,
          scrollPosition: 0,
          pageIndex: 0,
          readingMode: 'scroll',
          lastUpdatedAt: 1000,
          unexpectedProgressProp: 'nope',
        },
      ],
      bookmarks: [
        {
          id: 'bm-safe',
          bookId: 'safe-id',
          chapterId: 'ch-1',
          position: 0.1,
          selectedText: 'quote',
          label: 'bm',
          createdAt: 1000,
          unexpectedBookmarkProp: 'nope',
        },
      ],
      annotations: [
        {
          id: 'ann-safe',
          bookId: 'safe-id',
          chapterId: 'ch-1',
          startOffset: 1,
          endOffset: 5,
          selectedText: 'quot',
          note: 'my note',
          highlightColor: 'green',
          contextBefore: '',
          contextAfter: '',
          createdAt: 1000,
          updatedAt: 1000,
          unexpectedAnnotationProp: 'nope',
        },
      ],
      bookSettings: [
        {
          bookId: 'safe-id',
          fontSize: 20,
          updatedAt: 1000,
          unexpectedBookSetting: 'nope',
        },
      ],
      settings: {
        theme: 'dark',
        unexpectedGlobalSetting: 'nope',
        formatSettings: {
          txt: { fontSize: 19, injectedFormatProp: 'nope' },
          bogusFormat: { fontSize: 20 },
          __proto__: { fontSize: 20 },
        },
      },
    });

    const file = new File([rawJson], 'polluted.json', { type: 'application/json' });
    const result = await restoreLibraryBackup(file);
    expect(result.booksRestored).toBe(1);
    expect(({} as Record<string, unknown>).pollutedEnvelope).toBeUndefined();
    expect(({} as Record<string, unknown>).pollutedBook).toBeUndefined();

    const book = (await getBook('safe-id'))!;
    expect(Object.hasOwn(book, 'evilProperty')).toBe(false);
    expect(Object.hasOwn(book.identifiers, '__proto__')).toBe(false);
    expect(Object.hasOwn(book.identifiers, 'constructor')).toBe(false);
    expect(book.identifiers.isbn).toBe('1234');

    const prog = (await getProgress('safe-id'))!;
    expect(Object.hasOwn(prog, 'unexpectedProgressProp')).toBe(false);

    const bm = (await listBookmarks('safe-id'))[0];
    expect(Object.hasOwn(bm, 'unexpectedBookmarkProp')).toBe(false);

    const ann = (await listAnnotations('safe-id'))[0];
    expect(Object.hasOwn(ann, 'unexpectedAnnotationProp')).toBe(false);

    const bs = (await getBookSettings('safe-id'))!;
    expect(Object.hasOwn(bs, 'unexpectedBookSetting')).toBe(false);

    const settings = (await getSettings())!;
    expect(Object.hasOwn(settings, 'unexpectedGlobalSetting')).toBe(false);
    expect(Object.hasOwn(settings.formatSettings ?? {}, 'bogusFormat')).toBe(false);
    expect(Object.hasOwn(settings.formatSettings ?? {}, '__proto__')).toBe(false);
    expect(Object.hasOwn(settings.formatSettings?.txt ?? {}, 'injectedFormatProp')).toBe(false);
  });

  it('skips books with invalid sourceFormat and drops their orphaned child records', async () => {
    const result = await restoreBackup(createValidEnvelope({
      books: [
        createBook({
          id: 'bad-format-book',
          sourceFormat: 'exe' as unknown as Book['sourceFormat'],
          contentHash: 'hash-bad',
        }),
      ],
      contents: [
        { bookId: 'bad-format-book', format: 'txt', rawText: 'ignored' },
      ],
      progress: [
        {
          bookId: 'bad-format-book',
          chapterId: 'c1',
          chapterProgress: 0.5,
          overallProgress: 0.5,
          scrollPosition: 0,
          pageIndex: 0,
          readingMode: 'scroll',
          lastUpdatedAt: 1,
        },
      ],
      bookmarks: [
        {
          id: 'orphan-bm',
          bookId: 'bad-format-book',
          chapterId: 'c1',
          position: 0,
          selectedText: 'orphan',
          label: 'orphan',
          createdAt: 1,
        },
      ],
      annotations: [
        {
          id: 'orphan-ann',
          bookId: 'bad-format-book',
          chapterId: 'c1',
          startOffset: 0,
          endOffset: 1,
          selectedText: 'o',
          note: 'orphan',
          highlightColor: 'yellow',
          contextBefore: '',
          contextAfter: '',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }));

    expect(result.booksRestored).toBe(0);
    expect(result.errors).toContain('Skipped an invalid book record');
    expect(await listBooks()).toHaveLength(0);
    expect(await listProgress()).toHaveLength(0);
    expect(await listBookmarks('bad-format-book')).toHaveLength(0);
    expect(await listAnnotations('bad-format-book')).toHaveLength(0);
    expect(await getBookContent('bad-format-book')).toBeUndefined();
  });

  it('strips unsafe cover references, sanitizes legacy SVG covers and preserves clean ones', async () => {
    const result = await restoreBackup(createValidEnvelope({
      books: [
        createBook({
          id: 'remote-cover',
          contentHash: 'h1',
          coverImage: 'https://tracker.example/pixel.png',
          originalCoverImage: 'blob:https://other.example/abc-123',
        }),
        createBook({
          id: 'bad-svg-cover',
          contentHash: 'h2',
          coverImage: MALICIOUS_SVG_DATA_URL,
          originalCoverImage: 'data:image/png;base64,aGVsbG8=', // invalid PNG header
        }),
        createBook({
          id: 'clean-svg-cover',
          contentHash: 'h3',
          coverImage: VALID_SVG_DATA_URL,
          originalCoverImage: null,
        }),
      ],
      series: [
        {
          id: 'series-unsafe-cover',
          title: 'Safe Series Title',
          bookIds: ['clean-svg-cover'],
          coverImage: 'data:image/webp;base64,a"><script>alert(1)</script>',
        },
      ],
    }));

    expect(result.booksRestored).toBe(3);
    expect(result.invalidOptionalMetadata).toBeGreaterThan(0);
    expect((await getBook('remote-cover'))?.coverImage).toBeUndefined();
    expect((await getBook('remote-cover'))?.originalCoverImage).toBeUndefined();
    // Legacy SVGs are restored as their sanitized copy, without active content.
    const sanitizedSvg = (await getBook('bad-svg-cover'))?.coverImage;
    expect(sanitizedSvg).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(atob(sanitizedSvg!.split(',')[1])).not.toMatch(/script|onload/i);
    expect(atob(sanitizedSvg!.split(',')[1])).toContain('rect');
    expect((await getBook('bad-svg-cover'))?.originalCoverImage).toBeUndefined();
    expect((await getBook('clean-svg-cover'))?.coverImage).toBe(VALID_SVG_DATA_URL);
    expect((await getBook('clean-svg-cover'))?.originalCoverImage).toBeNull();
    expect((await listSeries())[0].coverImage).toBeUndefined();
  });

  it('rejects excessively nested TOC structures and strips unsafe chapter hrefs', async () => {
    const deepToc = createNestedChapters(BACKUP_LIMITS.maxTocDepth + 1);
    await expect(
      restoreBackup(createValidEnvelope({
        books: [createBook({ id: 'deep-toc-book', tableOfContents: deepToc })],
      })),
    ).rejects.toThrow(/maximum nesting depth/i);
    expect(await listBooks()).toHaveLength(0);

    await expect(
      restoreBackup(createValidEnvelope({
        books: [createBook({ id: 'deep-content-book' })],
        contents: [{ bookId: 'deep-content-book', format: 'epub', chapters: deepToc }],
      })),
    ).rejects.toThrow(/maximum nesting depth/i);

    // Unsafe javascript:/https: chapter hrefs are stripped while internal hrefs survive cleanly.
    await restoreBackup(createValidEnvelope({
      books: [
        createBook({
          id: 'href-book',
          tableOfContents: [
            { id: 'safe', title: 'Safe', href: 'OEBPS/ch1.xhtml#frag', level: 0, order: 0 },
            { id: 'js', title: 'JS', href: 'javascript:alert(1)', level: 0, order: 1 },
            { id: 'ext', title: 'Ext', href: 'https://evil.example/steal', level: 0, order: 2 },
          ],
        }),
      ],
      contents: [
        {
          bookId: 'href-book',
          format: 'epub',
          chapters: [
            { id: 'c-safe', title: 'Safe', href: '#p1', content: '<p>Hi</p>', level: 0, order: 0 },
            { id: 'c-bad', title: 'Bad', href: 'javascript:alert(2)', content: '<p>Ok</p>', level: 0, order: 1 },
          ],
        },
      ],
    }));

    const restoredBook = await getBook('href-book');
    expect(restoredBook?.tableOfContents.map((c) => c.href)).toEqual(['OEBPS/ch1.xhtml#frag', undefined, undefined]);
    const restoredContent = await getBookContent('href-book');
    expect(restoredContent?.chapters?.map((c) => c.href)).toEqual(['#p1', undefined]);
  });

  it('sanitizes enums, out-of-range progress/typography, duplicate IDs, and malformed child records', async () => {
    const result = await restoreBackup(createValidEnvelope({
      books: [
        createBook({ id: 'dup-book', title: 'First Copy', contentHash: 'h-dup-1', userRating: 99 }),
        createBook({ id: 'dup-book', title: 'Second Copy', contentHash: 'h-dup-2' }),
      ],
      progress: [
        {
          bookId: 'dup-book',
          chapterId: 'c1',
          chapterProgress: 2.5,
          overallProgress: -0.4,
          scrollPosition: -10,
          pageIndex: 3,
          readingMode: 'xss-mode' as unknown as 'scroll',
          epubCfi: 'epubcfi(/6/2)\x00<script>',
          lastUpdatedAt: 1200,
        },
        {
          bookId: 'dup-book',
          chapterId: 'c2',
          chapterProgress: Number.NaN,
          overallProgress: 0.9,
          scrollPosition: 0,
          pageIndex: 0,
          readingMode: 'scroll',
          lastUpdatedAt: 1300,
        },
      ],
      bookmarks: [
        {
          id: 'same-bm',
          bookId: 'dup-book',
          chapterId: 'c1',
          position: 0.2,
          selectedText: 'first',
          label: 'first',
          createdAt: 100,
        },
        {
          id: 'same-bm',
          bookId: 'dup-book',
          chapterId: 'c1',
          position: 0.9,
          selectedText: 'second',
          label: 'second',
          createdAt: 200,
        },
      ],
      annotations: [
        {
          id: 'bad-offsets',
          bookId: 'dup-book',
          chapterId: 'c1',
          startOffset: 10,
          endOffset: 4,
          selectedText: 'x',
          note: 'invalid',
          highlightColor: 'yellow',
          contextBefore: '',
          contextAfter: '',
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'good-ann',
          bookId: 'dup-book',
          chapterId: 'c1',
          startOffset: 1,
          endOffset: 6,
          selectedText: 'valid',
          note: 'kept',
          highlightColor: 'neon' as unknown as 'yellow',
          contextBefore: '',
          contextAfter: '',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      settings: {
        ...DEFAULT_SETTINGS,
        theme: 'invalid-theme' as unknown as BackupData['settings']['theme'],
        libraryLayout: 'table' as unknown as BackupData['settings']['libraryLayout'],
        librarySortField: 'evil' as unknown as BackupData['settings']['librarySortField'],
        fontSize: 999,
      },
    }));

    expect(result.booksRestored).toBe(1);
    expect(result.duplicateBooks).toBe(1);
    expect(result.conflictingRecords).toBe(1);
    const restoredBook = await getBook('dup-book');
    expect(restoredBook?.title).toBe('First Copy');
    expect(restoredBook?.userRating).toBeNull();

    const progress = await getProgress('dup-book');
    expect(progress?.chapterProgress).toBe(1);
    expect(progress?.overallProgress).toBe(0);
    expect(progress?.scrollPosition).toBe(0);
    expect(progress?.readingMode).toBe('scroll');
    expect(progress?.epubCfi).toBeUndefined();

    const bookmarks = await listBookmarks('dup-book');
    expect(bookmarks).toHaveLength(1);
    expect(bookmarks[0].label).toBe('first');

    const annotations = await listAnnotations('dup-book');
    expect(annotations).toHaveLength(1);
    expect(annotations[0].id).toBe('good-ann');
    expect(annotations[0].highlightColor).toBe('yellow');

    const settings = await getSettings();
    expect(settings?.theme).toBe(DEFAULT_SETTINGS.theme);
    expect(settings?.libraryLayout).toBe(DEFAULT_SETTINGS.libraryLayout);
    expect(settings?.librarySortField).toBe(DEFAULT_SETTINGS.librarySortField);
    expect(settings?.fontSize).toBe(DEFAULT_SETTINGS.fontSize);
  });

  it('rejects malformed base64 binary payloads cleanly before touching existing database state', async () => {
    await addBook(createBook({ id: 'existing-book', contentHash: 'hash-existing' }));
    await saveSettings({ ...DEFAULT_SETTINGS, libraryName: 'Untouched Library' });

    await expect(
      restoreBackup(createValidEnvelope({
        books: [createBook({ id: 'new-book', contentHash: 'hash-new' })],
        contents: [
          {
            bookId: 'new-book',
            format: 'epub',
            originalFileBase64: 'not!valid!base64',
          },
        ],
        settings: { ...DEFAULT_SETTINGS, libraryName: 'Overwritten Name' },
      })),
    ).rejects.toThrow('Invalid content payload for book "new-book"');

    const books = await listBooks();
    expect(books.map((b) => b.id)).toEqual(['existing-book']);
    expect((await getSettings())?.libraryName).toBe('Untouched Library');
  });

  it('preserves existing globally keyed notes when incoming identifiers collide', async () => {
    await addBook(createBook({ id: 'local', contentHash: 'local-hash' }));
    const localBookmark = {
      id: 'shared-bookmark', bookId: 'local', chapterId: 'one', position: 0.2,
      selectedText: 'local quote', label: 'local', createdAt: 1,
    };
    const localAnnotation = {
      id: 'shared-annotation', bookId: 'local', chapterId: 'one', startOffset: 0,
      endOffset: 4, selectedText: 'local', note: 'keep me', highlightColor: 'yellow' as const,
      contextBefore: '', contextAfter: '', createdAt: 1, updatedAt: 1,
    };
    await saveBookmark(localBookmark);
    await saveAnnotation(localAnnotation);
    const result = await restoreBackup(createValidEnvelope({
      books: [createBook({ id: 'incoming', contentHash: 'incoming-hash' })],
      contents: [{ bookId: 'incoming', format: 'epub', originalFileBase64: 'UEsDBA==' }],
      bookmarks: [{ ...localBookmark, bookId: 'incoming', label: 'incoming' }],
      annotations: [{ ...localAnnotation, bookId: 'incoming', note: 'incoming' }],
    }));
    expect(result.booksRestored).toBe(1);
    expect(result.conflictingRecords).toBe(2);
    expect(result.bookmarksRestored).toBe(0);
    expect(result.annotationsRestored).toBe(0);
    expect(await listBookmarks('local')).toEqual([localBookmark]);
    expect(await listAnnotations('local')).toEqual([localAnnotation]);
    expect(await listBookmarks('incoming')).toEqual([]);
    expect(await listAnnotations('incoming')).toEqual([]);
  });

  it('reports a contentless version 2 book as metadata only', async () => {
    const result = await restoreBackup(createValidEnvelope({
      books: [createBook({ id: 'metadata', contentHash: 'metadata-hash' })],
      contents: [],
    }));
    expect(result.booksRestored).toBe(1);
    expect(result.missingContent).toBe(1);
    expect(result.errors).toContain('Backup does not contain content for "Backup Validation Book"');
    expect(await getBook('metadata')).toBeDefined();
    expect(await getBookContent('metadata')).toBeUndefined();
  });

  it('reports partial success when preferences cannot be persisted after the library commits', async () => {
    const request = indexedDB.open('webxreader', 3);
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const prototype = Object.getPrototypeOf(db) as IDBDatabase;
    const originalTransaction = prototype.transaction;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    vi.spyOn(prototype, 'transaction').mockImplementation(function (this: IDBDatabase, storeNames, mode, options) {
      if (storeNames === 'settings' && mode === 'readwrite') throw new Error('quota');
      return originalTransaction.call(this, storeNames, mode, options);
    });
    try {
      const result = await restoreBackup(createValidEnvelope({
        books: [createBook({ id: 'committed', contentHash: 'committed-hash' })],
        contents: [{ bookId: 'committed', format: 'epub', originalFileBase64: 'UEsDBA==' }],
      }));
      expect(result.booksRestored).toBe(1);
      expect(result.preferencesFailed).toBe(true);
      expect(await getBook('committed')).toBeDefined();
    } finally {
      db.close();
    }
  });

  it('rolls back cleanly on library limit failure without mutating existing books or settings, then allows a smaller restore', async () => {
    await addBook(createBook({ id: 'seed-book', contentHash: 'hash-seed', fileSize: 500 }));
    await saveSettings({ ...DEFAULT_SETTINGS, librarySizeLimitBytes: 1000, libraryName: 'Initial Name' });

    await expect(
      restoreBackup(createValidEnvelope({
        books: [createBook({ id: 'too-big', contentHash: 'hash-big', fileSize: 600 })],
        settings: { ...DEFAULT_SETTINGS, librarySizeLimitBytes: 1000, libraryName: 'Should Not Commit' },
      })),
    ).rejects.toThrow('library limit');

    expect((await listBooks()).map((b) => b.id)).toEqual(['seed-book']);
    expect((await getSettings())?.libraryName).toBe('Initial Name');

    // Recovery with a compliant backup succeeds cleanly.
    const ok = await restoreBackup(createValidEnvelope({
      books: [createBook({ id: 'fits-book', contentHash: 'hash-fits', fileSize: 400 })],
      settings: { ...DEFAULT_SETTINGS, librarySizeLimitBytes: 1000, libraryName: 'Committed Name' },
    }));
    expect(ok.booksRestored).toBe(1);
    expect((await listBooks()).map((b) => b.id).sort()).toEqual(['fits-book', 'seed-book']);
    expect((await getSettings())?.libraryName).toBe('Committed Name');
  });
});
