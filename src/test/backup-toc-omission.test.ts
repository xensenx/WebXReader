import { beforeEach, describe, expect, it } from 'vitest';
import {
  addBook,
  clearDatabase,
  exportBackup,
  exportBackupStream,
  getBook,
  getBookContent,
  getProgress,
  restoreBackup,
  saveBookContent,
  saveProgress,
  type BackupExportReport,
} from '../core/storage/database';
import type { BackupData, Book, Chapter } from '../types/book';

const book = (id: string, tableOfContents: Chapter[]): Book => ({
  id, title: id, author: '', description: '', language: 'en', publisher: '', publicationDate: '',
  identifiers: {}, sourceFormat: 'txt', originalFilename: `${id}.txt`, fileSize: 4, contentHash: `hash-${id}`,
  importedAt: 1, updatedAt: 1, userTags: [], userRating: null, favorite: false, archived: false,
  readingStatus: 'reading', lastOpenedAt: null, tableOfContents, totalChapters: 1,
});
const entry = (index: number, children?: Chapter[]): Chapter =>
  ({ id: `c${index}`, title: `Entry ${index}`, level: 0, order: index, ...(children ? { children } : {}) });

function deepToc(depth: number): Chapter[] {
  let node = entry(depth);
  for (let level = depth - 1; level >= 0; level--) node = entry(level, [node]);
  return [node];
}

async function seedLibrary() {
  const wide = Array.from({ length: 5001 }, (_, index) => entry(index));
  for (const [id, toc] of [['dictionary', wide], ['nested', deepToc(40)], ['novel', [entry(0), entry(1)]]] as [string, Chapter[]][]) {
    await addBook(book(id, toc));
    await saveBookContent({ bookId: id, format: 'txt', rawText: `text of ${id}` });
    await saveProgress({
      bookId: id, chapterId: 'c0', chapterProgress: 0.5, overallProgress: 0.25,
      scrollPosition: 0, pageIndex: 3, readingMode: 'scroll', updatedAt: 2,
    } as never);
  }
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<BackupData> {
  return JSON.parse(await new Response(stream).text()) as BackupData;
}

describe('backup export with oversized tables of contents', () => {
  beforeEach(async () => { await clearDatabase(); });

  it('streams a complete, restorable backup that reports omitted tables of contents', async () => {
    await seedLibrary();
    const report: BackupExportReport = { omittedTableOfContents: [] };
    const backup = await readStream(await exportBackupStream('full', report));

    expect(report.omittedTableOfContents.sort()).toEqual(['dictionary', 'nested']);
    expect(backup.omittedTableOfContents?.sort()).toEqual(['dictionary', 'nested']);
    expect(backup.contentMode).toBe('complete');
    const exported = new Map(backup.books.map((item) => [item.id, item]));
    expect(exported.get('dictionary')?.tableOfContents).toEqual([]);
    expect(exported.get('nested')?.tableOfContents).toEqual([]);
    expect(exported.get('novel')?.tableOfContents).toHaveLength(2);
    // The local library itself is unchanged.
    expect((await getBook('dictionary'))?.tableOfContents).toHaveLength(5001);

    await clearDatabase();
    const result = await restoreBackup(backup);
    expect(result.booksRestored).toBe(3);
    for (const id of ['dictionary', 'nested', 'novel']) {
      expect((await getBookContent(id))?.rawText).toBe(`text of ${id}`);
      expect((await getProgress(id))?.pageIndex).toBe(3);
    }
    expect((await getBook('dictionary'))?.tableOfContents).toEqual([]);
    expect((await getBook('novel'))?.tableOfContents).toHaveLength(2);
  });

  it('applies the same omission to reading-data and in-memory exports', async () => {
    await seedLibrary();
    const report: BackupExportReport = { omittedTableOfContents: [] };
    const readingData = await readStream(await exportBackupStream('metadata-only', report));
    expect(readingData.books).toHaveLength(3);
    expect(report.omittedTableOfContents.sort()).toEqual(['dictionary', 'nested']);

    const inMemory = await exportBackup();
    expect(inMemory.omittedTableOfContents?.sort()).toEqual(['dictionary', 'nested']);
    expect(inMemory.books.find(({ id }) => id === 'dictionary')?.tableOfContents).toEqual([]);
  });

  it('omits a table of contents that would pass the library-wide total', async () => {
    // 21 books x 4,900 entries: each is within the per-book limit, the library is not.
    for (let index = 0; index < 21; index++) {
      await addBook(book(`b${String(index).padStart(2, '0')}`, Array.from({ length: 4900 }, (_, at) => entry(at))));
    }
    const report: BackupExportReport = { omittedTableOfContents: [] };
    const backup = await readStream(await exportBackupStream('metadata-only', report));
    expect(report.omittedTableOfContents).toEqual(['b20']);
    await clearDatabase();
    expect((await restoreBackup(backup)).booksRestored).toBe(21);
  });

  it('still rejects an oversized table of contents in a restored backup', async () => {
    await addBook(book('novel', [entry(0)]));
    const backup = await exportBackup();
    backup.books[0] = { ...backup.books[0], tableOfContents: Array.from({ length: 5001 }, (_, index) => entry(index)) };
    await clearDatabase();
    await expect(restoreBackup(backup)).rejects.toThrow('too many chapters or TOC entries');
  });
});
