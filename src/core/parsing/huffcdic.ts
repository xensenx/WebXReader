import { KINDLE_LIMITS, ParserBudget, rangeFits } from '../security/resource-budget';

const wordSize = 2 ** 32;
const maxWord = wordSize - 1;

interface HuffCode {
  length: number;
  terminal: boolean;
  max: number;
}

interface Phrase {
  data: Uint8Array;
  terminal: boolean;
  expanded?: Uint8Array;
}

export class HuffReader {
  private readonly prefix: HuffCode[] = [];
  private readonly min: number[] = [0];
  private readonly max: number[] = [0];
  private readonly phrases: Phrase[] = [];
  private readonly budget: ParserBudget;
  private retained = 0;

  constructor(huff: Uint8Array, records: Uint8Array[], budget = new ParserBudget('HUFF/CDIC', KINDLE_LIMITS)) {
    this.budget = budget;
    try {
      this.loadHuff(huff);
      this.loadCdic(records);
    } catch (error) {
      this.release();
      throw error;
    }
  }

  private reserve(size: number): void {
    this.budget.charge('retained', size);
    this.retained += size;
  }

  /** Releases dictionary ownership when the parser has finished reading text records. */
  release(): void {
    this.phrases.length = 0;
    this.prefix.length = 0;
    this.min.length = 0;
    this.max.length = 0;
    this.budget.releaseRetained(this.retained);
    this.retained = 0;
  }

  private loadHuff(huff: Uint8Array): void {
    const view = new DataView(huff.buffer, huff.byteOffset, huff.byteLength);
    if (huff.length < 24 || view.getUint32(0) !== 0x48554646 || view.getUint32(4) !== 24) {
      throw new Error('Invalid HUFF record header.');
    }
    const first = view.getUint32(8);
    const second = view.getUint32(12);
    if (first < 24 || second < 24 || !rangeFits(first, 1024, huff.length) ||
        !rangeFits(second, 256, huff.length) || (first < second + 256 && second < first + 1024)) {
      throw new Error('Invalid HUFF lookup table offsets.');
    }
    this.reserve(16 * 1024);
    this.budget.charge('allocations', 16 * 1024);
    this.budget.charge('operations', 288);

    for (let i = 0; i < 256; i++) {
      const raw = view.getUint32(first + i * 4);
      const length = raw & 31;
      const terminal = Boolean(raw & 128);
      const max = length ? (Math.floor(raw / 256) + 1) * 2 ** (32 - length) - 1 : 0;
      if (max > maxWord || (length === 0 && raw !== 0) || (length > 0 && length <= 8 && !terminal)) {
        throw new Error('Invalid HUFF prefix code width or maximum.');
      }
      this.prefix.push({ length, terminal, max });
    }
    for (let length = 1; length <= 32; length++) {
      const factor = 2 ** (32 - length);
      const min = view.getUint32(second + (length - 1) * 8) * factor;
      const max = (view.getUint32(second + (length - 1) * 8 + 4) + 1) * factor - 1;
      if (min > maxWord || max > maxWord) throw new Error('Invalid HUFF code range.');
      this.min.push(min);
      this.max.push(max);
    }
  }

