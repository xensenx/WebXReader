// @vitest-environment node
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  blobByteSource, decryptTinkStream, encryptTinkStream, tinkCiphertextSize, TINK_SEGMENT_SIZE,
} from '../core/crypto/tink-streaming.ts';

const firstPayload = TINK_SEGMENT_SIZE - 24 - 16;
const aad = Uint8Array.of(...new TextEncoder().encode('WebXReader PM01 Tink fixture'), 0, 255);
const keyBytes = Uint8Array.from({ length: 16 }, (_, i) => i);

const importKey = (bytes = keyBytes) => crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
const fromHex = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const pattern = (length: number) => Uint8Array.from({ length }, (_, i) => i % 251);
const source = (...chunks: Uint8Array<ArrayBuffer>[]) => blobByteSource(new Blob(chunks));
async function collect(stream: AsyncIterable<Uint8Array<ArrayBuffer>>) {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}
const join = (chunks: Uint8Array[]) => Buffer.concat(chunks);

// Captured from official tink==1.16.1 using the RAW AES128_GCM_HKDF_1MB
// template, key bytes 00..0f, the binary AAD above, and pattern(size).
// Compare full ciphertext digests without checking multi-megabyte files into the repo.
const reference = [
  [0, '18f12136d2735e173fa19a30ba5cd0501588884d13d71210', '04dd38b228e9f3899ddd6223d363f93e283b50f2ae56a15909db35e2868296cc'],
  [33, '18409456e709723b73a24aa701c61834c29cf291a7a03ba3', 'f57e82bebe890bfa771e5c85c931dccd95b43e027da690ed8283a15d3c715a23'],
  [1048536, '18870c20e14441ce3a6136af6c7362745ff271a5983f696a', '4298e0daa2363d86f3507ddee9e3ada163cf857fb4083bd5377965cd64c35a39'],
  [1048537, '1840d8eadff19a3b31de7e7046917062786a72fd8c38147b', '241070b468baf21bd00a300677a2237a5589692afd41fe3865f73178bbe7eb25'],
  [2097096, '18d2a015e52cf37753a4e3c6ec987f0db2b3b89a774808aa', 'b0756e3c721a868fc064a5bad5b2638f59177bbb2ffc90020d8791455d698fd6'],
  [2097189, '18b3e4a739282efd8bd4f69a6106c3f4cdd2c92f15625401', '7c73e2f85dc091c31633638f79a345a72aed8a2c9f2ea2d494608cc5b1a450d7'],
] as const;

