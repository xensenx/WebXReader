import * as library from '../../core/storage/database';
import type { Annotation, Book, BookContent, Bookmark, BookSettings, ReadingProgress, UserSettings } from '../../types/book';

export interface ReaderData {
  readonly kind: 'library' | 'private';
  load(bookId: string, signal: AbortSignal): Promise<{ book?: Book; content?: BookContent }>;
  getProgress(bookId: string): Promise<ReadingProgress | undefined>;
  saveProgress(progress: ReadingProgress): Promise<void>;
  listBookmarks(bookId: string): Promise<Bookmark[]>;
  saveBookmark(bookmark: Bookmark): Promise<void>;
  deleteBookmark(id: string): Promise<void>;
  getSettings(): Promise<UserSettings | undefined>;
  saveSettings(settings: UserSettings): Promise<void>;
  getBookSettings(bookId: string): Promise<BookSettings | undefined>;
  saveBookSettings(settings: BookSettings, replace?: boolean): Promise<void>;
  listImageSiblings?: () => Promise<Book[]>;
  readonly annotations?: {
    initial: readonly Annotation[];
    save(annotation: Annotation): Promise<void>;
    remove(id: string): Promise<void>;
  };
}

export const ordinaryReaderData: ReaderData = {
  kind: 'library',
  async load(bookId, signal) {
    let [b, c] = await Promise.all([library.getBook(bookId), library.getBookContent(bookId)]);
    signal.throwIfAborted();
    if (!b || !c) return { book: b, content: c };
    if (c.format === 'epub' && c.originalFile) {
      const { openBudgetedZip } = await import('../../core/parsing/zip-budget');
      const zip = await openBudgetedZip(c.originalFile);
      signal.throwIfAborted();
      if (!b.coverImage && b.originalCoverImage === undefined) {
        void import('../../core/parsing/epub-cover')
          .then(({ extractEpubCover }) => extractEpubCover(zip))
          .then((cover) => library.saveRecoveredEpubCover(bookId, cover)).catch(() => {});
      }
    }

    // Re-split an older oversized single chapter without overwriting edits made while the reader opened.
    if (c.format === 'mht' && c.chapters?.length === 1
      && (c.rawText?.length ?? c.chapters[0].content?.length ?? 0) > 25000) {
      const { splitHtmlIntoChapters } = await import('../../core/parsing/mht-parser');
      signal.throwIfAborted();
      const chapters = splitHtmlIntoChapters(c.chapters[0].content!, b.title);
      if (chapters.length > 1) {
        chapters[0].id = c.chapters[0].id;
        const tableOfContents = chapters.map(({ id, title, level, order }) => ({ id, title, level, order }));
        void library.saveMhtmlChapterMigration(b, c, chapters, tableOfContents).catch(() => {});
        b = { ...b, tableOfContents, totalChapters: chapters.length };
        c = { ...c, chapters };
      }
    }

    void library.markBookOpened(b.id).catch(() => {});
    return { book: b, content: c };
  },
  listImageSiblings: () => library.listBooks(),
  getProgress: (value) => library.getProgress(value),
  saveProgress: (value) => library.saveProgress(value),
  listBookmarks: (value) => library.listBookmarks(value),
  saveBookmark: (value) => library.saveBookmark(value),
  deleteBookmark: (value) => library.deleteBookmark(value),
  getSettings: () => library.getSettings(),
  saveSettings: (value) => library.saveSettings(value),
  getBookSettings: (value) => library.getBookSettings(value),
  saveBookSettings: (value) => library.saveBookSettings(value),
};
