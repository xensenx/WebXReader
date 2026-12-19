import { TINK_STREAM_PROFILE, tinkCiphertextSize, type ByteSource } from '../crypto/tink-streaming.ts';
import {
  createVault, generateVaultObjectId, replaceVaultCredential, unlockVault,
  type RecoveryAnswer, type VaultCredential, type VaultDocumentCrypto, type VaultHeader,
} from '../crypto/vault-crypto.ts';
import { decryptManifest, decryptPrivateRecord, documentContext, encryptManifest, encryptPrivateRecord, type DocumentManifest, type PrivateMetadata } from './document-manifest.ts';
import {
  browserVaultLock, isVaultObjectId, VaultConflictError,
  type StagedDocument, type VaultBytes, type VaultExclusiveLock, type VaultStorage,
} from './vault-storage.ts';

interface VaultSessionOptions {
  readonly signal?: AbortSignal;
  readonly exclusiveLock?: VaultExclusiveLock;
}

interface Access {
  readonly crypto: VaultDocumentCrypto;
  readonly header: VaultHeader;
  readonly signal: AbortSignal;
}

export interface PrivateDocumentInfo {
  readonly id: string;
  readonly size: number;
  readonly metadata: PrivateMetadata;
}

/** Borrow a verified segment for the callback. The vault wipes its buffer on return or cancellation. */
export type DocumentChunkConsumer = (bytes: VaultBytes, signal: AbortSignal) => void | Promise<void>;

export interface PrivateDocumentReadback {
  info: PrivateDocumentInfo;
  signal: AbortSignal;
  read(consume: DocumentChunkConsumer): Promise<void>;
  readState(): Promise<PrivateMetadata>;
}

export class UnpublishedStageCleanupError extends Error {
  constructor(cause: unknown) {
    super('The encrypted staging data could not be cleared.', { cause });
  }
}

export interface RetainedVaultSession {
  resume(): VaultSession;
  dispose(): void;
}

function abortable<T>(signal: AbortSignal, operation: () => Promise<T> | T): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    // Observe a late rejection from a caller that continues after abort.
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** In-memory authorization. The storage connection and credential prompts have independent lifetimes. */
export class VaultSession {
  readonly #storage: VaultStorage;
  readonly #exclusive: VaultExclusiveLock;
  readonly #controller = new AbortController();
  #header: VaultHeader;
  #crypto: VaultDocumentCrypto | undefined;

  private constructor(storage: VaultStorage, header: VaultHeader, crypto: VaultDocumentCrypto, exclusive: VaultExclusiveLock) {
    this.#storage = storage;
    this.#header = header;
    this.#crypto = crypto;
    this.#exclusive = exclusive;
  }

  static async initialize(
    storage: VaultStorage, password: string, recovery: readonly RecoveryAnswer[], options: VaultSessionOptions = {},
  ): Promise<VaultSession> {
    const { signal = new AbortController().signal, exclusiveLock = browserVaultLock } = options;
    // A setup request submitted against a configured vault cannot wait behind a reset and create a new vault.
    if (await storage.readHeader(signal)) throw new VaultConflictError();
    const session = await exclusiveLock('credentials', signal, async () => {
      if (await storage.readHeader(signal)) throw new VaultConflictError();
      const { header, documents } = await createVault(password, recovery, signal);
      await storage.initializeHeader(header, signal);
      signal.throwIfAborted();
      return new VaultSession(storage, header, documents, exclusiveLock);
    });
    if (signal.aborted) {
      session.lock();
      signal.throwIfAborted();
    }
    return session;
  }

  static async unlock(storage: VaultStorage, credential: VaultCredential, options: VaultSessionOptions = {}): Promise<VaultSession> {
    const { signal, exclusiveLock = browserVaultLock } = options;
    const header = await storage.readHeader(signal);
    if (!header) throw new Error('The private vault has not been initialized.');
    const documents = await unlockVault(header, credential, signal);
    await storage.checkHeader(header, signal);
    signal?.throwIfAborted();
    return new VaultSession(storage, header, documents, exclusiveLock);
  }

