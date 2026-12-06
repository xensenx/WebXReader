import type { SevenZipModule } from './sevenzip-init';
import { formatFileSize } from '../../utils';
import { ParserBudget, ParserResourceError } from '../security/resource-budget';
import { ARCHIVE_TOTAL_BYTES } from './archive-size-limits';
import { walkDirectoryWithStats } from './sevenzip-common';

const MEGABYTE = 1024 * 1024;
const MAX_ENTRIES = 2000;
const MAX_DEPTH = 32;
const MAX_ENTRY_BYTES = 50 * MEGABYTE;

export const SEVENZIP_LIMITS = {
  entries: MAX_ENTRIES,
  depth: MAX_DEPTH,
  entryBytes: MAX_ENTRY_BYTES,
  totalBytes: ARCHIVE_TOTAL_BYTES,
  coverBytes: 5 * MEGABYTE,
};

export interface SevenZipEntry {
  path: string;
  size: number;
  isDirectory: boolean;
}

export interface SevenZipBudgetOptions {
  totalBytes?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
  maxDepth?: number;
  budget?: ParserBudget;
  format?: string;
}

interface ResolvedSevenZipOptions {
  totalBytes: number;
  maxEntries: number;
  maxEntryBytes: number;
  maxDepth: number;
  budget?: ParserBudget;
  format: string;
}

function resolveSevenZipOptions(
  totalLimitOrOptions?: number | SevenZipBudgetOptions,
): ResolvedSevenZipOptions {
  if (typeof totalLimitOrOptions === 'number') {
    return {
      totalBytes: totalLimitOrOptions,
      maxEntries: MAX_ENTRIES,
      maxEntryBytes: MAX_ENTRY_BYTES,
      maxDepth: MAX_DEPTH,
      format: 'Archive',
    };
  }
  return {
    totalBytes: totalLimitOrOptions?.totalBytes ?? ARCHIVE_TOTAL_BYTES,
    maxEntries: totalLimitOrOptions?.maxEntries ?? MAX_ENTRIES,
    maxEntryBytes: totalLimitOrOptions?.maxEntryBytes ?? MAX_ENTRY_BYTES,
    maxDepth: totalLimitOrOptions?.maxDepth ?? MAX_DEPTH,
    budget: totalLimitOrOptions?.budget,
    format: totalLimitOrOptions?.format ?? 'Archive',
  };
}

/** Run 7-Zip command and assert a successful exit code. */
export function runSevenZip(sevenZip: SevenZipModule, args: string[], allowWarnings = true): void {
  const status = sevenZip.callMain(args) as unknown;
  if (typeof status === 'number' && status !== 0 && (!allowWarnings || status !== 1)) {
    throw new Error(`7-Zip operation failed with exit code ${status}.`);
  }
}

