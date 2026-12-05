import { getFormatImportLimit } from '../../formats/import-limits';
import { KINDLE_LIMITS, ParserBudget, rangeFits } from '../security/resource-budget';
import { HuffReader } from './huffcdic';

type KindleRecords = { count: number; read: (index: number) => Uint8Array | null };

export function readKindleRecords(bytes: Uint8Array, format: 'mobi' | 'azw3', budget: ParserBudget): KindleRecords {
  budget.checkInput(bytes.length, getFormatImportLimit(format));
  const label = format === 'mobi' ? 'MOBI/PDB' : 'AZW3/KF8';
  if (bytes.length < 78) throw new Error('Invalid ' + label + ' file: file size is smaller than PDB header (78 bytes).');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(76);
  const tableEnd = 78 + count * 8;
  if (!count) throw new Error('Invalid ' + label + ' file: database contains zero records.');
  if (tableEnd > bytes.length) throw new Error('Truncated ' + label + ' file: record list header exceeds file bounds.');
  if ((view.getUint16(32) & 1) || view.getUint32(72)) throw new Error('Unsupported Palm database record-list layout.');

  budget.charge('allocations', (count + 1) * 4);
  budget.charge('operations', count);
  const offsets = new Uint32Array(count + 1);
  let previous = tableEnd;
  for (let index = 0; index < count; index++) {
    const start = view.getUint32(78 + index * 8);
    if (start < previous || start > bytes.length) throw new Error('Invalid ' + label + ' record offset or ordering.');
    // Equal offsets encode empty records. Preserve their positions in hybrid books.
    offsets[index] = start;
    previous = start;
  }
  offsets[count] = bytes.length;
  for (const field of [52, 56]) {
    const info = view.getUint32(field);
    if (info && (info < tableEnd || info >= offsets[0])) throw new Error('Invalid Palm database auxiliary data offset.');
  }
  const read = (index: number) => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= count) return null;
    budget.charge('operations', 1);
    budget.charge('allocations', 64);
    return bytes.subarray(offsets[index], offsets[index + 1]);
  };
  return { count, read };
}

/** Reserve string copies and approximate DOM/section objects before HTML parsing. */
export function chargeKindleMarkup(html: string, budget: ParserBudget): void {
  budget.charge('allocations', html.length * 4);
  for (const _ of html.matchAll(/</g)) {
    budget.charge('operations', 1);
    budget.charge('allocations', 128);
  }
}

export function decompressPalmDocLZ77(src: Uint8Array, budget = new ParserBudget('PalmDOC', KINDLE_LIMITS)): Uint8Array {
  function decode(dst?: Uint8Array): number {
    let size = 0;
    for (let i = 0; i < src.length;) {
      const token = src[i++];
      if (token >= 1 && token <= 8) {
        if (token > src.length - i) throw new Error('Truncated PalmDOC literal run.');
        dst?.set(src.subarray(i, i + token), size);
        i += token;
        size += token;
      } else if (token < 128) {
        if (dst) dst[size] = token;
        size++;
      } else if (token < 192) {
        if (i === src.length) throw new Error('Truncated PalmDOC back-reference.');
        const compound = ((token & 63) * 256) + src[i++];
        const distance = Math.floor(compound / 8);
        const count = compound % 8 + 3;
        if (distance > size) throw new Error('Invalid PalmDOC back-reference distance.');
        if (distance === 0) continue; // Preserve the reader's existing zero-distance no-op.
        if (dst) {
          for (let j = 0; j < count; j++) dst[size + j] = dst[size + j - distance];
        }
        size += count;
      } else {
        if (dst) {
          dst[size] = 32;
          dst[size + 1] = token ^ 128;
        }
        size += 2;
      }
      if (!dst) budget.check('output', size);
    }
    return size;
  }
  // Each pass visits at most one token per input byte. Charge both before work.
  budget.charge('operations', src.length * 2);
  const size = decode();
  budget.charge('output', size);
  const result = budget.allocate(size);
  decode(result);
  return result;
}

