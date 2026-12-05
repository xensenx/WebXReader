import JSZip from 'jszip';
import { formatFileSize } from '../../utils';
import {
  ParserBudget,
  ParserResourceError,
  type ParserLimits,
} from '../security/resource-budget';
import { ARCHIVE_TOTAL_BYTES } from './archive-size-limits';

const MEGABYTE = 1024 * 1024;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP_CD_SIGNATURE = 0x02014b50;
const ZIP64_EXTRA_ID = 0x0001;
const UTF8_FLAG = 0x0800;
const UNIX_TYPE_MASK = 0o170000;
const UNIX_REGULAR_FILE = 0o100000;
const UNIX_DIRECTORY = 0o040000;
const UNIX_SYMLINK = 0o120000;
const MAX_UINT32 = 0xffffffff;
const MAX_UINT16 = 0xffff;

export const ZIP_LIMITS = {
  entries: 2000,
  depth: 32,
  entryBytes: 50 * MEGABYTE,
  totalBytes: ARCHIVE_TOTAL_BYTES,
  coverBytes: 5 * MEGABYTE,
};

export const ARCHIVE_PARSER_LIMITS: ParserLimits = {
  output: ARCHIVE_TOTAL_BYTES,
  allocations: ARCHIVE_TOTAL_BYTES * 2,
  retained: ARCHIVE_TOTAL_BYTES,
  operations: 2_000_000,
  depth: ZIP_LIMITS.depth,
};

export interface ZipBudgetOptions {
  totalBytes?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
  maxDepth?: number;
  budget?: ParserBudget;
  depth?: number;
  format?: string;
}

export interface ZipPreflightResult {
  entryCount: number;
  totalDeclaredBytes: number;
  declaredSizes: Map<string, number>;
}

interface ZipBudgetContext {
  format: string;
  budget: ParserBudget;
  parentBudget?: ParserBudget;
  totalLimit: number;
  maxEntries: number;
  maxEntryBytes: number;
  maxDepth: number;
  declaredSizes: Map<string, number>;
}

type BudgetedZipObject = JSZip.JSZipObject & {
  internalStream: (type: JSZip.OutputType) => unknown;
};

interface ZipEntryMeta {
  context?: ZipBudgetContext;
  rawInternalStream: (type: JSZip.OutputType) => unknown;
  declaredSize?: number;
}

const zipContexts = new WeakMap<JSZip, ZipBudgetContext>();
const zipEntryMetas = new WeakMap<JSZip.JSZipObject, ZipEntryMeta>();
const textDecoder = new TextDecoder();
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const latin1Decoder = new TextDecoder('latin1');

function resolveOptions(
  totalLimitOrOptions?: number | ZipBudgetOptions,
): Required<Omit<ZipBudgetOptions, 'budget'>> & { budget?: ParserBudget } {
  if (typeof totalLimitOrOptions === 'number') {
    return {
      totalBytes: totalLimitOrOptions,
      maxEntries: ZIP_LIMITS.entries,
      maxEntryBytes: ZIP_LIMITS.entryBytes,
      maxDepth: ZIP_LIMITS.depth,
      depth: 0,
      format: 'Archive',
      budget: undefined,
    };
  }
  return {
    totalBytes: totalLimitOrOptions?.totalBytes ?? ZIP_LIMITS.totalBytes,
    maxEntries: totalLimitOrOptions?.maxEntries ?? ZIP_LIMITS.entries,
    maxEntryBytes: totalLimitOrOptions?.maxEntryBytes ?? ZIP_LIMITS.entryBytes,
    maxDepth: totalLimitOrOptions?.maxDepth ?? ZIP_LIMITS.depth,
    depth: totalLimitOrOptions?.depth ?? 0,
    format: totalLimitOrOptions?.format ?? 'Archive',
    budget: totalLimitOrOptions?.budget,
  };
}

export function createArchiveBudget(
  format = 'Archive',
  totalLimit = ARCHIVE_TOTAL_BYTES,
): ParserBudget {
  return new ParserBudget(format, ARCHIVE_PARSER_LIMITS, {
    output: totalLimit,
    allocations: Math.max(totalLimit * 2, ARCHIVE_PARSER_LIMITS.allocations),
    retained: totalLimit,
    depth: ZIP_LIMITS.depth,
  });
}

export function getZipBudget(zip: JSZip): ParserBudget | undefined {
  return zipContexts.get(zip)?.budget;
}

