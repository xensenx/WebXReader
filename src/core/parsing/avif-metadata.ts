/** Resolve the primary AVIF item's spatial extent without decoding image data. */
export function primaryAvifExtent(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  let visited = 0;
  const boxes = function* (start: number, end: number): Generator<{ type: string; body: number; end: number }> {
    let at = start;
    while (at < end) {
      if (++visited > 4096 || end - at < 8) throw new Error('AVIF metadata limit');
      let size = view.getUint32(at, false);
      let header = 8;
      if (size === 1) {
        if (end - at < 16) throw new Error('AVIF box length');
        const high = view.getUint32(at + 8, false);
        const low = view.getUint32(at + 12, false);
        size = high * 0x100000000 + low;
        header = 16;
      } else if (size === 0) {
        size = end - at;
      }
      if (!Number.isSafeInteger(size) || size < header || size > end - at) throw new Error('AVIF box range');
      yield { type: ascii(at + 4), body: at + header, end: at + size };
      at += size;
    }
  };
  try {
    let meta: { body: number; end: number } | undefined;
    for (const box of boxes(0, bytes.length)) {
      if (box.type === 'moov') return null; // sequence timing is outside still-image accounting
      if (box.type === 'meta') {
        if (meta) return null;
        meta = box;
      }
    }
    if (!meta || meta.end - meta.body < 4) return null;
    let primary: number | undefined;
    let iprp: { body: number; end: number } | undefined;
    for (const box of boxes(meta.body + 4, meta.end)) {
      if (box.type === 'pitm') {
        if (primary !== undefined || box.end - box.body < 6) return null;
        const version = bytes[box.body];
        if (version === 0) primary = view.getUint16(box.body + 4, false);
        else if (version === 1 && box.end - box.body >= 8) primary = view.getUint32(box.body + 4, false);
        else return null;
      } else if (box.type === 'iprp') {
        if (iprp) return null;
        iprp = box;
      }
    }
    if (!primary || !iprp) return null;
    const properties: ({ width: number; height: number } | null)[] = [null];
    const associations = new Set<number>();
    for (const box of boxes(iprp.body, iprp.end)) {
      if (box.type === 'ipco') {
        for (const property of boxes(box.body, box.end)) {
          let extent: { width: number; height: number } | null = null;
          if (property.type === 'ispe') {
            if (property.end - property.body < 12 || bytes[property.body] !== 0) return null;
            extent = { width: view.getUint32(property.body + 4, false), height: view.getUint32(property.body + 8, false) };
          }
          properties.push(extent);
        }
      } else if (box.type === 'ipma') {
        if (box.end - box.body < 8) return null;
        const version = bytes[box.body];
        if (version > 1) return null;
        const wide = (bytes[box.body + 3] & 1) !== 0;
        const count = view.getUint32(box.body + 4, false);
        if (count > 4096) return null;
        let at = box.body + 8;
        for (let i = 0; i < count; i++) {
          const idBytes = version === 0 ? 2 : 4;
          if (at + idBytes + 1 > box.end) return null;
          const itemId = version === 0 ? view.getUint16(at, false) : view.getUint32(at, false);
          at += idBytes;
          const entries = bytes[at++];
          if (at + entries * (wide ? 2 : 1) > box.end) return null;
          for (let j = 0; j < entries; j++) {
            const raw = wide ? view.getUint16(at, false) : bytes[at];
            at += wide ? 2 : 1;
            if (itemId === primary) associations.add(raw & (wide ? 0x7fff : 0x7f));
          }
        }
      }
    }
    const extents = [...associations].map((index) => properties[index]).filter((value) => value !== null && value !== undefined);
    if (extents.length !== 1 || !extents[0].width || !extents[0].height) return null;
    return extents[0];
  } catch {
    return null;
  }
}
