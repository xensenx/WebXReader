import type { BookSeries, ReadingStatus } from '../../types/book';
import { getStoredBookCover } from '../../assets/covers/default-book-cover';
import { COVER_LIMITS } from '../../core/parsing/embedded-raster';
import { rasterDataUrl } from '../../core/security/url-policy';

export interface SeriesBookProgress {
  readingStatus: ReadingStatus;
  readingProgress: number;
}

export const SERIES_TITLE_LIMIT = 120;
export const SERIES_DESCRIPTION_LIMIT = 4000;
export const SERIES_TAGS_LIMIT = 300;
export const BOOK_COMPLETION_THRESHOLD = 0.98;

export function getSeriesPath(seriesId: string): string {
  return `/series/${encodeURIComponent(seriesId)}`;
}

const DANGEROUS_SERIES_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SERIES_ID_LENGTH = 256;
const MAX_SERIES_BOOKS = 1000;

/** Covers are local, validated data URLs; invalid optional artwork is omitted. */
export function validSeriesCover(value: unknown): string | undefined {
  const cover = typeof value === 'string' ? value.trim() : '';
  if (!cover || cover.length > 8 * 1024 * 1024 || getStoredBookCover(cover) !== cover) return undefined;
  if (cover.startsWith('data:image/svg+xml;base64,')) return cover;
  return rasterDataUrl(cover, {
    maxBytes: COVER_LIMITS.maxUploadBytes,
    maxDimension: COVER_LIMITS.maxDimension,
    maxPixels: COVER_LIMITS.maxPixels,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getSeriesMetadata(input: Record<string, unknown>) {
  const metadata: Pick<BookSeries, 'author' | 'description' | 'tags' | 'coverImage'> = {};
  const rawAuthor = Object.hasOwn(input, 'author') ? input.author : undefined;
  const rawDescription = Object.hasOwn(input, 'description') ? input.description : undefined;
  const rawTags = Object.hasOwn(input, 'tags') ? input.tags : undefined;
  const rawCover = Object.hasOwn(input, 'coverImage') ? input.coverImage : undefined;

  const author = typeof rawAuthor === 'string' ? rawAuthor.trim().slice(0, SERIES_TITLE_LIMIT) : '';
  const description = typeof rawDescription === 'string' ? rawDescription.trim().slice(0, SERIES_DESCRIPTION_LIMIT) : '';
  if (author) metadata.author = author;
  if (description) metadata.description = description;
  if (Array.isArray(rawTags)) {
    const text = rawTags.filter((tag) => typeof tag === 'string').join(',').slice(0, SERIES_TAGS_LIMIT);
    const tags = [...new Set(text.split(',').map((tag) => tag.trim()).filter(Boolean))].slice(0, 100);
    if (tags.length) metadata.tags = tags;
  }
  const cover = validSeriesCover(rawCover);
  if (cover) metadata.coverImage = cover;
  return metadata;
}

/** Validate and sort entries before storage, including backup imports. */
export function normalizeSeries(value: unknown): BookSeries {
  if (!isPlainRecord(value)) throw new Error('Invalid series.');
  const id = Object.hasOwn(value, 'id') ? value.id : undefined;
  const title = Object.hasOwn(value, 'title') ? value.title : undefined;
  const bookIds = Object.hasOwn(value, 'bookIds') ? value.bookIds : undefined;
  const volumeNumbers = Object.hasOwn(value, 'volumeNumbers') ? value.volumeNumbers : undefined;
  const volumeOrder = Object.hasOwn(value, 'volumeOrder') ? value.volumeOrder : undefined;
  const createdAt = Object.hasOwn(value, 'createdAt') ? value.createdAt : undefined;

  if (typeof id !== 'string' || !id || id.length > MAX_SERIES_ID_LENGTH || DANGEROUS_SERIES_KEYS.has(id) ||
      typeof title !== 'string' || !title.trim() || title.trim().length > SERIES_TITLE_LIMIT) {
    throw new Error('Enter a series name up to 120 characters.');
  }
  if (!Array.isArray(bookIds) || bookIds.length > MAX_SERIES_BOOKS ||
      bookIds.some((bookId) =>
        typeof bookId !== 'string' || !bookId || bookId.length > MAX_SERIES_ID_LENGTH || DANGEROUS_SERIES_KEYS.has(bookId)) ||
      new Set(bookIds).size !== bookIds.length) {
    throw new Error('Each book can only appear once in a series.');
  }
  const series = { id, title: title.trim(), ...getSeriesMetadata(value),
    ...(typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt >= 0 ? { createdAt } : {}) };
  if (volumeNumbers === undefined) return { ...series, bookIds: [...bookIds] };
  if (!isPlainRecord(volumeNumbers)) throw new Error('Enter valid volume numbers.');

  const idsWithLabels = volumeOrder === 'custom' ? bookIds.filter((bookId) => Object.hasOwn(volumeNumbers, bookId)) : bookIds;
  const numbered = idsWithLabels.map((bookId) => ({
    bookId,
    number: Object.hasOwn(volumeNumbers, bookId) ? (volumeNumbers[bookId] as number) : NaN,
  }));
  if (numbered.some((volume) => typeof volume.number !== 'number' || !Number.isFinite(volume.number) || volume.number < 0)) {
    throw new Error('Enter a non-negative number for every volume.');
  }
  if (new Set(numbered.map((volume) => volume.number)).size !== numbered.length) {
    throw new Error('Use a different number for each volume.');
  }
  if (volumeOrder === 'custom') {
    return { ...series, bookIds: [...bookIds], ...(numbered.length && {
      volumeOrder, volumeNumbers: Object.fromEntries(numbered.map(({ bookId, number }) => [bookId, number])),
    }) };
  }
  numbered.sort((left, right) => left.number - right.number);
  return {
    ...series, bookIds: numbered.map((volume) => volume.bookId),
    volumeNumbers: Object.fromEntries(numbered.map(({ bookId, number }) => [bookId, number])),
  };
}

/** Append each new book once, in the order supplied by the library. */
export function appendSeriesBooks(series: BookSeries, bookIds: readonly string[]): BookSeries {
  const currentIds = new Set(series.bookIds);
  const additions = [...new Set(bookIds)].filter((id) => !currentIds.has(id));
  const nextIds = [...series.bookIds, ...additions];
  if (!series.volumeNumbers || series.volumeOrder === 'custom') return { ...series, bookIds: nextIds };

  const volumeNumbers = new Map(Object.entries(series.volumeNumbers));
  const lastId = series.bookIds.at(-1);
  let number = lastId ? volumeNumbers.get(lastId)! : 0;
  for (const id of additions) {
    // Preserve a distinct next number even when the existing number exceeds safe integer precision.
    number += Math.max(1, number * Number.EPSILON);
    if (!Number.isFinite(number)) throw new Error('The next volume number is too large. Edit the series numbers and try again.');
    volumeNumbers.set(id, number);
  }
  return { ...series, bookIds: nextIds, volumeNumbers: Object.fromEntries(volumeNumbers) };
}

export function reorderSeriesVolumes(series: BookSeries, bookIds: readonly string[]): BookSeries {
  const nextIds = new Set(bookIds);
  if (nextIds.size !== bookIds.length || bookIds.length !== series.bookIds.length ||
      series.bookIds.some((id) => !nextIds.has(id))) {
    throw new Error('The volumes in this series have changed. Reopen the series and try again.');
  }
  return { ...series, bookIds: [...bookIds], ...(series.volumeNumbers && { volumeOrder: 'custom' }) };
}

export function getVolumeProgress(book: SeriesBookProgress): number {
  if (book.readingStatus === 'completed') return 1;
  return Number.isFinite(book.readingProgress) ? Math.max(0, Math.min(1, book.readingProgress)) : 0;
}

export function summarizeSeries(books: readonly SeriesBookProgress[]) {
  let progress = 0;
  let completed = 0;
  for (const book of books) {
    const fraction = getVolumeProgress(book);
    progress += fraction;
    if (fraction === 1) completed++;
  }
  return { fraction: books.length ? progress / books.length : 0, completed, total: books.length };
}