describe('Tink AES128_GCM_HKDF_1MB', () => {
  it.each(reference)('matches the official Tink Python output for %i bytes and round-trips', async (length, header, digest) => {
    const key = await importKey();
    const plaintext = pattern(length);
    const rng = vi.spyOn(crypto, 'getRandomValues').mockImplementationOnce((target) => {
      (target as Uint8Array).set(fromHex(header).subarray(1));
      return target;
    });
    let ciphertext: Uint8Array<ArrayBuffer>[];
    try {
      ciphertext = await collect(encryptTinkStream(key, source(plaintext), aad));
    } finally {
      rng.mockRestore();
    }
    const bytes = join(ciphertext);
    expect(bytes.length).toBe(tinkCiphertextSize(length));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest);
    expect(join(await collect(decryptTinkStream(key, source(...ciphertext), aad)))).toEqual(Buffer.from(plaintext));
  });

  it('decrypts a captured Tink Python ciphertext and the upstream SHA-256 empty vector', async () => {
    const pythonCiphertext = fromHex('18409456e709723b73a24aa701c61834c29cf291a7a03ba3ae9d83ca5487598b69ecae36592de582c6b2def570bb502d5dc198523642b9338b444430eea2b7aa7be7b4eb74b5399a5c');
    expect(join(await collect(decryptTinkStream(await importKey(), source(pythonCiphertext), aad))))
      .toEqual(Buffer.from(pattern(33)));

    // AES128/HKDF-SHA256 from Tink C++ aes_gcm_hkdf_streaming_test_vectors.cc.
    // The empty single segment has the same encoding with a 64-byte or 1 MiB segment size.
    const key = await importKey(fromHex('6eb56cdc726dfbe5d57f2fcdc6e9345b'));
    const cppCiphertext = fromHex('18be78bce0cab6fd38a9041eea8ab0ffc4cf17e3c00b661d3927f5f79069f41a210fedc40b25648c');
    expect(await collect(decryptTinkStream(key, source(cppCiphertext), new Uint8Array()))).toEqual([new Uint8Array()]);
  });

  it('rejects changed headers, payloads, tags, keys and associated data', async () => {
    const key = await importKey();
    const [header, part] = await collect(encryptTinkStream(key, source(pattern(117)), aad));
    const flipped = (bytes: Uint8Array<ArrayBuffer>, at: number) => {
      const changed = bytes.slice();
      changed[at] ^= 1;
      return changed;
    };
    for (const [head, payload] of [
      [flipped(header, 0), part], [flipped(header, 1), part], [flipped(header, 23), part],
      [header, flipped(part, 21)], [header, flipped(part, part.length - 1)],
    ]) {
      await expect(collect(decryptTinkStream(key, source(head, payload), aad))).rejects.toThrow();
    }
    await expect(collect(decryptTinkStream(key, source(header, part), new Uint8Array()))).rejects.toThrow();
    await expect(collect(decryptTinkStream(await importKey(new Uint8Array(16)), source(header, part), aad))).rejects.toThrow();
  });

  it('rejects truncation, duplication, reordering, trailing bytes and substitution', async () => {
    const key = await importKey();
    const ciphertext = await collect(encryptTinkStream(key, source(pattern(3 * TINK_SEGMENT_SIZE + 51)), aad));
    const [header, first, second, third, last] = ciphertext;
    const other = await collect(encryptTinkStream(key, source(pattern(3 * TINK_SEGMENT_SIZE + 51)), aad));
    expect(other[0]).not.toEqual(header);
    for (const altered of [
      [header], [header, first, second, third], [header, first, second, third, last.subarray(0, -1)],
      [header, first, first, second, third, last], [header, first, third, second, last],
      [header, first, second, other[3], last], [header, first, second, third, last, Uint8Array.of(0)],
      [header, first, new Uint8Array(16)],
    ]) {
      await expect(collect(decryptTinkStream(key, source(...altered), aad))).rejects.toThrow();
    }
  });

  it('requests one bounded range at a time and stops when aborted', async () => {
    const key = await importKey();
    const read = vi.fn(async (_offset: number, length: number) => new Uint8Array(length));
    const controller = new AbortController();
    const stream = encryptTinkStream(key, { size: 500 * TINK_SEGMENT_SIZE, read }, aad, controller.signal);
    expect((await stream.next()).value).toHaveLength(24);
    expect(read).not.toHaveBeenCalled();
    expect((await stream.next()).value).toHaveLength(firstPayload + 16);
    expect(read).toHaveBeenCalledExactlyOnceWith(0, firstPayload, controller.signal);
    controller.abort();
    await expect(stream.next()).rejects.toMatchObject({ name: 'AbortError' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid sizes and short reads without wrapping the segment counter', async () => {
    const key = await importKey();
    const max = (TINK_SEGMENT_SIZE - 16) * 2 ** 32 - 24;
    expect(tinkCiphertextSize(max)).toBe(TINK_SEGMENT_SIZE * 2 ** 32);
    for (const size of [-1, NaN, 0.5, max + 1]) {
      expect(() => tinkCiphertextSize(size)).toThrow(RangeError);
    }
    const read = vi.fn(async () => new Uint8Array());
    await expect(collect(decryptTinkStream(key, { size: TINK_SEGMENT_SIZE * 2 ** 32 + 17, read }, aad)))
      .rejects.toThrow(RangeError);
    expect(read).not.toHaveBeenCalled();
    await expect(collect(encryptTinkStream(key, { size: 1, read }, aad))).rejects.toThrow('Unexpected byte source length');
  });
});
