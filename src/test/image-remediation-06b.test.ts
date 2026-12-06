import { describe, expect, it } from 'vitest';
import { ActiveImageBudget } from '../core/security/active-image-budget';
import { inspectRasterHeader, validateRasterBytes } from '../core/parsing/embedded-raster';
import { rasterDataUrl } from '../core/security/url-policy';
import { normalizeSeries, validSeriesCover } from '../features/series/series';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M/AwMDEwMDAAMYAAQMAA4d/nOIAAAAASUVORK5CYII=';

function jpegWithLateFrame(marker: number, appLength: number): Uint8Array {
  const segment = (size: number) => {
    const bytes = new Uint8Array(size + 2);
    bytes.set([0xff, 0xe2, size >> 8, size & 255]);
    return bytes;
  };
  const app = segment(appLength);
  const sof = Uint8Array.of(0xff, marker, 0, 11, 8, 0, 16, 0, 32, 1, 1, 0x11, 0);
  const bytes = new Uint8Array(2 + app.length + sof.length);
  bytes.set([0xff, 0xd8]);
  bytes.set(app, 2);
  bytes.set(sof, 2 + app.length);
  return bytes;
}

function pngChunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(new TextEncoder().encode(type), 4);
  out.set(body, 8);
  return out;
}

function apng(frames: number, truncate = false): Uint8Array {
  const signature = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, 2, false);
  ihdrView.setUint32(4, 2, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const actl = new Uint8Array(8);
  new DataView(actl.buffer).setUint32(0, frames, false);
  const frame = new Uint8Array(26);
  new DataView(frame.buffer).setUint32(4, 2, false);
  new DataView(frame.buffer).setUint32(8, 2, false);
  const chunks = [pngChunk('IHDR', ihdr), pngChunk('acTL', actl),
    ...Array.from({ length: frames }, () => pngChunk('fcTL', frame)), pngChunk('IEND', new Uint8Array())];
  const total = signature.length + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total - Number(truncate));
  out.set(signature);
  let at = signature.length;
  for (const chunk of chunks) {
    out.set(chunk.subarray(0, Math.max(0, out.length - at)), at);
    at += chunk.length;
  }
  return out;
}

function animatedWebp(frames: number, junkBytes = 0): Uint8Array {
  const junkSize = junkBytes ? 8 + junkBytes + (junkBytes % 2) : 0;
  const out = new Uint8Array(30 + junkSize + frames * 24);
  out.set(new TextEncoder().encode('RIFF'));
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  out.set(new TextEncoder().encode('WEBPVP8X'), 8);
  new DataView(out.buffer).setUint32(16, 10, true);
  out[20] = 2;
  out[24] = 1; out[27] = 1; // 2 x 2 canvas
  if (junkBytes) {
    out.set(new TextEncoder().encode('JUNK'), 30);
    new DataView(out.buffer).setUint32(34, junkBytes, true);
  }
  for (let i = 0; i < frames; i++) {
    const at = 30 + junkSize + i * 24;
    out.set(new TextEncoder().encode('ANMF'), at);
    new DataView(out.buffer).setUint32(at + 4, 16, true);
    out[at + 14] = 1; out[at + 17] = 1; // 2 x 2 frame
  }
  return out;
}

