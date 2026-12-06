/**
 * Shared Emscripten MEMFS utilities for 7-Zip WebAssembly extractors.
 */

export const MAX_MEMFS_DEPTH = 32;
export const MAX_MEMFS_ENTRIES = 4000;

const POSIX_TYPE_MASK = 0o170000;
const POSIX_SYMLINK = 0o120000;

export interface SevenZipStat {
  mode: number;
  size: number;
  mtime?: Date;
  dev?: number;
  ino?: number;
}

export interface SevenZipFS {
  readdir: (path: string) => string[];
  stat: (path: string) => SevenZipStat;
  lstat?: (path: string) => SevenZipStat;
  isLink?: (mode: number) => boolean;
  unlink: (path: string) => void;
  rmdir: (path: string) => void;
  isDir: (mode: number) => boolean;
  isFile: (mode: number) => boolean;
  analyzePath?: (path: string) => { exists: boolean };
}

export interface WalkItem {
  full: string;
  rel: string;
  isDir: boolean;
  size: number;
  mtime?: Date;
}

export interface WalkOptions {
  maxDepth?: number;
  maxEntries?: number;
}

function statNoFollow(FS: SevenZipFS, targetPath: string): SevenZipStat {
  return typeof FS.lstat === 'function' ? FS.lstat(targetPath) : FS.stat(targetPath);
}

function isSymlinkMode(FS: SevenZipFS, mode: number): boolean {
  return (typeof FS.isLink === 'function' && FS.isLink(mode)) || (mode & POSIX_TYPE_MASK) === POSIX_SYMLINK;
}

function getInodeKey(stat: SevenZipStat): string | null {
  if (typeof stat.ino === 'number' && Number.isSafeInteger(stat.ino) && stat.ino > 0) {
    const dev = typeof stat.dev === 'number' ? stat.dev : 0;
    return `${dev}:${stat.ino}`;
  }
  return null;
}

function isUnsafeSegment(name: string): boolean {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return true;
  }
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code === 0 || code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Recursively delete a virtual Emscripten MEMFS directory without following symlinks.
 */
export function removeDirRecursive(
  FS: SevenZipFS,
  dir: string,
  depth = 0,
  visited = new Set<string>(),
): void {
  if (!dir || depth > MAX_MEMFS_DEPTH + 4) return;
  let rootStat: SevenZipStat;
  try {
    // Probe with lstat even when analyzePath says false (broken symlinks still exist as links).
    FS.analyzePath?.(dir);
    rootStat = statNoFollow(FS, dir);
  } catch {
    return;
  }

  if (isSymlinkMode(FS, rootStat.mode) || !FS.isDir(rootStat.mode)) {
    try {
      FS.unlink(dir);
    } catch {
      // Ignore cleanup race/ENOENT
    }
    return;
  }

  const key = getInodeKey(rootStat);
  if (key) {
    if (visited.has(key)) return;
    visited.add(key);
  }

  let entries: string[];
  try {
    entries = FS.readdir(dir);
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry === '.' || entry === '..') continue;
    const fullPath = `${dir}/${entry}`;
    try {
      const stat = statNoFollow(FS, fullPath);
      if (isSymlinkMode(FS, stat.mode)) {
        FS.unlink(fullPath);
      } else if (FS.isDir(stat.mode)) {
        removeDirRecursive(FS, fullPath, depth + 1, visited);
      } else {
        FS.unlink(fullPath);
      }
    } catch {
      // Best-effort cleanup of remaining sibling entries
    }
  }

  try {
    FS.rmdir(dir);
  } catch {
    // Best-effort cleanup
  }
}

interface WalkState {
  entriesSeen: number;
  maxDepth: number;
  maxEntries: number;
  visitedDirInodes: Set<string>;
  visitedFileInodes: Set<string>;
}

function walkRecursive(
  FS: SevenZipFS,
  dir: string,
  prefix: string,
  depth: number,
  state: WalkState,
  results: WalkItem[],
): void {
  if (depth > state.maxDepth) {
    throw new Error(`Extracted archive exceeds maximum directory depth (${state.maxDepth}).`);
  }

  const dirStat = statNoFollow(FS, dir);
  if (isSymlinkMode(FS, dirStat.mode)) {
    throw new Error(`Unsafe symbolic link detected in extracted directory: ${prefix || '/'}`);
  }
  if (!FS.isDir(dirStat.mode)) {
    throw new Error(`Unsafe non-directory entry detected while traversing: ${prefix || '/'}`);
  }

  const key = getInodeKey(dirStat);
  if (key) {
    if (state.visitedDirInodes.has(key)) {
      throw new Error(`Filesystem cycle detected during archive extraction at: ${prefix || '/'}`);
    }
    state.visitedDirInodes.add(key);
  }

  const items = FS.readdir(dir);
  for (const item of items) {
    if (item === '.' || item === '..') continue;
    if (isUnsafeSegment(item)) {
      throw new Error(`Unsafe filename detected in extracted archive: ${item}`);
    }
    state.entriesSeen += 1;
    if (state.entriesSeen > state.maxEntries) {
      throw new Error(`Extracted archive exceeds maximum filesystem entry limit (${state.maxEntries}).`);
    }

    const full = `${dir}/${item}`;
    const rel = prefix ? `${prefix}/${item}` : item;
    const stat = statNoFollow(FS, full);

    if (isSymlinkMode(FS, stat.mode)) {
      throw new Error(`Unsafe symbolic link detected in extracted path: ${rel}`);
    }
    if (FS.isDir(stat.mode)) {
      results.push({ full, rel, isDir: true, size: 0, mtime: stat.mtime });
      walkRecursive(FS, full, rel, depth + 1, state, results);
    } else if (FS.isFile(stat.mode)) {
      const fileKey = getInodeKey(stat);
      if (fileKey) {
        if (state.visitedFileInodes.has(fileKey)) {
          throw new Error(`Hard-linked file detected in extracted archive: ${rel}`);
        }
        state.visitedFileInodes.add(fileKey);
      }
      if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
        throw new Error(`Invalid extracted file size for ${rel}.`);
      }
      results.push({ full, rel, isDir: false, size: stat.size, mtime: stat.mtime });
    } else {
      throw new Error(`Unsafe special filesystem entry detected in extracted path: ${rel}`);
    }
  }
}

/**
 * Recursively walk a MEMFS directory without following symlinks and collect regular files.
 */
export function walkDirectory(
  FS: SevenZipFS,
  dir: string,
  prefix = '',
  options?: WalkOptions,
): Array<{ full: string; rel: string }> {
  return walkDirectoryWithStats(FS, dir, prefix, options)
    .filter((item) => !item.isDir)
    .map(({ full, rel }) => ({ full, rel }));
}

/**
 * Recursively walk a MEMFS directory without following symlinks and collect entries with stats.
 */
export function walkDirectoryWithStats(
  FS: SevenZipFS,
  dir: string,
  prefix = '',
  options?: WalkOptions,
): WalkItem[] {
  const results: WalkItem[] = [];
  const state: WalkState = {
    entriesSeen: 0,
    maxDepth: options?.maxDepth ?? MAX_MEMFS_DEPTH,
    maxEntries: options?.maxEntries ?? MAX_MEMFS_ENTRIES,
    visitedDirInodes: new Set<string>(),
    visitedFileInodes: new Set<string>(),
  };
  walkRecursive(FS, dir, prefix, 0, state, results);
  return results;
}
