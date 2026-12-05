import { formatFileSize } from '../../utils';

const MiB = 1024 * 1024;

export interface ParserLimits {
  output: number;
  allocations: number;
  retained: number;
  operations: number;
  depth: number;
}

// Keep text limits independent of the import size limit, which also covers
// illustrations and container data. Allocation accounting includes temporary
// copies and estimates for JS objects. It is not a process heap measurement.
export const KINDLE_LIMITS: ParserLimits = {
  output: 32 * MiB, // rawML bytes across all text records and edition attempts
  allocations: 256 * MiB,
  retained: 24 * MiB, // active HUFF tables, dictionary descriptors and expanded phrases
  operations: 32 * 1024 * 1024,
  depth: 32,
};
export const DOC_LIMITS: ParserLimits = {
  output: 16 * MiB, // UTF-16 bytes before word-processing markup and search copies
  allocations: 192 * MiB,
  retained: 32 * MiB, // directory and required compound-file streams
  operations: 1024 * 1024,
  depth: 0, // compound chains and the piece table are walked iteratively
};

export class ParserResourceError extends Error {
  constructor(format: string, resource: string, limit: string) {
    super(`${format} exceeds the parser's ${resource} limit (${limit}).`);
    this.name = 'ParserResourceError';
  }
}

export function validSize(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}.`);
  return value;
}

export function rangeFits(offset: number, length: number, size: number): boolean {
  return Number.isSafeInteger(offset) && Number.isSafeInteger(length) && Number.isSafeInteger(size) &&
    offset >= 0 && length >= 0 && length <= size - offset;
}

type Counter = Exclude<keyof ParserLimits, 'depth'>;

/** A single budget for one parse, including retries and nested decoders. */
export class ParserBudget {
  private readonly format: string;
  private readonly limits: ParserLimits;
  private readonly used: Record<Counter, number> = { output: 0, allocations: 0, retained: 0, operations: 0 };

  constructor(format: string, defaults: ParserLimits, overrides?: Partial<ParserLimits>) {
    this.format = format;
    this.limits = { ...defaults };
    for (const key of Object.keys(defaults) as (keyof ParserLimits)[]) {
      const limit = validSize(defaults[key], `parser ${key} budget`);
      this.limits[key] = Math.min(limit, validSize(overrides?.[key] ?? limit, `parser ${key} budget`));
    }
  }

  checkInput(bytes: number, limit: number): void {
    if (validSize(bytes, 'input size') > validSize(limit, 'input limit')) {
      throw new ParserResourceError(this.format, 'input size', formatFileSize(limit));
    }
  }

  checkDepth(depth: number): void {
    if (validSize(depth, 'recursion depth') > this.limits.depth) {
      throw new ParserResourceError(this.format, 'dictionary recursion depth', String(this.limits.depth));
    }
  }

  check(counter: Counter, amount: number): void {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(`Invalid ${counter} size.`);
    if (amount <= this.limits[counter] - this.used[counter]) return;
    const resource = { output: 'decoded output', allocations: 'cumulative allocation', retained: 'retained memory', operations: 'work' }[counter];
    const limit = this.limits[counter];
    throw new ParserResourceError(this.format, resource, counter === 'operations' ? String(limit) : formatFileSize(limit));
  }

  charge(counter: Counter, amount: number): void {
    this.check(counter, amount);
    this.used[counter] += amount;
  }

  releaseRetained(amount: number): void {
    if (validSize(amount, 'released memory') > this.used.retained) throw new Error('Invalid release of parser memory.');
    this.used.retained -= amount;
  }

  allocate(bytes: number): Uint8Array {
    this.charge('allocations', bytes);
    return new Uint8Array(bytes);
  }
}
