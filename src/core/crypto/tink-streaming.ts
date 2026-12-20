/**
 * Raw Tink AES128_GCM_HKDF_1MB ciphertext, without a keyset or outer framing.
 * https://developers.google.com/tink/streaming-aead/aes_gcm_hkdf_streaming
 */
export const TINK_STREAM_PROFILE = 'AES128_GCM_HKDF_1MB';
export const TINK_SEGMENT_SIZE = 1024 * 1024;

const SALT_SIZE = 16;
const NONCE_PREFIX_SIZE = 7;
const HEADER_SIZE = 1 + SALT_SIZE + NONCE_PREFIX_SIZE;
const TAG_SIZE = 16;
const FIRST_PAYLOAD_SIZE = TINK_SEGMENT_SIZE - HEADER_SIZE - TAG_SIZE;
const PAYLOAD_SIZE = TINK_SEGMENT_SIZE - TAG_SIZE;
const MAX_SEGMENTS = 2 ** 32;
const MAX_PLAINTEXT_SIZE = MAX_SEGMENTS * PAYLOAD_SIZE - HEADER_SIZE;

/** A stable byte sequence. Read exactly the requested range without prefetching the rest. */
export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
}

export function blobByteSource(blob: Blob): ByteSource {
  return {
    size: blob.size,
    async read(offset, length) {
      return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
    },
  };
}

async function readExactly(source: ByteSource, offset: number, length: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const bytes = await source.read(offset, length, signal);
  signal?.throwIfAborted();
  if (bytes.byteLength !== length) throw new Error('Unexpected byte source length.');
  return bytes;
}

function deriveStreamKey(key: CryptoKey, header: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, usage: KeyUsage) {
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: header.subarray(1, 1 + SALT_SIZE), info },
    key, { name: 'AES-GCM', length: 128 }, false, [usage],
  );
}

function segmentParams(header: Uint8Array<ArrayBuffer>, index: number, isLast: boolean): AesGcmParams {
  const iv = new Uint8Array(12);
  iv.set(header.subarray(1 + SALT_SIZE));
  new DataView(iv.buffer).setUint32(NONCE_PREFIX_SIZE, index, false);
  iv[11] = isLast ? 1 : 0;
  return { name: 'AES-GCM', iv, tagLength: 128 };
}

function plaintextSegmentCount(size: number) {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_PLAINTEXT_SIZE) {
    throw new RangeError('Invalid Tink plaintext length.');
  }
  return 1 + Math.ceil(Math.max(0, size - FIRST_PAYLOAD_SIZE) / PAYLOAD_SIZE);
}

export function tinkCiphertextSize(plaintextSize: number): number {
  return HEADER_SIZE + plaintextSize + plaintextSegmentCount(plaintextSize) * TAG_SIZE;
}

/**
 * Yield the header followed by authenticated segments. Start a fresh stream for
 * every write and retry. A consumer should publish output only after completion.
 */
export async function* encryptTinkStream(
  key: CryptoKey, source: ByteSource, associatedData: Uint8Array<ArrayBuffer>, signal?: AbortSignal,
): AsyncGenerator<Uint8Array<ArrayBuffer>, void> {
  const size = source.size;
  const count = plaintextSegmentCount(size);
  signal?.throwIfAborted();

  const header = new Uint8Array(HEADER_SIZE);
  header[0] = HEADER_SIZE;
  crypto.getRandomValues(header.subarray(1));
  const streamKey = await deriveStreamKey(key, header, associatedData, 'encrypt');
  signal?.throwIfAborted();
  yield header.slice();

  let offset = 0;
  for (let index = 0; index < count; index++) {
    const length = Math.min(index === 0 ? FIRST_PAYLOAD_SIZE : PAYLOAD_SIZE, size - offset);
    const plaintext = await readExactly(source, offset, length, signal);
    const ciphertext = await crypto.subtle.encrypt(segmentParams(header, index, index === count - 1), streamKey, plaintext);
    signal?.throwIfAborted();
    yield new Uint8Array(ciphertext);
    offset += length;
  }
}

/**
 * Each yielded segment is authenticated. The consumer must reach the end to
 * authenticate the whole document, and discard partial results on error.
 */
export async function* decryptTinkStream(
  key: CryptoKey, source: ByteSource, associatedData: Uint8Array<ArrayBuffer>, signal?: AbortSignal,
): AsyncGenerator<Uint8Array<ArrayBuffer>, void> {
  const size = source.size;
  const count = Math.ceil(size / TINK_SEGMENT_SIZE);
  const lastSize = size - (count - 1) * TINK_SEGMENT_SIZE;
  if (!Number.isSafeInteger(size) || size < HEADER_SIZE + TAG_SIZE || count > MAX_SEGMENTS ||
      (count > 1 && lastSize <= TAG_SIZE)) {
    throw new RangeError('Invalid Tink ciphertext length.');
  }

  const header = (await readExactly(source, 0, HEADER_SIZE, signal)).slice();
  if (header[0] !== HEADER_SIZE) throw new Error('Invalid Tink ciphertext header.');
  const streamKey = await deriveStreamKey(key, header, associatedData, 'decrypt');

  let offset = HEADER_SIZE;
  for (let index = 0; index < count; index++) {
    // Ciphertext segment boundaries include the header in the first segment.
    const length = Math.min(TINK_SEGMENT_SIZE - (index === 0 ? HEADER_SIZE : 0), size - offset);
    const ciphertext = await readExactly(source, offset, length, signal);
    const plaintext = new Uint8Array(await crypto.subtle.decrypt(
      segmentParams(header, index, index === count - 1), streamKey, ciphertext,
    ));
    if (signal?.aborted) {
      plaintext.fill(0);
      signal.throwIfAborted();
    }
    yield plaintext;
    offset += length;
  }
}
