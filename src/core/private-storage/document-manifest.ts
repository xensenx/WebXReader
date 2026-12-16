import { TINK_STREAM_PROFILE, tinkCiphertextSize, type ByteSource } from '../crypto/tink-streaming.ts';
import type { VaultDocumentContext, VaultDocumentCrypto } from '../crypto/vault-crypto.ts';
import type { StagedDocument, VaultBytes } from './vault-storage.ts';

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const TINK_HEADER_BYTES = 24;
const encoder = new TextEncoder();

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type PrivateMetadata = Readonly<Record<string, JsonValue>>;

export interface DocumentManifest extends StagedDocument {
  readonly version: 1;
  readonly profile: typeof TINK_STREAM_PROFILE;
  readonly plaintextSize: number;
  readonly ciphertextSize: number;
  readonly bodyHeader: readonly number[];
  readonly metadata: PrivateMetadata;
}

export function documentContext(document: StagedDocument): VaultDocumentContext {
  return { version: 1, documentId: document.documentId, generationId: document.generationId };
}

function byteSource(bytes: VaultBytes): ByteSource {
  return {
    size: bytes.byteLength,
    read: async (offset, length) => bytes.subarray(offset, offset + length),
  };
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function encryptPrivateRecord(
  crypto: VaultDocumentCrypto, context: VaultDocumentContext, value: object, signal: AbortSignal,
): Promise<VaultBytes> {
  const json = JSON.stringify(value);
  if (json.length > MAX_MANIFEST_BYTES) throw new Error('Private document metadata is too large.');
  const bytes = encoder.encode(json);
  try {
    if (bytes.byteLength > MAX_MANIFEST_BYTES) throw new Error('Private document metadata is too large.');
    const ciphertext = new Uint8Array(tinkCiphertextSize(bytes.byteLength));
    let offset = 0;
    for await (const part of crypto.encrypt(byteSource(bytes), context, signal)) {
      ciphertext.set(part, offset);
      offset += part.byteLength;
    }
    return ciphertext;
  } finally {
    bytes.fill(0);
  }
}

export async function decryptPrivateRecord(
  crypto: VaultDocumentCrypto, context: VaultDocumentContext, ciphertext: VaultBytes, signal: AbortSignal,
): Promise<unknown> {
  if (ciphertext.byteLength > tinkCiphertextSize(MAX_MANIFEST_BYTES)) throw new Error('Private document manifest is too large.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let json = '';
  let length = 0;
  for await (const part of crypto.decrypt(byteSource(ciphertext), context, signal)) {
    try {
      length += part.byteLength;
      if (length > MAX_MANIFEST_BYTES) throw new Error('Private document manifest is too large.');
      json += decoder.decode(part, { stream: true });
    } finally {
      part.fill(0);
    }
  }
  try {
    return JSON.parse(json + decoder.decode());
  } catch {
    throw new Error('Malformed encrypted private record.');
  }
}

export function encryptManifest(crypto: VaultDocumentCrypto, manifest: DocumentManifest, signal: AbortSignal): Promise<VaultBytes> {
  return encryptPrivateRecord(crypto, { ...documentContext(manifest), purpose: 'manifest' }, manifest, signal);
}

export async function decryptManifest(
  crypto: VaultDocumentCrypto, document: StagedDocument, ciphertext: VaultBytes, signal: AbortSignal,
): Promise<DocumentManifest> {
  const value = await decryptPrivateRecord(crypto, { ...documentContext(document), purpose: 'manifest' }, ciphertext, signal);
  if (!object(value) || value.version !== 1 || value.profile !== TINK_STREAM_PROFILE ||
      value.documentId !== document.documentId || value.generationId !== document.generationId ||
      typeof value.plaintextSize !== 'number' || value.ciphertextSize !== tinkCiphertextSize(value.plaintextSize) ||
      !Array.isArray(value.bodyHeader) || value.bodyHeader.length !== TINK_HEADER_BYTES || value.bodyHeader[0] !== TINK_HEADER_BYTES ||
      !value.bodyHeader.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255) || !object(value.metadata)) {
    throw new Error('Malformed or unsupported private document manifest.');
  }
  return value as unknown as DocumentManifest;
}
