import { describe, it, expect } from 'vitest';
import { HuffReader } from '../core/parsing/huffcdic';
import { KINDLE_LIMITS, ParserBudget } from '../core/security/resource-budget';

function dictionary(phrases: { terminal: boolean; bytes: number[] }[]) {
  const huff = Buffer.alloc(24 + 1024 + 256);
  huff.write('HUFF');
  huff.writeUInt32BE(24, 4);
  huff.writeUInt32BE(24, 8);
  huff.writeUInt32BE(24 + 1024, 12);
  const cdic = Buffer.alloc(16 + phrases.length * 2 + phrases.reduce((size, phrase) => size + 2 + phrase.bytes.length, 0));
  cdic.write('CDIC');
  cdic.writeUInt32BE(16, 4);
  cdic.writeUInt32BE(phrases.length, 8);
  cdic.writeUInt32BE(4, 12);
  let offset = 16 + phrases.length * 2;
  for (const [index, phrase] of phrases.entries()) {
    huff.writeUInt32BE(index * 512 + 0x88, 24 + index * 4);
    cdic.writeUInt16BE(offset - 16, 16 + index * 2);
    cdic.writeUInt16BE(phrase.bytes.length + (phrase.terminal ? 0x8000 : 0), offset);
    cdic.set(phrase.bytes, offset + 2);
    offset += 2 + phrase.bytes.length;
  }
  return { huff, cdic };
}

describe('HUFF/CDIC Decompressor', () => {
  it('charges repeated cached phrases to the same output budget across records', () => {
    const { huff, cdic } = dictionary([
      { terminal: true, bytes: [65, 66] },
      { terminal: false, bytes: [0, 0] },
    ]);
    const budget = new ParserBudget('Test dictionary', KINDLE_LIMITS, { output: 8 });
    const reader = new HuffReader(huff, [cdic], budget);
    expect(reader.unpack(Uint8Array.of(1, 1))).toEqual(Uint8Array.of(65, 66, 65, 66, 65, 66, 65, 66));
    expect(() => reader.unpack(Uint8Array.of(1))).toThrow(/decoded output/);
    reader.release();
  });

  it('rejects cyclic phrases and removes entries created during an unsuccessful record', () => {
    const { huff, cdic } = dictionary([
      { terminal: true, bytes: [65, 66] },
      { terminal: false, bytes: [0, 0] },
      { terminal: false, bytes: [2] },
    ]);
    const retained = 16 * 1024 + 3 * 96 + 4;
    const budget = new ParserBudget('Test dictionary', KINDLE_LIMITS, { retained });
    const reader = new HuffReader(huff, [cdic], budget);
    expect(() => reader.unpack(Uint8Array.of(1, 2))).toThrow(/Cyclic/);
    expect(() => budget.check('retained', 4)).not.toThrow();
    expect(reader.unpack(Uint8Array.of(1))).toEqual(Uint8Array.of(65, 66, 65, 66));
  });

  it('bounds acyclic depth and refuses to allocate a phrase beyond the remaining output budget', () => {
    const { huff, cdic } = dictionary([
      { terminal: true, bytes: [65] },
      { terminal: false, bytes: [0, 0] },
      { terminal: false, bytes: [1, 1] },
    ]);
    const depthBudget = new ParserBudget('Test dictionary', KINDLE_LIMITS, { depth: 1 });
    expect(() => new HuffReader(huff, [cdic], depthBudget).unpack(Uint8Array.of(2))).toThrow(/recursion depth/);
    const headerBytes = 16 * 1024 + 3 * 96;
    const outputBudget = new ParserBudget('Test dictionary', KINDLE_LIMITS, { output: 1, allocations: headerBytes + 8 });
    const reader = new HuffReader(huff, [cdic], outputBudget);
    expect(() => reader.unpack(Uint8Array.of(2))).toThrow(/decoded output/);
    expect(outputBudget.allocate(8)).toHaveLength(8);
  });

  it('rejects out-of-range phrase indexes, offset tables and CDIC bit widths', () => {
    const { huff, cdic } = dictionary([{ terminal: true, bytes: [65] }]);
    huff.writeUInt32BE(0x288, 24);
    expect(() => new HuffReader(huff, [cdic]).unpack(Uint8Array.of(0))).toThrow(/dictionary index/);
    cdic.writeUInt32BE(32, 12);
    expect(() => new HuffReader(huff, [cdic])).toThrow(/bit width/);
    cdic.writeUInt32BE(4, 12);
    cdic.writeUInt16BE(0, 16);
    expect(() => new HuffReader(huff, [cdic])).toThrow(/phrase offset/);
  });

  it('correctly unpacks HUFF and CDIC dictionary phrases', () => {
    // 1. Build CDIC record with 2 terminal phrases
    // Header (16 bytes): 'CDIC\0\0\0\x10', phrases=2, bits=2
    const phrase0 = Buffer.from('Hello');
    const phrase1 = Buffer.from(' World');

    const cdic = Buffer.alloc(16 + 4 + (2 + 5) + (2 + 6));
    cdic.write('CDIC', 0, 4, 'ascii');
    cdic.writeUInt32BE(0x10, 4);
    cdic.writeUInt32BE(2, 8); // phrases = 2
    cdic.writeUInt32BE(2, 12); // bits = 2

    // offset to phrase 0: 4 (from offset 16 -> at 20)
    cdic.writeUInt16BE(4, 16);
    // offset to phrase 1: 4 + 7 = 11 (from offset 16 -> at 27)
    cdic.writeUInt16BE(11, 18);

    // phrase 0 at 20 (bit 15 = 0x8000 signals terminal/plain-text slice)
    cdic.writeUInt16BE(0x8000 | phrase0.length, 20);
    phrase0.copy(cdic, 22);

    // phrase 1 at 27 (bit 15 = 0x8000 signals terminal/plain-text slice)
    cdic.writeUInt16BE(0x8000 | phrase1.length, 27);
    phrase1.copy(cdic, 29);

    // 2. Build HUFF record
    const off1 = 24;
    const off2 = 24 + 256 * 4;
    const huff = Buffer.alloc(off2 + 64 * 4, 0);
    huff.write('HUFF', 0, 4, 'ascii');
    huff.writeUInt32BE(0x18, 4);
    huff.writeUInt32BE(off1, 8);
    huff.writeUInt32BE(off2, 12);

    // dict1 entries (256 uint32s):
    // entry 0 (byte 0x00 -> phrase 0): codelen=8, term=0x80, rawMaxcode=0 -> v = (0 << 8) | 0x80 | 8 = 0x88
    huff.writeUInt32BE((0 << 8) | 0x80 | 8, off1 + 0 * 4);
    // entry 1 (byte 0x01 -> phrase 1): codelen=8, term=0x80, rawMaxcode=2 -> v = (2 << 8) | 0x80 | 8 = 0x288
    huff.writeUInt32BE((2 << 8) | 0x80 | 8, off1 + 1 * 4);

    const reader = new HuffReader(new Uint8Array(huff), [new Uint8Array(cdic)]);

    // Compressed stream containing bytes [0x00, 0x01]
    const compressed = new Uint8Array([0x00, 0x01]);
    const unpacked = reader.unpack(compressed);

    const str = new TextDecoder('utf-8').decode(unpacked);
    expect(str).toBe('Hello World');
  });
});