export function isArchiveSecurityError(error: unknown): boolean {
  if (error instanceof ParserResourceError) return true;
  if (!(error instanceof Error)) return false;
  return (
    /Archive (?:exceeds|entry exceeds|contains unsupported|contains duplicate|path)/i.test(error.message) ||
    /Corrupted ZIP entry: declared size/i.test(error.message) ||
    /Unsafe archive entry path/i.test(error.message) ||
    /nesting limit/i.test(error.message)
  );
}

function toUint8Array(data: ArrayBuffer | Uint8Array | ArrayBufferView): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

function readUint64LE(view: DataView, offset: number): number {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  if (hi >= 0x200000) return Infinity;
  return hi * 0x100000000 + lo;
}

function decodeZipFilename(bytes: Uint8Array, isUtf8: boolean): string {
  if (isUtf8) return textDecoder.decode(bytes);
  try {
    return strictUtf8Decoder.decode(bytes);
  } catch {
    return latin1Decoder.decode(bytes);
  }
}

function normalizeAndValidatePath(
  name: string,
  isDir: boolean,
  maxDepth: number,
): string {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code === 0 || code < 0x20 || code === 0x7f) {
      throw new Error(`Unsafe archive entry path (control character): ${name}`);
    }
  }
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Unsafe archive entry path: ${name}`);
  }
  const stripped = isDir ? normalized.replace(/\/+$/, '') : normalized;
  if (!stripped) {
    if (isDir && normalized === '/') {
      throw new Error(`Unsafe archive entry path: ${name}`);
    }
    if (!isDir) {
      throw new Error('Unsafe archive entry path: empty filename.');
    }
    return '';
  }
  const segments = stripped.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`Unsafe archive entry path: ${name}`);
  }
  if (segments.length > maxDepth) {
    throw new Error(`Archive exceeds path depth limit (${maxDepth}).`);
  }
  return stripped;
}

function checkUnixMode(versionMadeBy: number, externalAttr: number): void {
  const creatorOs = (versionMadeBy >>> 8) & 0xff;
  if (creatorOs !== 3 && creatorOs !== 19) return;
  const mode = (externalAttr >>> 16) & 0xffff;
  const fileType = mode & UNIX_TYPE_MASK;
  if (fileType === UNIX_SYMLINK) {
    throw new Error('Archive contains unsupported symbolic links.');
  }
  if (fileType !== 0 && fileType !== UNIX_REGULAR_FILE && fileType !== UNIX_DIRECTORY) {
    throw new Error('Archive contains unsupported special file entries.');
  }
}

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
  if (bytes.length < 22) {
    throw new Error("Can't find end of central directory : is this a zip file ?");
  }
  const minOffset = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === ZIP_EOCD_SIGNATURE) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.length) return i;
    }
  }
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === ZIP_EOCD_SIGNATURE) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen <= bytes.length) return i;
    }
  }
  throw new Error("Can't find end of central directory : is this a zip file ?");
}

function parseZip64EntrySizes(
  view: DataView,
  extraOffset: number,
  extraLen: number,
  uncompressedSize: number,
  compressedSize: number,
): { uncompressedSize: number; compressedSize: number } {
  let outUncompressed = uncompressedSize;
  let outCompressed = compressedSize;
  let pos = extraOffset;
  const end = extraOffset + extraLen;
  while (pos + 4 <= end) {
    const headerId = view.getUint16(pos, true);
    const fieldSize = view.getUint16(pos + 2, true);
    pos += 4;
    if (pos + fieldSize > end) break;
    if (headerId === ZIP64_EXTRA_ID) {
      let fieldPos = pos;
      if (outUncompressed === MAX_UINT32 && fieldPos + 8 <= pos + fieldSize) {
        outUncompressed = readUint64LE(view, fieldPos);
        fieldPos += 8;
      }
      if (outCompressed === MAX_UINT32 && fieldPos + 8 <= pos + fieldSize) {
        outCompressed = readUint64LE(view, fieldPos);
      }
      break;
    }
    pos += fieldSize;
  }
  return { uncompressedSize: outUncompressed, compressedSize: outCompressed };
}

/**
 * Validate ZIP Central Directory binary structure before JSZip parses or allocates entries.
 */
export function preflightZipCentralDirectory(
  rawData: ArrayBuffer | Uint8Array | ArrayBufferView,
  totalLimitOrOptions?: number | ZipBudgetOptions,
): ZipPreflightResult {
  const opts = resolveOptions(totalLimitOrOptions);
  const bytes = toUint8Array(rawData);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const eocdOffset = findEocdOffset(bytes, view);
  let totalEntries = view.getUint16(eocdOffset + 10, true);
  let cdSize = view.getUint32(eocdOffset + 12, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  let cdLimitEnd = eocdOffset;

  if (eocdOffset >= 20 && view.getUint32(eocdOffset - 20, true) === ZIP64_EOCD_LOCATOR_SIGNATURE) {
    const zip64EocdOffset = readUint64LE(view, eocdOffset - 12);
    if (!Number.isSafeInteger(zip64EocdOffset) || zip64EocdOffset < 0 || zip64EocdOffset + 56 > eocdOffset - 20) {
      throw new Error('Corrupted ZIP64 end of central directory locator.');
    }
    if (view.getUint32(zip64EocdOffset, true) !== ZIP64_EOCD_SIGNATURE) {
      throw new Error('Corrupted ZIP64 end of central directory record.');
    }
    if (totalEntries === MAX_UINT16) totalEntries = readUint64LE(view, zip64EocdOffset + 32);
    if (cdSize === MAX_UINT32) cdSize = readUint64LE(view, zip64EocdOffset + 40);
    if (cdOffset === MAX_UINT32) cdOffset = readUint64LE(view, zip64EocdOffset + 48);
    cdLimitEnd = zip64EocdOffset;
  }

  if (!Number.isSafeInteger(totalEntries) || totalEntries > opts.maxEntries) {
    throw new Error(`Archive exceeds entry count limit (${opts.maxEntries}).`);
  }
  if (
    !Number.isSafeInteger(cdOffset) ||
    !Number.isSafeInteger(cdSize) ||
    cdOffset < 0 ||
    cdSize < 0 ||
    cdOffset + cdSize > cdLimitEnd
  ) {
    throw new Error('Corrupted ZIP central directory offset or size.');
  }

  const declaredSizes = new Map<string, number>();
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();
  let totalDeclaredBytes = 0;
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let count = 0;

  while (pos < cdEnd) {
    if (pos + 46 > cdEnd || view.getUint32(pos, true) !== ZIP_CD_SIGNATURE) {
      throw new Error('Corrupted ZIP central directory entry.');
    }
    count += 1;
    if (count > opts.maxEntries) {
      throw new Error(`Archive exceeds entry count limit (${opts.maxEntries}).`);
    }

    const versionMadeBy = view.getUint16(pos + 4, true);
    const flags = view.getUint16(pos + 8, true);
    const rawCompressed = view.getUint32(pos + 20, true);
    const rawUncompressed = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const externalAttr = view.getUint32(pos + 38, true);

    const recordEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdEnd) {
      throw new Error('Corrupted ZIP central directory entry length.');
    }

    checkUnixMode(versionMadeBy, externalAttr);

    const { uncompressedSize } =
      rawUncompressed === MAX_UINT32 || rawCompressed === MAX_UINT32
        ? parseZip64EntrySizes(view, pos + 46 + nameLen, extraLen, rawUncompressed, rawCompressed)
        : { uncompressedSize: rawUncompressed };

    const rawName = decodeZipFilename(
      bytes.subarray(pos + 46, pos + 46 + nameLen),
      (flags & UTF8_FLAG) !== 0,
    );
    const isDir = rawName.endsWith('/') || rawName.endsWith('\\');
    const normalizedPath = normalizeAndValidatePath(rawName, isDir, opts.maxDepth);

    if (isDir) {
      if (seenFiles.has(normalizedPath)) {
        throw new Error(`Archive contains duplicate entry paths: ${normalizedPath}`);
      }
      if (normalizedPath) seenDirs.add(normalizedPath);
    } else {
      if (seenFiles.has(normalizedPath) || seenDirs.has(normalizedPath)) {
        throw new Error(`Archive contains duplicate entry paths: ${normalizedPath}`);
      }
      seenFiles.add(normalizedPath);
      if (!Number.isSafeInteger(uncompressedSize) || uncompressedSize > opts.maxEntryBytes) {
        throw new Error(
          `Archive entry exceeds expanded byte limit (${formatFileSize(opts.maxEntryBytes)}).`,
        );
      }
      totalDeclaredBytes += uncompressedSize;
      if (!Number.isSafeInteger(totalDeclaredBytes) || totalDeclaredBytes > opts.totalBytes) {
        throw new ParserResourceError(
          opts.format,
          'decoded output',
          formatFileSize(opts.totalBytes),
        );
      }
      declaredSizes.set(rawName, uncompressedSize);
      declaredSizes.set(normalizedPath, uncompressedSize);
    }

    pos = recordEnd;
  }

  return {
    entryCount: count,
    totalDeclaredBytes,
    declaredSizes,
  };
}

function buildContext(
  totalLimitOrOptions?: number | ZipBudgetOptions,
  preflight?: ZipPreflightResult,
): ZipBudgetContext {
  const opts = resolveOptions(totalLimitOrOptions);
  if (opts.budget && opts.depth > 0) {
    opts.budget.checkDepth(opts.depth);
  }
  const budget = createArchiveBudget(opts.format, opts.totalBytes);
  return {
    format: opts.format,
    budget,
    parentBudget: opts.budget,
    totalLimit: opts.totalBytes,
    maxEntries: opts.maxEntries,
    maxEntryBytes: opts.maxEntryBytes,
    maxDepth: opts.maxDepth,
    declaredSizes: preflight?.declaredSizes ?? new Map<string, number>(),
  };
}

function checkArchiveOutput(context: ZipBudgetContext, bytes: number): void {
  context.budget.check('output', bytes);
  if (context.parentBudget && context.parentBudget !== context.budget) {
    context.parentBudget.check('output', bytes);
  }
}

function chargeArchiveOutput(context: ZipBudgetContext, bytes: number): void {
  context.budget.charge('output', bytes);
  if (context.parentBudget && context.parentBudget !== context.budget) {
    context.parentBudget.charge('output', bytes);
  }
}

function chargeArchiveOperation(context: ZipBudgetContext, operations = 1): void {
  context.budget.charge('operations', operations);
  if (context.parentBudget && context.parentBudget !== context.budget) {
    context.parentBudget.charge('operations', operations);
  }
}

interface InternalWorkerNode {
  previous?: InternalWorkerNode;
  _pakoAction?: string;
  _pako?: unknown;
  isFinished?: boolean;
  processChunk?: (chunk: unknown) => void;
  flush?: () => void;
  cleanUp?: () => void;
  error?: (err: Error) => void;
}

interface InternalStreamLike {
  _worker?: InternalWorkerNode;
  on(event: 'data', fn: (chunk: Uint8Array, meta?: unknown) => void): InternalStreamLike;
  on(event: 'error', fn: (error: unknown) => void): InternalStreamLike;
  on(event: 'end', fn: () => void): InternalStreamLike;
  resume(): InternalStreamLike;
  pause(): InternalStreamLike;
}

function installWorkerAbortGuard(
  stream: InternalStreamLike,
  sentinel: Error,
): void {
  for (let w = stream._worker; w; w = w.previous) {
    if (!w._pakoAction) continue;
    const worker = w;
    if (worker.processChunk) {
      const origProcess = worker.processChunk.bind(worker);
      worker.processChunk = (chunk: unknown) => {
        try {
          origProcess(chunk);
        } catch (err) {
          if (err === sentinel) {
            try { stream.pause(); } catch {}
            worker.isFinished = true;
            try { worker.cleanUp?.(); } catch {}
            return;
          }
          throw err;
        }
      };
    }
    if (worker.flush) {
      const origFlush = worker.flush.bind(worker);
      worker.flush = () => {
        try {
          origFlush();
        } catch (err) {
          if (err === sentinel) {
            try { stream.pause(); } catch {}
            worker.isFinished = true;
            try { worker.cleanUp?.(); } catch {}
            return;
          }
          throw err;
        }
      };
    }
  }
}

function streamEntryWithBudget(
  rawInternalStream: (type: JSZip.OutputType) => unknown,
  effectiveLimit: number,
  declaredSize: number | undefined,
  context: ZipBudgetContext | undefined,
  limitIsExplicit: boolean,
): Promise<Uint8Array> {
  if (declaredSize !== undefined && declaredSize > effectiveLimit) {
    return Promise.reject(
      new Error(`Archive entry exceeds expanded byte limit (${formatFileSize(effectiveLimit)}).`),
    );
  }
  if (declaredSize !== undefined && context) {
    checkArchiveOutput(context, declaredSize);
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    const abortSentinel = new Error('Archive entry expansion aborted.');
    let aborted = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      aborted = true;
      chunks.length = 0;
      try {
        stream.pause();
      } catch {}
      reject(err);
    };

    const stream = rawInternalStream('uint8array') as unknown as InternalStreamLike;
    installWorkerAbortGuard(stream, abortSentinel);

    stream
      .on('data', (chunk: Uint8Array) => {
        if (settled || aborted) return;
        const len = chunk.byteLength;
        if (len > effectiveLimit - total) {
          const message = limitIsExplicit
            ? `Archive entry exceeds expanded byte limit (${formatFileSize(effectiveLimit)}).`
            : `Archive entry exceeds expanded byte limit (${formatFileSize(effectiveLimit)}).`;
          fail(new Error(message));
          throw abortSentinel;
        }
        try {
          if (context) {
            chargeArchiveOutput(context, len);
          }
        } catch (budgetErr) {
          const err = budgetErr instanceof Error ? budgetErr : new Error(String(budgetErr));
          fail(err);
          throw abortSentinel;
        }
        total += len;
        chunks.push(chunk);
      })
      .on('error', (err) => {
        if (settled) return;
        fail(err instanceof Error ? err : new Error(String(err)));
      })
      .on('end', () => {
        if (settled || aborted) return;
        if (declaredSize !== undefined && total !== declaredSize) {
          fail(
            new Error(
              `Corrupted ZIP entry: declared size (${declaredSize}) does not match actual decompressed size (${total}).`,
            ),
          );
          return;
        }
        settled = true;
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.byteLength;
        }
        chunks.length = 0;
        resolve(out);
      })
      .resume();
  });
}

function bytesToBinaryString(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  }
  return parts.join('');
}

function convertOutput(bytes: Uint8Array, type: string): unknown {
  switch (type) {
    case 'uint8array':
      return bytes;
    case 'arraybuffer':
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    case 'string':
    case 'text':
      return textDecoder.decode(bytes);
    case 'binarystring':
      return bytesToBinaryString(bytes);
    case 'base64':
      return bytesToBase64(bytes);
    case 'blob':
      return new Blob([bytes as BlobPart]);
    case 'array':
      return Array.from(bytes);
    case 'nodebuffer':
      return typeof Buffer !== 'undefined' ? Buffer.from(bytes) : bytes;
    default:
      throw new Error(`Unsupported ZIP output type: ${type}`);
  }
}

function createBudgetedStreamHelper(
  entry: JSZip.JSZipObject,
  type: JSZip.OutputType,
): unknown {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let started = false;

  const emit = (event: string, ...args: unknown[]) => {
    for (const cb of listeners.get(event) ?? []) {
      cb(...args);
    }
  };

  const start = () => {
    if (started) return;
    started = true;
    queueMicrotask(async () => {
      try {
        const bytes = await readZipEntryLimited(entry);
        const value = convertOutput(bytes, type);
        emit('data', value, { percent: 100, currentFile: entry.name });
        emit('end');
      } catch (err) {
        emit('error', err);
      }
    });
  };

  const helper = {
    on(event: string, fn: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return helper;
    },
    resume() {
      start();
      return helper;
    },
    pause() {
      return helper;
    },
    accumulate(updateCb?: (meta: { percent: number; currentFile?: string }) => void) {
      return new Promise((resolve, reject) => {
        let result: unknown;
        helper
          .on('data', (chunk: unknown, meta: unknown) => {
            result = chunk;
            if (updateCb && meta) {
              updateCb(meta as { percent: number; currentFile?: string });
            }
          })
          .on('error', reject)
          .on('end', () => resolve(result))
          .resume();
      });
    },
  };

  return helper;
}

function attachEntryBudget(
  entry: JSZip.JSZipObject,
  context: ZipBudgetContext,
): void {
  if (zipEntryMetas.has(entry)) return;
  const budgetedEntry = entry as BudgetedZipObject;
  const rawInternalStream = budgetedEntry.internalStream.bind(entry);
  const declaredSize =
    context.declaredSizes.get(entry.name) ??
    context.declaredSizes.get(entry.name.replace(/\\/g, '/')) ??
    (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;

  zipEntryMetas.set(entry, {
    context,
    rawInternalStream,
    declaredSize: typeof declaredSize === 'number' && Number.isSafeInteger(declaredSize)
      ? declaredSize
      : undefined,
  });

  if (entry.dir) return;

  entry.async = (async (
    type: JSZip.OutputType,
    onUpdate?: (metadata: { percent: number; currentFile: string | null }) => void,
  ) => {
    const bytes = await readZipEntryLimited(entry);
    onUpdate?.({ percent: 100, currentFile: entry.name });
    return convertOutput(bytes, type);
  }) as unknown as JSZip.JSZipObject['async'];

  budgetedEntry.internalStream = (type: JSZip.OutputType) =>
    createBudgetedStreamHelper(entry, type);
}

/**
 * Validate loaded ZIP entries against path traversal, symlinks, duplicates, and byte budgets,
 * and bind streaming budget accounting to every entry on the archive.
 */
export function validateZipArchive(
  zip: JSZip,
  totalLimitOrOptions: number | ZipBudgetOptions = ZIP_LIMITS.totalBytes,
  preflight?: ZipPreflightResult,
): JSZip {
  const opts = resolveOptions(totalLimitOrOptions);
  const context = buildContext(totalLimitOrOptions, preflight);
  const entries = Object.values(zip.files);
  if (entries.length > context.maxEntries) {
    throw new Error(`Archive exceeds entry count limit (${context.maxEntries}).`);
  }

  let declaredTotal = 0;
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();

  for (const entry of entries) {
    chargeArchiveOperation(context, 1);

    const posixPermissions = (entry as unknown as { unixPermissions?: number | null }).unixPermissions;
    if (typeof posixPermissions === 'number') {
      const fileType = posixPermissions & UNIX_TYPE_MASK;
      if (fileType === UNIX_SYMLINK) {
        throw new Error('Archive contains unsupported symbolic links.');
      }
      if (fileType !== 0 && fileType !== UNIX_REGULAR_FILE && fileType !== UNIX_DIRECTORY) {
        throw new Error('Archive contains unsupported special file entries.');
      }
    }

    const normalized = normalizeAndValidatePath(entry.name, entry.dir, opts.maxDepth);
    if (entry.dir) {
      if (seenFiles.has(normalized)) {
        throw new Error(`Archive contains duplicate entry paths: ${normalized}`);
      }
      if (normalized) seenDirs.add(normalized);
      attachEntryBudget(entry, context);
      continue;
    }

    if (seenFiles.has(normalized) || seenDirs.has(normalized)) {
      throw new Error(`Archive contains duplicate entry paths: ${normalized}`);
    }
    seenFiles.add(normalized);

    const dataMeta = (entry as unknown as {
      _data?: { uncompressedSize?: number; compressedSize?: number };
    })._data;
    const preflightSize =
      preflight?.declaredSizes.get(entry.name) ??
      preflight?.declaredSizes.get(normalized);
    const size = preflightSize ?? dataMeta?.uncompressedSize;

    if (size !== undefined) {
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error(`Invalid entry size in archive: ${entry.name}`);
      }
      if (size > context.maxEntryBytes) {
        throw new Error(
          `Archive entry exceeds expanded byte limit (${formatFileSize(context.maxEntryBytes)}).`,
        );
      }
      declaredTotal += size;
      if (!Number.isSafeInteger(declaredTotal) || declaredTotal > context.totalLimit) {
        throw new ParserResourceError(
          context.format,
          'decoded output',
          formatFileSize(context.totalLimit),
        );
      }
    }

    attachEntryBudget(entry, context);
  }

  zipContexts.set(zip, context);
  return zip;
}

/**
 * Read a ZIP entry using incremental streaming decompression bounded by both entry and archive limits.
 */
export async function readZipEntryLimited(
  entry: JSZip.JSZipObject,
  limit?: number,
): Promise<Uint8Array> {
  const meta = zipEntryMetas.get(entry);
  const context = meta?.context;
  const maxAllowed = context?.maxEntryBytes ?? ZIP_LIMITS.entryBytes;
  const effectiveLimit =
    typeof limit === 'number' ? Math.min(limit, maxAllowed) : maxAllowed;
  const rawInternalStream =
    meta?.rawInternalStream ?? (entry as BudgetedZipObject).internalStream.bind(entry);

  return streamEntryWithBudget(
    rawInternalStream,
    effectiveLimit,
    meta?.declaredSize,
    context,
    limit !== undefined,
  );
}

/**
 * Preflight a ZIP buffer, load it with JSZip, and enforce entry and cumulative budgets.
 */
export async function openBudgetedZip(
  data: ArrayBuffer | Uint8Array | ArrayBufferView,
  totalLimitOrOptions: number | ZipBudgetOptions = ZIP_LIMITS.totalBytes,
): Promise<JSZip> {
  const bytes = toUint8Array(data);
  const preflight = preflightZipCentralDirectory(bytes, totalLimitOrOptions);
  const zip = await JSZip.loadAsync(bytes);
  return validateZipArchive(zip, totalLimitOrOptions, preflight);
}

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  }
  return btoa(parts.join(''));
}