function recordPayload(record: Uint8Array, flags: number): Uint8Array {
  if (!flags || !record.length) return record;
  let end = record.length;
  for (let bits = flags >>> 1; bits > 0; bits >>>= 1) {
    if (!(bits & 1)) continue;
    let length = 0;
    let fieldSize = 0;
    let complete = false;
    while (fieldSize < 4 && fieldSize < end) {
      const byte = record[end - 1 - fieldSize];
      length += (byte & 127) * 2 ** (fieldSize * 7);
      fieldSize++;
      if (byte & 128) {
        complete = true;
        break;
      }
    }
    if (!complete || length < fieldSize || length > end) throw new Error('Invalid Kindle trailing record data.');
    end -= length;
  }
  if (flags & 1) {
    const length = (record[end - 1] & 3) + 1;
    if (length > end) throw new Error('Invalid Kindle multibyte record trailer.');
    end -= length;
  }
  return record.subarray(0, end);
}

function readDictionary(
  header: number, offset: number, count: number, records: KindleRecords, budget: ParserBudget,
): HuffReader {
  const isHuff = (record: Uint8Array | null): record is Uint8Array =>
    Boolean(record && record[0] === 72 && record[1] === 85 && record[2] === 70 && record[3] === 70);
  const candidates = new Set(offset > 0 ? [header + offset, offset] : []);
  let start = -1;
  let huff: Uint8Array | null = null;
  for (const index of candidates) {
    const record = records.read(index);
    if (isHuff(record)) {
      start = index;
      huff = record;
      break;
    }
  }
  if (!huff) {
    for (let index = 0; index < records.count; index++) {
      const record = records.read(index);
      if (isHuff(record)) {
        start = index;
        huff = record;
        break;
      }
    }
  }
  if (!huff) throw new Error('Missing HUFF/CDIC dictionary.');
  const limit = count && candidates.has(start) ? count : records.count - start;
  if (limit < 2 || !rangeFits(start, limit, records.count)) throw new Error('Invalid HUFF/CDIC record count.');
  const dictionary: Uint8Array[] = [];
  for (let index = start + 1; index < start + limit; index++) {
    const record = records.read(index);
    if (!record || record[0] !== 67 || record[1] !== 68 || record[2] !== 73 || record[3] !== 67) break;
    budget.charge('allocations', 80);
    dictionary.push(record);
  }
  return new HuffReader(huff, dictionary, budget);
}

export function decodeKindleText(
  records: KindleRecords, headerIndex: number, count: number, compression: number,
  flags: number, budget: ParserBudget, end = records.count,
): Uint8Array | null {
  if (!count || ![1, 2, 17480].includes(compression)) return null;
  if (!rangeFits(headerIndex + 1, count, end)) throw new Error('Invalid Kindle text record count.');
  const header = records.read(headerIndex);
  const view = header && new DataView(header.buffer, header.byteOffset, header.byteLength);
  const huff = compression === 17480
    ? readDictionary(headerIndex, view && view.byteLength >= 120 ? view.getUint32(112) : 0,
      view && view.byteLength >= 120 ? view.getUint32(116) : 0, records, budget)
    : undefined;

  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    budget.charge('allocations', count * 80);
    for (let index = headerIndex + 1; index <= headerIndex + count; index++) {
      const data = recordPayload(records.read(index)!, flags);
      const chunk = compression === 2 ? decompressPalmDocLZ77(data, budget) : huff ? huff.unpack(data) : data;
      if (compression === 1) budget.charge('output', chunk.length);
      length += chunk.length;
      chunks.push(chunk);
    }
  } finally {
    huff?.release();
  }

  if (chunks.length === 1) return chunks[0];
  const text = budget.allocate(length);
  let position = 0;
  for (const chunk of chunks) {
    text.set(chunk, position);
    position += chunk.length;
  }
  return text;
}