function validateAndNormalizeSevenZipPath(
  rawPath: string,
  isDir: boolean,
  maxDepth: number,
): string {
  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code === 0 || code < 0x20 || code === 0x7f) {
      throw new Error(`Unsafe archive entry path (control character): ${rawPath}`);
    }
  }
  const normalized = rawPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Unsafe archive entry path: ${rawPath}`);
  }
  const clean = isDir ? normalized.replace(/\/+$/, '') : normalized;
  if (!clean) {
    throw new Error(`Unsafe archive entry path: ${rawPath}`);
  }
  const parts = clean.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`Unsafe archive entry path: ${rawPath}`);
  }
  if (parts.length > maxDepth) {
    throw new Error(`Archive exceeds path depth limit (${maxDepth}).`);
  }
  return clean;
}

function classifyAttributesAndMode(
  record: Map<string, string>,
): { isDir: boolean } {
  const symLink = record.get('Symbolic Link')?.trim();
  const hardLink = record.get('Hard Link')?.trim();
  if ((symLink && symLink !== '-') || (hardLink && hardLink !== '-')) {
    throw new Error('Archive contains unsupported symbolic or hard links.');
  }

  const attributes = record.get('Attributes')?.trim() ?? '';
  const modeField = record.get('Mode')?.trim() ?? '';
  let isDir = record.get('Folder') === '+';

  const checkModeToken = (token: string) => {
    if (!token) return;
    const first = token[0];
    if (first === 'l') {
      throw new Error('Archive contains unsupported symbolic links.');
    }
    if (first === 'c' || first === 'b' || first === 'p' || first === 's') {
      throw new Error('Archive contains unsupported special file entries.');
    }
    if (first === 'd') {
      isDir = true;
    }
  };

  if (modeField) checkModeToken(modeField);

  if (attributes) {
    for (const token of attributes.split(/\s+/)) {
      if (!token) continue;
      if (/^[-dlcbps][rwxst-]{9}$/i.test(token)) {
        checkModeToken(token.toLowerCase());
      } else if (/^[RHSADILNC_.]+$/.test(token)) {
        if (token.includes('L')) {
          throw new Error('Archive contains unsupported symbolic links.');
        }
        if (token.includes('D')) {
          isDir = true;
        }
      }
    }
  }

  return { isDir };
}

/**
 * Parse and validate 7-Zip's `-slt` technical listing before any archive member is extracted.
 * Note: Because 7-Zip `-slt` is line-oriented text, duplicate keys within a record, ambiguous
 * blocks lacking `Path =`, control characters, symlinks, special entries, and collisions are
 * rejected strictly.
 */
export function validateSevenZipListing(
  lines: string[],
  totalLimitOrOptions: number | SevenZipBudgetOptions = ARCHIVE_TOTAL_BYTES,
): SevenZipEntry[] {
  const opts = resolveSevenZipOptions(totalLimitOrOptions);
  const normalizedLines = lines
    .join('\n')
    .replace(/\r\n?/g, '\n')
    .split('\n');

  const dashIndex = normalizedLines.findIndex((line) => line.trim() === '----------');
  const headerMarkerIndex = normalizedLines.findIndex((line) => line.trim() === '--');
  if (dashIndex < 0 && headerMarkerIndex >= 0) {
    return [];
  }
  const contentLines = dashIndex >= 0 ? normalizedLines.slice(dashIndex + 1) : normalizedLines;
  const blocks = contentLines.join('\n').split(/\n\s*\n/);

  const entries: SevenZipEntry[] = [];
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();
  let totalBytes = 0;

  for (const rawBlock of blocks) {
    const trimmed = rawBlock.replace(/^\n+|\n+$/g, '');
    if (!trimmed.trim()) continue;

    const record = new Map<string, string>();
    const blockLines = trimmed.split('\n');
    if (blockLines.every((line) => /^(?:Warnings|Errors):\s*\d+$/i.test(line.trim()))) {
      continue;
    }
    for (const line of blockLines) {
      if (!line) continue;
      if (/^ERROR:/i.test(line)) {
        throw new Error(`7-Zip reported an archive error: ${line}`);
      }
      const sep = line.indexOf(' = ');
      if (sep < 0) {
        throw new Error('Ambiguous 7-Zip listing record: unexpected unkeyed line.');
      }
      const key = line.slice(0, sep);
      const val = line.slice(sep + 3);
      if (record.has(key)) {
        throw new Error(`Ambiguous 7-Zip listing record: duplicate key "${key}".`);
      }
      record.set(key, val);
    }

    const rawPath = record.get('Path');
    if (rawPath === undefined) {
      throw new Error('Ambiguous 7-Zip listing record: missing Path field.');
    }

    const { isDir } = classifyAttributesAndMode(record);
    const safePath = validateAndNormalizeSevenZipPath(rawPath, isDir, opts.maxDepth);

    const rawSize = record.get('Size');
    const size = rawSize === undefined ? 0 : Number(rawSize);
    if (!isDir && (rawSize === undefined || !/^\d+$/.test(rawSize.trim()) || !Number.isSafeInteger(size))) {
      throw new Error(`Invalid archive entry size in 7-Zip listing for ${safePath}.`);
    }
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`Invalid archive entry size in 7-Zip listing for ${safePath}.`);
    }

    if (entries.length >= opts.maxEntries) {
      throw new Error(`Archive exceeds entry count limit (${opts.maxEntries}).`);
    }

    if (isDir) {
      if (seenFiles.has(safePath)) {
        throw new Error(`Archive contains duplicate entry paths: ${safePath}`);
      }
      seenDirs.add(safePath);
      entries.push({ path: safePath, size: 0, isDirectory: true });
      continue;
    }

    if (seenFiles.has(safePath) || seenDirs.has(safePath)) {
      throw new Error(`Archive contains duplicate entry paths: ${safePath}`);
    }
    seenFiles.add(safePath);

    if (size > opts.maxEntryBytes) {
      throw new Error(
        `Archive entry exceeds expanded size limit (${formatFileSize(opts.maxEntryBytes)}).`,
      );
    }

    totalBytes += size;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > opts.totalBytes) {
      throw new Error(
        `Archive exceeds expanded size limit (${formatFileSize(opts.totalBytes)}).`,
      );
    }

    opts.budget?.check('output', totalBytes);
    opts.budget?.check('operations', entries.length + 1);
    entries.push({ path: safePath, size, isDirectory: false });
  }

  return entries;
}

export function inspectSevenZipArchive(
  sevenZip: SevenZipModule,
  inputFile: string,
  output: string[],
  totalLimitOrOptions?: number | SevenZipBudgetOptions,
): SevenZipEntry[] {
  output.length = 0;
  runSevenZip(sevenZip, ['l', '-slt', '-y', '-p-', '-spd', inputFile]);
  const entries = validateSevenZipListing(output, totalLimitOrOptions);
  output.length = 0;
  return entries;
}

/**
 * Extract via 7-Zip inside a guarded MEMFS hook that rejects symlink creation and enforces byte budgets.
 */
export function extractSevenZipWithBudget(
  sevenZip: SevenZipModule,
  outDir: string,
  args: string[],
  totalLimitOrOptions: number | SevenZipBudgetOptions = ARCHIVE_TOTAL_BYTES,
): void {
  const opts = resolveSevenZipOptions(totalLimitOrOptions);
  const fs = sevenZip.FS;
  const fsWithHooks = fs as unknown as {
    write?: (...args: unknown[]) => number;
    truncate?: (...args: unknown[]) => void;
    ftruncate?: (...args: unknown[]) => void;
    mknod?: (...args: unknown[]) => unknown;
    rename?: (...args: unknown[]) => void;
    unlink?: (...args: unknown[]) => void;
    rmdir?: (...args: unknown[]) => void;
    chmod?: (...args: unknown[]) => void;
    utime?: (...args: unknown[]) => void;
    symlink?: (...args: unknown[]) => unknown;
    getPath?: (node: unknown) => string;
    getStream?: (fd: number) => { node?: unknown } | undefined;
  };
  const originalWrite = fsWithHooks.write;
  const originalTruncate = fsWithHooks.truncate;
  const originalFtruncate = fsWithHooks.ftruncate;
  const originalMknod = fsWithHooks.mknod;
  const originalRename = fsWithHooks.rename;
  const originalUnlink = fsWithHooks.unlink;
  const originalRmdir = fsWithHooks.rmdir;
  const originalChmod = fsWithHooks.chmod;
  const originalUtime = fsWithHooks.utime;
  const originalSymlink = fsWithHooks.symlink;
  let written = 0;
  let created = 0;
  let violation: Error | undefined;
  const rejectRuntime = (error: Error): never => {
    violation = error;
    throw error;
  };
  const root = outDir.replace(/\/+$/, '');
  const inside = (path: string) => path === root || path.startsWith(`${root}/`);
  const checkPath = (path: string) => {
    if (!inside(path) || path.slice(root.length + 1).split('/').some((part) => part === '..' || part === '.')) {
      rejectRuntime(new Error('Archive attempted to mutate outside the extraction root.'));
    }
  };
  const chargeGrowth = (node: unknown, size: number, knownPath?: string) => {
    const file = node as { usedBytes?: number; mode?: number };
    if (typeof file?.mode !== 'number' || !fs.isFile(file.mode)) return;
    const path = knownPath ?? fsWithHooks.getPath?.(node);
    if (!path) return rejectRuntime(new Error('Archive output has no filesystem path.'));
    checkPath(path);
    const oldSize = file.usedBytes ?? 0;
    const growth = Math.max(0, size - oldSize);
    if (size > opts.maxEntryBytes) {
      rejectRuntime(new ParserResourceError(opts.format, 'entry decoded output', formatFileSize(opts.maxEntryBytes)));
    }
    if (growth > opts.totalBytes - written) {
      rejectRuntime(new ParserResourceError(opts.format, 'decoded output', formatFileSize(opts.totalBytes)));
    }
    try { opts.budget?.charge('output', growth); }
    catch (error) { rejectRuntime(error instanceof Error ? error : new Error(String(error))); }
    written += growth;
  };

  if (typeof originalWrite === 'function') {
    fsWithHooks.write = ((stream: unknown, buffer: unknown, offset: number, length: number, ...rest: unknown[]) => {
      const fileStream = stream as { node?: { usedBytes?: number }; position?: number; flags?: number };
      const position = typeof rest[0] === 'number' ? rest[0]
        : (fileStream.flags ?? 0) & 1024 ? fileStream.node?.usedBytes ?? 0 : fileStream.position ?? 0;
      if (fileStream.node && Number.isSafeInteger(position) && Number.isSafeInteger(length) && length >= 0) {
        chargeGrowth(fileStream.node, position + length);
      }
      return originalWrite.call(fs, stream, buffer, offset, length, ...rest);
    }) as typeof originalWrite;
  }

  if (typeof originalTruncate === 'function') {
    fsWithHooks.truncate = ((path: unknown, length: unknown) => {
      if (typeof path === 'string') {
        checkPath(path);
        const stat = fs.stat(path);
        if (fs.isFile(stat.mode) && typeof length === 'number') {
          chargeGrowth({ mode: stat.mode, usedBytes: stat.size }, length, path);
        }
      } else if (path && typeof length === 'number') {
        chargeGrowth(path, length);
      }
      return originalTruncate.call(fs, path, length);
    }) as typeof originalTruncate;
  }
  if (typeof originalFtruncate === 'function') {
    fsWithHooks.ftruncate = ((fd: unknown, length: unknown) => {
      const node = typeof fd === 'number' ? fsWithHooks.getStream?.(fd)?.node : undefined;
      if (node && typeof length === 'number') chargeGrowth(node, length);
      return originalFtruncate.call(fs, fd, length);
    }) as typeof originalFtruncate;
  }
  if (typeof originalMknod === 'function') {
    fsWithHooks.mknod = ((path: unknown, mode: unknown, ...rest: unknown[]) => {
      if (typeof path !== 'string' || typeof mode !== 'number') return rejectRuntime(new Error('Invalid archive output path.'));
      checkPath(path);
      if (!fs.isFile(mode) && !fs.isDir(mode)) rejectRuntime(new Error('Archive contains unsupported special file entries.'));
      if (++created > opts.maxEntries) rejectRuntime(new Error(`Archive exceeds entry count limit (${opts.maxEntries}).`));
      if (path.slice(root.length + 1).split('/').length > opts.maxDepth) {
        rejectRuntime(new Error(`Archive exceeds path depth limit (${opts.maxDepth}).`));
      }
      return originalMknod.call(fs, path, mode, ...rest);
    }) as typeof originalMknod;
  }
  if (typeof originalRename === 'function') {
    fsWithHooks.rename = ((oldPath: unknown, newPath: unknown) => {
      if (typeof oldPath !== 'string' || typeof newPath !== 'string') return rejectRuntime(new Error('Invalid archive rename.'));
      checkPath(oldPath);
      checkPath(newPath);
      return originalRename.call(fs, oldPath, newPath);
    }) as typeof originalRename;
  }
  const guardedPath = (target: unknown) => {
    const path = typeof target === 'string' ? target : fsWithHooks.getPath?.(target);
    if (!path) return rejectRuntime(new Error('Archive mutation has no filesystem path.'));
    checkPath(path);
  };
  if (typeof originalUnlink === 'function') {
    fsWithHooks.unlink = ((target: unknown) => {
      guardedPath(target);
      return originalUnlink.call(fs, target);
    }) as typeof originalUnlink;
  }
  if (typeof originalRmdir === 'function') {
    fsWithHooks.rmdir = ((target: unknown) => {
      guardedPath(target);
      return originalRmdir.call(fs, target);
    }) as typeof originalRmdir;
  }
  if (typeof originalChmod === 'function') {
    fsWithHooks.chmod = ((target: unknown, ...rest: unknown[]) => {
      guardedPath(target);
      return originalChmod.call(fs, target, ...rest);
    }) as typeof originalChmod;
  }
  if (typeof originalUtime === 'function') {
    fsWithHooks.utime = ((target: unknown, ...rest: unknown[]) => {
      guardedPath(target);
      return originalUtime.call(fs, target, ...rest);
    }) as typeof originalUtime;
  }

  if (typeof originalSymlink === 'function') {
    fsWithHooks.symlink = (() => {
      rejectRuntime(new Error('Archive attempted to create a symbolic link in MEMFS.'));
    }) as typeof originalSymlink;
  }

  try {
    try { runSevenZip(sevenZip, args, false); }
    catch (error) { throw violation ?? new Error(`Uncaught 7-Zip runtime failure: ${String(error)}`); }
    if (violation) throw violation;
    const items = walkDirectoryWithStats(fs, outDir, '', {
      maxDepth: opts.maxDepth,
      maxEntries: opts.maxEntries,
    });
    let totalExtracted = 0;
    for (const item of items) {
      if (item.isDir) continue;
      if (item.size > opts.maxEntryBytes) {
        throw new Error(
          `Archive entry exceeds expanded size limit (${formatFileSize(opts.maxEntryBytes)}).`,
        );
      }
      totalExtracted += item.size;
      if (!Number.isSafeInteger(totalExtracted) || totalExtracted > opts.totalBytes) {
        throw new ParserResourceError(opts.format, 'decoded output', formatFileSize(opts.totalBytes));
      }
    }
  } finally {
    if (originalWrite !== undefined) {
      fsWithHooks.write = originalWrite;
    }
    if (originalTruncate !== undefined) fsWithHooks.truncate = originalTruncate;
    if (originalFtruncate !== undefined) fsWithHooks.ftruncate = originalFtruncate;
    if (originalMknod !== undefined) fsWithHooks.mknod = originalMknod;
    if (originalRename !== undefined) fsWithHooks.rename = originalRename;
    if (originalUnlink !== undefined) fsWithHooks.unlink = originalUnlink;
    if (originalRmdir !== undefined) fsWithHooks.rmdir = originalRmdir;
    if (originalChmod !== undefined) fsWithHooks.chmod = originalChmod;
    if (originalUtime !== undefined) fsWithHooks.utime = originalUtime;
    if (originalSymlink !== undefined) {
      fsWithHooks.symlink = originalSymlink;
    }
  }
}
