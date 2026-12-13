import { COVER_LIMITS } from '../parsing/embedded-raster';
import { MAX_JSON_BACKUP_BYTES } from './storage-limits';

export const BACKUP_LIMITS = {
  maxJsonBytes: MAX_JSON_BACKUP_BYTES,
  maxDecodedBytes: MAX_JSON_BACKUP_BYTES,
  maxBooks: 10_000,
  maxContents: 10_000,
  maxProgress: 10_000,
  maxBookSettings: 10_000,
  maxSeries: 10_000,
  maxShelves: 10_000,
  maxBookmarks: 100_000,
  maxAnnotations: 100_000,
  maxTocDepth: 32,
  maxTocNodesPerBook: 5_000,
  maxChaptersPerBook: 5_000,
  maxTotalChapters: 100_000,
  maxAppVersionLength: 64,
  maxIdLength: 256,
  maxTitleLength: 2048,
  maxShortFieldLength: 1024,
  maxDescriptionLength: 100_000,
  maxNoteLength: 100_000,
  maxTagLength: 128,
  maxTagsPerBook: 100,
  maxIdentifiersPerBook: 50,
  maxCoverBytes: COVER_LIMITS.maxUploadBytes,
} as const;
