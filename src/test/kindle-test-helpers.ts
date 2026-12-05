/** Builds a small PalmDB with an optional standalone KF8 control record. */
export function createKindleFixture(records: Uint8Array[], compression = 1, kf8 = false): ArrayBuffer {
  const header = new Uint8Array(kf8 ? 16 + 248 : 16);
  const view = new DataView(header.buffer);
  view.setUint16(0, compression);
  view.setUint16(8, records.length);
  view.setUint16(10, 4096);
  if (kf8) {
    header.set([77, 79, 66, 73], 16);
    view.setUint32(20, 248);
    view.setUint32(28, 65001);
    view.setUint32(36, 8);
  }
  const entries = [header, ...records];
  let offset = 78 + entries.length * 8 + 2;
  const data = new Uint8Array(offset + entries.reduce((size, entry) => size + entry.length, 0));
  const pdb = new DataView(data.buffer);
  pdb.setUint16(76, entries.length);
  for (const [index, entry] of entries.entries()) {
    pdb.setUint32(78 + index * 8, offset);
    data.set(entry, offset);
    offset += entry.length;
  }
  return data.buffer;
}