  private loadCdic(records: Uint8Array[]): void {
    let phraseCount = 0;
    let width = 0;
    for (const [index, record] of records.entries()) {
      const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
      if (record.length < 16 || view.getUint32(0) !== 0x43444943 || view.getUint32(4) !== 16) {
        throw new Error('Invalid CDIC record header.');
      }
      if (index === 0) {
        phraseCount = view.getUint32(8);
        width = view.getUint32(12);
        if (!phraseCount || width > 31) throw new Error('Invalid CDIC phrase count or bit width.');
        // Per-phrase estimate covers the JS descriptor, view and memo slot.
        this.reserve(phraseCount * 96);
        this.budget.charge('allocations', phraseCount * 96);
      } else if (phraseCount !== view.getUint32(8) || width !== view.getUint32(12)) {
        throw new Error('Inconsistent CDIC dictionary headers.');
      }
      const count = Math.min(2 ** width, phraseCount - this.phrases.length);
      if (!count || !rangeFits(16, count * 2, record.length)) throw new Error('Invalid CDIC phrase offset table.');
      this.budget.charge('operations', count);
      for (let i = 0; i < count; i++) {
        const offset = 16 + view.getUint16(16 + i * 2);
        if (offset < 16 + count * 2 || !rangeFits(offset, 2, record.length)) throw new Error('Invalid CDIC phrase offset.');
        const descriptor = view.getUint16(offset);
        const size = descriptor & 0x7fff;
        if (!rangeFits(offset + 2, size, record.length)) throw new Error('Truncated CDIC phrase.');
        this.phrases.push({ terminal: Boolean(descriptor & 0x8000), data: record.subarray(offset + 2, offset + 2 + size) });
      }
    }
    if (!phraseCount || this.phrases.length !== phraseCount) throw new Error('Incomplete CDIC dictionary.');
  }

  private visitCodes(data: Uint8Array, visit: (index: number) => void): void {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const end = data.length * 8;
    for (let bit = 0; bit < end;) {
      this.budget.charge('operations', 1);
      const offset = Math.floor(bit / 8);
      const shift = bit % 8;
      let word = 0;
      if (offset + 4 <= data.length) word = view.getUint32(offset);
      else {
        for (let i = 0; i < 4; i++) word = word * 256 + (data[offset + i] ?? 0);
      }
      const code = (word * 2 ** shift) % wordSize + ((data[offset + 4] ?? 0) >>> (8 - shift));
      const prefix = this.prefix[Math.floor(code / 2 ** 24)];
      if (!prefix?.length) {
        if (end - bit < 8) break; // An incomplete code in the final byte can be padding.
        throw new Error('Invalid HUFF prefix code.');
      }
      let { length, max } = prefix;
      if (!prefix.terminal) {
        while (length <= 32 && code < this.min[length]) length++;
        if (length > 32) throw new Error('Invalid HUFF code length.');
        max = this.max[length];
      }
      if (length > end - bit) break;
      bit += length;
      const index = Math.floor((max - code) / 2 ** (32 - length));
      if (index < 0 || index >= this.phrases.length) throw new Error('Invalid HUFF dictionary index.');
      visit(index);
    }
  }

  unpack(data: Uint8Array): Uint8Array {
    const active = new Set<number>();
    const added: Phrase[] = [];

    const decode = (input: Uint8Array, depth: number, preceding: number): Uint8Array => {
      this.budget.checkDepth(depth);
      let size = 0;
      this.visitCodes(input, (index) => {
        const phrase = this.phrases[index];
        if (!phrase.terminal && !phrase.expanded) {
          if (active.has(index)) throw new Error('Cyclic HUFF/CDIC dictionary.');
          active.add(index);
          phrase.expanded = decode(phrase.data, depth + 1, preceding + size);
          active.delete(index);
          added.push(phrase);
        }
        size += (phrase.expanded ?? phrase.data).length;
        this.budget.check('output', preceding + size);
        if (depth > 0) this.budget.check('retained', size);
        this.budget.check('allocations', size);
      });
      const result = this.budget.allocate(size);
      let position = 0;
      this.visitCodes(input, (index) => {
        const phrase = this.phrases[index];
        const bytes = phrase.expanded ?? phrase.data;
        result.set(bytes, position);
        position += bytes.length;
      });
      if (depth === 0) this.budget.charge('output', size);
      else this.reserve(size);
      return result;
    };

    try {
      return decode(data, 0, 0);
    } catch (error) {
      // Failed records cannot publish new dictionary entries. Work and
      // allocated bytes still count against later attempts.
      for (const phrase of added) {
        this.budget.releaseRetained(phrase.expanded!.length);
        this.retained -= phrase.expanded!.length;
        delete phrase.expanded;
      }
      throw error;
    }
  }
}