describe('Correction 06B image boundaries', () => {
  it.each([0xc0, 0xc2])('finds JPEG SOF %s beyond metadata, including long APP segments', (marker) => {
    const bytes = jpegWithLateFrame(marker, 65535);
    expect(validateRasterBytes(bytes, { maxBytes: 100000 })).toMatchObject({ mime: 'image/jpeg', width: 32, height: 16 });
    expect(rasterDataUrl(`data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}`)).toBeTruthy();
    expect(rasterDataUrl(`data:image/jpg;base64,${Buffer.from(bytes).toString('base64')}`)).toBeTruthy();
  });

  it('rejects incomplete recognized JPEGs and malformed segment lengths', () => {
    const bytes = jpegWithLateFrame(0xc0, 200);
    expect(validateRasterBytes(bytes.subarray(0, 96))).toBeUndefined();
    const malformed = Uint8Array.of(0xff, 0xd8, 0xff, 0xe1, 0, 1);
    expect(inspectRasterHeader(malformed)).toBeNull();
    expect(rasterDataUrl(`data:image/jpeg;base64,${Buffer.from(malformed).toString('base64')}`)).toBeUndefined();
  });

  it('applies EXIF orientation even when metadata follows the JPEG frame header', () => {
    const frame = jpegWithLateFrame(0xc0, 2);
    const exif = Uint8Array.of(
      0xff, 0xe1, 0, 34, 69, 120, 105, 102, 0, 0,
      0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0,
      0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0,
    );
    const bytes = new Uint8Array(frame.length + exif.length);
    bytes.set(frame);
    bytes.set(exif, frame.length);
    expect(validateRasterBytes(bytes)).toMatchObject({ width: 16, height: 32 });
  });

  it('rejects truncated animated GIFs and keeps valid static PNGs', () => {
    const gif = Uint8Array.of(71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 0, 0x3b);
    expect(validateRasterBytes(gif)?.frames).toBe(1);
    expect(validateRasterBytes(gif.subarray(0, -1))).toBeUndefined();
    const padded = new Uint8Array(gif.length + 104);
    padded.set(gif.subarray(0, 13));
    padded.set([0x21, 0xfe, 100], 13); // comment extension before the first frame
    padded.set(gif.subarray(13), 117);
    expect(validateRasterBytes(padded)?.frames).toBe(1);
    expect(validateRasterBytes(padded.subarray(0, 96))).toBeUndefined();
    expect(rasterDataUrl(png)).toBe(png);
  });

  it('counts APNG frames across the complete PNG structure', () => {
    expect(validateRasterBytes(apng(2))?.animatedPixels).toBe(8);
    expect(validateRasterBytes(apng(2), { maxAnimatedPixels: 7 })).toBeUndefined();
    expect(validateRasterBytes(apng(2), { maxAnimatedFrames: 1 })).toBeUndefined();
    expect(validateRasterBytes(apng(2, true))).toBeUndefined();
  });

  it('counts animated WebP frames and rejects truncated RIFF chunks', () => {
    expect(validateRasterBytes(animatedWebp(2))?.animatedPixels).toBe(8);
    expect(validateRasterBytes(animatedWebp(2, 200))?.frames).toBe(2);
    expect(validateRasterBytes(animatedWebp(2), { maxAnimatedPixels: 7 })).toBeUndefined();
    expect(validateRasterBytes(animatedWebp(2).subarray(0, -1))).toBeUndefined();
  });

  it('validates assigned and restored series covers without dropping series metadata', () => {
    const base = { id: 'one', title: 'Series', bookIds: ['book'] };
    expect(validSeriesCover(png)).toBe(png);
    expect(normalizeSeries({ ...base, coverImage: png }).coverImage).toBe(png);
    const bad = 'data:image/png;base64,iVBORw0KGgo=';
    expect(validSeriesCover(bad)).toBeUndefined();
    expect(normalizeSeries({ ...base, coverImage: bad }).coverImage).toBeUndefined();
    expect(normalizeSeries({ ...base, coverImage: 'https://example.test/x.png' }).bookIds).toEqual(['book']);
  });

  it('reserves estimated active RGBA bytes and releases them on navigation', () => {
    const budget = new ActiveImageBudget<string>(64);
    expect(budget.reserve('page-a', 3, 3)).toBe(true);
    expect(budget.reserve('page-a', 3, 3)).toBe(true);
    expect(budget.reservedBytes).toBe(36);
    expect(budget.reserve('page-b', 3, 3)).toBe(false);
    budget.release('page-a');
    expect(budget.reserve('page-b', 3, 3)).toBe(true);
    budget.clear();
    expect(budget.reservedBytes).toBe(0);
  });
});
