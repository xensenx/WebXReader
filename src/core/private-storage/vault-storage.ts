import type { VaultHeader } from '../crypto/vault-crypto.ts';

export type VaultBytes = Uint8Array<ArrayBuffer>;

export interface StagedDocument {
  readonly documentId: string;
  readonly generationId: string;
}

export interface StoredDocument {
  readonly generationId: string;
  readonly manifest: VaultBytes;
}

export class VaultConflictError extends Error {
  constructor() {
    super('The private vault header changed. Refresh or unlock again.');
    this.name = 'VaultConflictError';
  }
}

export function sameVaultHeader(first: VaultHeader, second: VaultHeader): boolean {
  // The crypto parser reconstructs both headers in canonical field order.
  return JSON.stringify(first) === JSON.stringify(second);
}

export function isVaultObjectId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 32 && !/[^0-9a-f]/.test(value);
}

/** Ciphertext-only backend. Every fenced operation compares the complete expected header in its transaction. */
export interface VaultStorage {
  readHeader(signal?: AbortSignal): Promise<VaultHeader | undefined>;
  initializeHeader(header: VaultHeader, signal?: AbortSignal): Promise<void>;
  replaceHeader(expected: VaultHeader, replacement: VaultHeader, signal?: AbortSignal): Promise<void>;
  checkHeader(expected: VaultHeader, signal?: AbortSignal): Promise<void>;
  clearVault(expected: VaultHeader, signal?: AbortSignal): Promise<void>;
  readLibraryState(expected: VaultHeader, signal: AbortSignal): Promise<VaultBytes | undefined>;
  writeLibraryState(expected: VaultHeader, data: VaultBytes, signal: AbortSignal): Promise<void>;
  beginStage(expected: VaultHeader, stage: StagedDocument, signal: AbortSignal): Promise<void>;
  writeStageChunk(expected: VaultHeader, stage: StagedDocument, offset: number, ciphertext: VaultBytes, signal: AbortSignal): Promise<void>;
  readChunk(expected: VaultHeader, generationId: string, offset: number, signal: AbortSignal): Promise<VaultBytes | undefined>;
  publishStage(expected: VaultHeader, stage: StagedDocument, manifest: VaultBytes, chunkCount: number, signal: AbortSignal): Promise<void>;
  // Hold the writer lock during cleanup; discardStage may run after the session has been revoked.
  discardStage(vaultId: string, stage: StagedDocument): Promise<void>;
  cleanStages(expected: VaultHeader, signal: AbortSignal): Promise<number>;
  listDocumentIds(expected: VaultHeader, signal: AbortSignal): Promise<string[]>;
  readDocument(expected: VaultHeader, documentId: string, signal: AbortSignal): Promise<StoredDocument | undefined>;
  hasDocumentGeneration(expected: VaultHeader, document: StagedDocument, signal: AbortSignal): Promise<boolean>;
  readReaderState(expected: VaultHeader, document: StagedDocument, signal: AbortSignal): Promise<VaultBytes | undefined>;
  writeReaderState(expected: VaultHeader, document: StagedDocument, data: VaultBytes, signal: AbortSignal): Promise<void>;
  deleteDocument(expected: VaultHeader, document: StagedDocument, signal: AbortSignal): Promise<boolean>;
}

export type VaultLockName = 'staging' | 'credentials' | 'library' | `document:${string}`;
export type VaultExclusiveLock = <T>(name: VaultLockName, signal: AbortSignal, operation: () => Promise<T>) => Promise<T>;

export const browserVaultLock: VaultExclusiveLock = (name, signal, operation) => {
  const locks = globalThis.navigator?.locks;
  if (!locks) throw new Error('Cross-tab coordination is unavailable for this private vault operation.');
  return locks.request(`webxreader-private-vault:${name}`, { signal }, operation);
};
