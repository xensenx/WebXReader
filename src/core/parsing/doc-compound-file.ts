import { ParserBudget, rangeFits } from '../security/resource-budget';

const endOfChain = 0xfffffffe;
const freeSector = 0xffffffff;

function invalidCompound(): never {
  throw new Error('Corrupted DOC file: invalid OLE2 directory or sector chain.');
}

interface CompoundEntry {
  start: number;
  length: number;
}

/** Reads only the compound-file streams used by the DOC parser. */
export function openDocCompoundFile(bytes: Uint8Array, budget: ParserBudget) {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const major = header.getUint16(26, true);
  const shift = header.getUint16(30, true);
  if (!((major === 3 && shift === 9) || (major === 4 && shift === 12)) ||
      header.getUint16(32, true) !== 6 || header.getUint32(56, true) !== 4096) invalidCompound();

  const sectorSize = 2 ** shift;
  const sectorCount = Math.floor(bytes.length / sectorSize) - 1;
  const fatCount = header.getUint32(44, true);
  const difatCount = header.getUint32(72, true);
  if (sectorCount < 1 || !fatCount || fatCount > sectorCount || difatCount > sectorCount) invalidCompound();
  // Track physical storage claimed by tables and opened streams.
  budget.charge('allocations', sectorCount + fatCount * 4);
  const owners = new Uint8Array(sectorCount);
  const fatSectors = new Uint32Array(fatCount);
  let fatEntries = 0;
  const entriesPerSector = sectorSize / 4;

  function sectorOffset(index: number): number {
    if (index >= sectorCount) invalidCompound();
    return (index + 1) * sectorSize;
  }

  function claim(index: number): number {
    const offset = sectorOffset(index);
    budget.charge('operations', 1);
    if (owners[index]) invalidCompound();
    owners[index] = 1;
    return offset;
  }

  function readFatSector(offset: number): void {
    const index = header.getUint32(offset, true);
    if (index === freeSector) return;
    if (fatEntries >= fatCount) invalidCompound();
    claim(index);
    fatSectors[fatEntries++] = index;
  }

  for (let index = 0; index < 109 && fatEntries < fatCount; index++) readFatSector(76 + index * 4);
  let difat = header.getUint32(68, true);
  for (let index = 0; index < difatCount; index++) {
    const offset = claim(difat);
    budget.charge('operations', entriesPerSector);
    for (let slot = 0; slot < entriesPerSector - 1 && fatEntries < fatCount; slot++) readFatSector(offset + slot * 4);
    difat = header.getUint32(offset + sectorSize - 4, true);
  }
  if (fatEntries !== fatCount || (difatCount > 0 && difat !== endOfChain)) invalidCompound();

  function nextSector(index: number): number {
    const fatIndex = Math.floor(index / entriesPerSector);
    if (fatIndex >= fatCount) return invalidCompound();
    return header.getUint32(sectorOffset(fatSectors[fatIndex]) + index % entriesPerSector * 4, true);
  }

  function collectRegular(start: number, length?: number): number[] {
    const offsets: number[] = [];
    const expected = length === undefined ? undefined : Math.ceil(length / sectorSize);
    for (let index = start; index !== endOfChain; index = nextSector(index)) {
      if (expected === undefined) budget.check('retained', (offsets.length + 1) * sectorSize);
      else if (offsets.length >= expected) invalidCompound();
      budget.charge('allocations', 8);
      offsets.push(claim(index));
    }
    return offsets;
  }

  function readRegular(start: number, length?: number): Uint8Array {
    if (length === 0) return budget.allocate(0);
    if (length !== undefined) budget.check('retained', length);
    if (length !== undefined && length > sectorCount * sectorSize) invalidCompound();
    const sectors = collectRegular(start, length);
    const size = length ?? sectors.length * sectorSize;
    if (sectors.length !== Math.ceil(size / sectorSize)) invalidCompound();
    budget.charge('retained', size);
    if (sectors.length === 1) return bytes.subarray(sectors[0], sectors[0] + size);
    const stream = budget.allocate(size);
    for (const [index, offset] of sectors.entries()) {
      const position = index * sectorSize;
      stream.set(bytes.subarray(offset, offset + Math.min(sectorSize, size - position)), position);
    }
    return stream;
  }

  const directory = readRegular(header.getUint32(48, true));
  const entries = new DataView(directory.buffer, directory.byteOffset, directory.byteLength);
  if (directory.length < 128 || entries.getUint8(66) !== 5) invalidCompound();
  const count = directory.length / 128;
  budget.charge('allocations', count * 9);
  const seen = new Uint8Array(count);
  const pending = [entries.getUint32(76, true)];
  const wanted = new Set(['worddocument', '0table', '1table', '\x05summaryinformation']);
  const streams = new Map<string, CompoundEntry>();
  const unicode = new TextDecoder('utf-16le');
  function entryAt(position: number): CompoundEntry {
    const length = entries.getUint32(position + 120, true);
    if (major === 4 && entries.getUint32(position + 124, true) !== 0) invalidCompound();
    return { start: entries.getUint32(position + 116, true), length };
  }

  while (pending.length) {
    const index = pending.pop()!;
    if (index === freeSector) continue;
    budget.charge('operations', 1);
    if (index === 0 || index >= count || seen[index]) invalidCompound();
    seen[index] = 1;
    const position = index * 128;
    pending.push(entries.getUint32(position + 68, true), entries.getUint32(position + 72, true));
    if (entries.getUint8(position + 66) !== 2) continue;
    const size = entries.getUint16(position + 64, true);
    if (size < 2 || size > 64 || size % 2) invalidCompound();
    const name = unicode.decode(directory.subarray(position, position + size - 2)).toLowerCase();
    if (wanted.has(name)) {
      if (streams.has(name)) invalidCompound();
      streams.set(name, entryAt(position));
    }
  }

  let miniStream: Uint8Array | undefined;
  let miniFat: DataView | undefined;
  let miniOwners: Uint8Array | undefined;
  const opened = new Map<string, Uint8Array>();
  return (name: string): Uint8Array | undefined => {
    const key = name.toLowerCase();
    const previous = opened.get(key);
    if (previous) return previous;
    const entry = streams.get(key);
    if (!entry) return undefined;
    const { start, length } = entry;
    let result: Uint8Array;
    if (!length || length >= 4096) {
      result = readRegular(start, length);
    } else {
      if (!miniStream || !miniFat || !miniOwners) {
        const root = entryAt(0);
        miniStream = readRegular(root.start, root.length);
        const fat = readRegular(header.getUint32(60, true), header.getUint32(64, true) * sectorSize);
        miniFat = new DataView(fat.buffer, fat.byteOffset, fat.byteLength);
        const sectors = Math.ceil(miniStream.length / 64);
        budget.charge('allocations', sectors);
        miniOwners = new Uint8Array(sectors);
      }

      budget.charge('retained', length);
      result = budget.allocate(length);
      let index = start;
      for (let position = 0; position < length; position += 64) {
        const size = Math.min(64, length - position);
        budget.charge('operations', 1);
        if (index >= miniOwners.length || miniOwners[index] || !rangeFits(index * 4, 4, miniFat.byteLength) ||
            !rangeFits(index * 64, size, miniStream.length)) invalidCompound();
        miniOwners[index] = 1;
        result.set(miniStream.subarray(index * 64, index * 64 + size), position);
        index = miniFat.getUint32(index * 4, true);
      }
      if (index !== endOfChain) invalidCompound();
    }
    opened.set(key, result);
    return result;
  };
}