  /** Password proof is always fresh. The credentials lock excludes concurrent credential changes and Moves. */
  static async reset(
    storage: VaultStorage,
    password: string,
    options: VaultSessionOptions & { expectedVaultId: string; expectedRevision?: number; onVerified?: () => void },
  ): Promise<void> {
    const { signal = new AbortController().signal, exclusiveLock = browserVaultLock, expectedVaultId, expectedRevision } = options;
    const matchesTarget = (header: VaultHeader | undefined): header is VaultHeader =>
      !!header && header.vaultId === expectedVaultId && (expectedRevision === undefined || header.revision === expectedRevision);
    if (!matchesTarget(await storage.readHeader(signal))) throw new VaultConflictError();
    await exclusiveLock('credentials', signal, async () => {
      const header = await storage.readHeader(signal);
      if (!matchesTarget(header)) throw new VaultConflictError();
      await unlockVault(header, { kind: 'password', password }, signal);
      signal.throwIfAborted();
      // Recheck before emitting 'revoking' so a header swap outside the lock cannot revoke a replacement vault.
      await storage.checkHeader(header, signal);
      signal.throwIfAborted();
      options.onVerified?.();
      // Once the confirmed reset starts, let its atomic transaction finish even if the dialog closes.
      await storage.clearVault(header);
    });
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get vaultId(): string {
    this.signal.throwIfAborted();
    return this.#header.vaultId;
  }

  get credentialRevision(): number {
    this.signal.throwIfAborted();
    return this.#header.revision;
  }

  lock(): void {
    this.#crypto = undefined;
    this.#controller.abort(new DOMException('The private vault is locked.', 'AbortError'));
  }

  /** Revoke the current operation lifetime and retain a one-shot, operation-free credential capability. */
  suspend(): RetainedVaultSession {
    this.signal.throwIfAborted();
    let crypto = this.#crypto;
    if (!crypto) throw new DOMException('The private vault is locked.', 'AbortError');
    const storage = this.#storage;
    const exclusive = this.#exclusive;
    const header = this.#header;
    this.lock();
    return {
      resume() {
        if (!crypto) throw new DOMException('The retained vault is locked.', 'AbortError');
        const session = new VaultSession(storage, header, crypto, exclusive);
        crypto = undefined;
        return session;
      },
      dispose() { crypto = undefined; },
    };
  }

  #access(signal?: AbortSignal): Access {
    const combined = signal ? AbortSignal.any([this.signal, signal]) : this.signal;
    combined.throwIfAborted();
    const crypto = this.#crypto;
    if (!crypto) throw new DOMException('The private vault is locked.', 'AbortError');
    return { crypto, header: this.#header, signal: combined };
  }

  #check({ signal, header }: Access): void {
    signal.throwIfAborted();
    if (header !== this.#header) throw new VaultConflictError();
  }

  async checkAccess(signal?: AbortSignal): Promise<void> {
    const access = this.#access(signal);
    await this.#storage.checkHeader(access.header, access.signal);
    this.#check(access);
  }

  async replaceCredential(
    expectedRevision: number, authorization: VaultCredential, replacement: VaultCredential, signal?: AbortSignal,
  ): Promise<number> {
    const access = this.#access(signal);
    if (expectedRevision !== access.header.revision) throw new VaultConflictError();
    const revision = await this.#exclusive('credentials', access.signal, async () => {
      this.#check(access);
      await this.#storage.checkHeader(access.header, access.signal);
      const next = await replaceVaultCredential(access.header, authorization, replacement, access.signal);
      await this.#storage.replaceHeader(access.header, next, access.signal);
      this.#check(access);
      this.#header = next;
      return next.revision;
    });
    access.signal.throwIfAborted();
    return revision;
  }

  async cleanupOrphans(signal?: AbortSignal): Promise<number> {
    const access = this.#access(signal);
    const removed = await this.#exclusive('staging', access.signal, async () => {
      this.#check(access);
      return this.#storage.cleanStages(access.header, access.signal);
    });
    this.#check(access);
    return removed;
  }

  async createDocument(source: ByteSource, metadata: PrivateMetadata, signal?: AbortSignal): Promise<string> {
    const document = await this.#createDocument(source, metadata, signal);
    this.signal.throwIfAborted();
    signal?.throwIfAborted();
    return document.documentId;
  }

  async createVerifiedDocument(source: ByteSource, metadata: PrivateMetadata,
    verify: (readback: PrivateDocumentReadback) => Promise<void>, signal: AbortSignal): Promise<StagedDocument> {
    return this.#createDocument(source, metadata, signal, verify);
  }

  async #createDocument(source: ByteSource, metadata: PrivateMetadata, signal?: AbortSignal,
    verify?: (readback: PrivateDocumentReadback) => Promise<void>): Promise<StagedDocument> {
    const access = this.#access(signal);
    const size = source.size;
    const ciphertextSize = tinkCiphertextSize(size);
    const stableSource: ByteSource = {
      size,
      read: (offset, length, operationSignal = access.signal) =>
        abortable(operationSignal, () => source.read(offset, length, operationSignal)),
    };
    return this.#exclusive('staging', access.signal, async () => {
      this.#check(access);
      await this.#storage.cleanStages(access.header, access.signal);
      const stage = { documentId: generateVaultObjectId(), generationId: generateVaultObjectId() };
      await this.#storage.beginStage(access.header, stage, access.signal);
      try {
        let offset = 0;
        let chunkCount = 0;
        let bodyHeader: number[] = [];
        for await (const ciphertext of access.crypto.encrypt(stableSource, documentContext(stage), access.signal)) {
          this.#check(access);
          if (offset === 0) bodyHeader = Array.from(ciphertext);
          await this.#storage.writeStageChunk(access.header, stage, offset, ciphertext, access.signal);
          offset += ciphertext.byteLength;
          chunkCount++;
        }
        if (offset !== ciphertextSize) throw new Error('Incomplete private document ciphertext.');

        const manifest = await encryptManifest(access.crypto, {
          ...stage, version: 1, profile: TINK_STREAM_PROFILE, plaintextSize: size, ciphertextSize, bodyHeader, metadata,
        }, access.signal);
        const verified = await decryptManifest(access.crypto, stage, manifest, access.signal);
        if (verify) {
          let body: Promise<void> | undefined;
          await verify({
            info: { id: stage.documentId, size: verified.plaintextSize, metadata: verified.metadata },
            signal: access.signal,
            read: (consume) => body ??= this.#readBody(access, verified, consume),
            // Transferred reading state is in the sidecar. An unpublished generation has no reader overlay.
            readState: async () => ({}),
          });
          if (!body) throw new Error('The staged document was not read back.');
          await body;
        } else await this.#readBody(access, verified);
        this.#check(access);
        await this.#storage.publishStage(access.header, stage, manifest, chunkCount, access.signal);
        return stage;
      } catch (failure) {
        try {
          await this.#storage.discardStage(access.header.vaultId, stage);
        } catch {
          // The durable staging row lets the next authorized writer recover.
          if (verify) throw new UnpublishedStageCleanupError(failure);
        }
        throw failure;
      }
    });
  }

  async listDocumentIds(signal?: AbortSignal): Promise<string[]> {
    const access = this.#access(signal);
    const ids = await this.#storage.listDocumentIds(access.header, access.signal);
    this.#check(access);
    return ids;
  }

  async #libraryState(access: Access): Promise<PrivateMetadata> {
    const ciphertext = await this.#storage.readLibraryState(access.header, access.signal);
    if (!ciphertext) return {};
    const context = { version: 1, purpose: 'library-state', documentId: access.header.vaultId, generationId: access.header.vaultId } as const;
    const record = await decryptPrivateRecord(access.crypto, context, ciphertext, access.signal);
    if (!record || typeof record !== 'object' || !('version' in record) || record.version !== 1 ||
      !('data' in record) || !record.data || typeof record.data !== 'object' || Array.isArray(record.data)) {
      throw new Error('Malformed private library state.');
    }
    return record.data as PrivateMetadata;
  }

  async readLibraryState(signal?: AbortSignal): Promise<PrivateMetadata> {
    const access = this.#access(signal);
    const state = await this.#libraryState(access);
    this.#check(access);
    return state;
  }

  async updateLibraryState<T>(update: (current: PrivateMetadata, ids: readonly string[]) => Promise<{ data: PrivateMetadata; result: T }> | { data: PrivateMetadata; result: T }, signal?: AbortSignal): Promise<T> {
    const access = this.#access(signal);
    return this.#exclusive('library', access.signal, async () => {
      const current = await this.#libraryState(access);
      const ids = await this.#storage.listDocumentIds(access.header, access.signal);
      this.#check(access);
      const { data, result } = await update(current, ids);
      this.#check(access);
      const context = { version: 1, purpose: 'library-state', documentId: access.header.vaultId, generationId: access.header.vaultId } as const;
      const ciphertext = await encryptPrivateRecord(access.crypto, context, { version: 1, data }, access.signal);
      this.#check(access);
      await this.#storage.writeLibraryState(access.header, ciphertext, access.signal);
      this.#check(access);
      return result;
    });
  }

  async getDocumentInfo(documentId: string, signal?: AbortSignal): Promise<PrivateDocumentInfo | undefined> {
    const access = this.#access(signal);
    const manifest = await this.#loadManifest(access, documentId);
    this.#check(access);
    if (!manifest) return undefined;
    await this.#checkDocument(access, manifest);
    this.#check(access);
    return { id: documentId, size: manifest.plaintextSize, metadata: manifest.metadata };
  }

  async readDocument(documentId: string, consume: DocumentChunkConsumer, signal?: AbortSignal): Promise<void> {
    const access = this.#access(signal);
    const manifest = await this.#loadManifest(access, documentId);
    if (!manifest) throw new Error('Private document not found.');
    await this.#readBody(access, manifest, consume);
    await this.#checkDocument(access, manifest);
    this.#check(access);
  }

  async #readerState(access: Access, manifest: DocumentManifest): Promise<PrivateMetadata> {
    const ciphertext = await this.#storage.readReaderState(access.header, manifest, access.signal);
    if (!ciphertext) return {};
    const record = await decryptPrivateRecord(access.crypto, { ...documentContext(manifest), purpose: 'reader-state' }, ciphertext, access.signal);
    if (!record || typeof record !== 'object' || !('version' in record) || record.version !== 1
      || !('data' in record) || !record.data || typeof record.data !== 'object' || Array.isArray(record.data)) {
      throw new Error('Malformed private reader state.');
    }
    return record.data as PrivateMetadata;
  }

  async readReaderState(documentId: string, signal?: AbortSignal): Promise<PrivateMetadata> {
    const access = this.#access(signal);
    const manifest = await this.#loadManifest(access, documentId);
    if (!manifest) throw new Error('Private document not found.');
    const state = await this.#readerState(access, manifest);
    this.#check(access);
    return state;
  }

  /** Serialize read-modify-write across tabs without rewriting the book or its manifest. */
  async updateReaderState(documentId: string, update: (current: PrivateMetadata) => PrivateMetadata, signal?: AbortSignal): Promise<void> {
    const access = this.#access(signal);
    if (!isVaultObjectId(documentId)) throw new Error('Malformed private document identifier.');
    await this.#exclusive(`document:${documentId}`, access.signal, async () => {
      const manifest = await this.#loadManifest(access, documentId);
      if (!manifest) throw new Error('Private document not found.');
      const current = await this.#readerState(access, manifest);
      this.#check(access);
      const data = update(current);
      if (data === current) return;
      const context = { ...documentContext(manifest), purpose: 'reader-state' } as const;
      const ciphertext = await encryptPrivateRecord(access.crypto, context, { version: 1, data }, access.signal);
      this.#check(access);
      await this.#storage.writeReaderState(access.header, manifest, ciphertext, access.signal);
      this.#check(access);
    });
  }

  async deleteDocument(documentId: string, signal?: AbortSignal): Promise<boolean> {
    const access = this.#access(signal);
    if (!isVaultObjectId(documentId)) throw new Error('Malformed private document identifier.');
    return this.#exclusive(`document:${documentId}`, access.signal, async () => {
      const manifest = await this.#loadManifest(access, documentId);
      this.#check(access);
      if (!manifest) return false;
      // Authenticate ownership before deleting a generation referenced by an untrusted record.
      const removed = await this.#storage.deleteDocument(access.header, manifest, access.signal);
      this.#check(access);
      return removed;
    });
  }

  /** Reauthenticate the exact published generation and fence the dependent commit. */
  async withVerifiedDocument<T>(document: StagedDocument,
    commit: (readerStateChanged: boolean, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal): Promise<T> {
    const access = this.#access(signal);
    const { documentId, generationId } = document;
    if (!isVaultObjectId(documentId)) throw new Error('Malformed private document identifier.');
    return this.#exclusive(`document:${documentId}`, access.signal, async () => {
      const manifest = await this.#loadManifest(access, documentId);
      if (!manifest || manifest.generationId !== generationId) throw new Error('The published private document changed.');
      await this.#readBody(access, manifest);
      const readerStateChanged = Object.keys(await this.#readerState(access, manifest)).length > 0;
      return this.#exclusive('credentials', access.signal, async () => {
        await this.#checkDocument(access, manifest);
        this.#check(access);
        return commit(readerStateChanged, access.signal);
      });
    });
  }

  async #loadManifest(access: Access, documentId: string): Promise<DocumentManifest | undefined> {
    if (!isVaultObjectId(documentId)) throw new Error('Malformed private document identifier.');
    const stored = await this.#storage.readDocument(access.header, documentId, access.signal);
    this.#check(access);
    if (!stored) return undefined;
    return decryptManifest(access.crypto, { documentId, generationId: stored.generationId }, stored.manifest, access.signal);
  }

  async #checkDocument(access: Access, manifest: DocumentManifest): Promise<void> {
    const exists = await this.#storage.hasDocumentGeneration(access.header, manifest, access.signal);
    if (!exists) throw new Error('Private document generation changed.');
  }

  async #readBody(access: Access, manifest: DocumentManifest, consume?: DocumentChunkConsumer): Promise<void> {
    const { signal } = access;
    const encryptedSource: ByteSource = {
      size: manifest.ciphertextSize,
      read: async (offset, length) => {
        const chunk = await this.#storage.readChunk(access.header, manifest.generationId, offset, signal);
        this.#check(access);
        if (chunk?.byteLength !== length ||
            (offset === 0 && !manifest.bodyHeader.every((byte, index) => byte === chunk[index]))) {
          throw new Error('Missing or changed private ciphertext segment.');
        }
        return chunk;
      },
    };
    let size = 0;
    for await (const bytes of access.crypto.decrypt(encryptedSource, documentContext(manifest), signal)) {
      const wipe = () => { bytes.fill(0); };
      signal.addEventListener('abort', wipe, { once: true });
      try {
        this.#check(access);
        size += bytes.byteLength;
        if (consume) {
          await abortable(signal, () => {
            this.#check(access);
            return consume(bytes, signal);
          });
        }
      } finally {
        signal.removeEventListener('abort', wipe);
        wipe();
      }
    }
    this.#check(access);
    if (size !== manifest.plaintextSize) throw new Error('Private document size failed validation.');
  }
}
