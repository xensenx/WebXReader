import { parseVaultHeader, type VaultHeader } from '../crypto/vault-crypto.ts';
import { normalizePrivateRetention, type PrivateRetention } from './retention';
import {
  isVaultObjectId, sameVaultHeader, VaultConflictError,
  type StagedDocument, type StoredDocument, type VaultBytes, type VaultStorage,
} from './vault-storage.ts';

export const PRIVATE_VAULT_DB_NAME = 'webxreader-private-vault';
const DB_VERSION = 2;
const HEADER_KEY = 'header';
const RETENTION_KEY = 'retention';
const LIBRARY_KEY = 'library';
const STORES = ['control', 'documents', 'staging', 'chunks', 'readerState'] as const;
type StoreName = (typeof STORES)[number];

interface Transaction<T> {
  store(name: StoreName): IDBObjectStore;
  read<R>(request: IDBRequest<R>, receive: (result: R) => void): void;
  result(value: T): void;
}

function transaction<T>(
  db: IDBDatabase, stores: StoreName[], mode: IDBTransactionMode, signal: AbortSignal | undefined,
  work: (tx: Transaction<T>) => void,
  returnCommittedResult = false,
): Promise<T> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
    let result: T;
    let error: unknown;
    const abort = () => {
      try {
        tx.abort();
      } catch {
        // A transaction that has already finished cannot be aborted.
      }
    };
    const cleanup = () => signal?.removeEventListener('abort', abort);
    tx.oncomplete = () => {
      cleanup();
      if (signal?.aborted && !returnCommittedResult) reject(signal.reason);
      else resolve(result);
    };
    tx.onabort = () => {
      cleanup();
      reject(error ?? tx.error ?? signal?.reason ?? new Error('Private vault transaction aborted.'));
    };
    signal?.addEventListener('abort', abort, { once: true });

    const run = (operation: () => void) => {
      try {
        signal?.throwIfAborted();
        operation();
      } catch (failure) {
        error = failure;
        abort();
      }
    };

    // Schedule every dependent request within an active IndexedDB callback.
    run(() => work({
      store: (name) => tx.objectStore(name),
      read: (request, receive) => { request.onsuccess = () => run(() => receive(request.result)); },
      result: (value) => { result = value; },
    }));
  });
}

function generationRange(generationId: string): IDBKeyRange {
  if (!isVaultObjectId(generationId)) throw new Error('Malformed private vault generation identifier.');
  return IDBKeyRange.bound([generationId, 0], [generationId, Number.MAX_SAFE_INTEGER]);
}

function parseDocument(value: unknown): StoredDocument | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || !('generationId' in value) ||
      !isVaultObjectId(value.generationId) || !('manifest' in value) || !(value.manifest instanceof Uint8Array)) {
    throw new Error('Malformed private document record.');
  }
  return value as StoredDocument;
}

/** Explicitly opened and closed by the owner. Connections are separate from ordinary WebXReader storage. */
export class IndexedDbVaultStorage implements VaultStorage {
  readonly #db: IDBDatabase;

  constructor(db: IDBDatabase) {
    this.#db = db;
  }

  close(): void {
    this.#db.close();
  }

  #fenced<T>(
    expected: VaultHeader, stores: StoreName[], mode: IDBTransactionMode, signal: AbortSignal | undefined,
    work: (tx: Transaction<T>) => void,
    returnCommittedResult = false,
  ): Promise<T> {
    return transaction(this.#db, ['control', ...stores], mode, signal, (tx) => {
      tx.read(tx.store('control').get(HEADER_KEY), (stored) => {
        if (stored === undefined || !sameVaultHeader(parseVaultHeader(stored), expected)) throw new VaultConflictError();
        work(tx);
      });
    }, returnCommittedResult);
  }

  readHeader(signal?: AbortSignal): Promise<VaultHeader | undefined> {
    return transaction(this.#db, ['control'], 'readonly', signal, (tx) => {
      tx.read(tx.store('control').get(HEADER_KEY), (stored) => {
        tx.result(stored === undefined ? undefined : parseVaultHeader(stored));
      });
    });
  }

  initializeHeader(header: VaultHeader, signal?: AbortSignal): Promise<void> {
    const initial = parseVaultHeader(header);
    if (initial.revision !== 1) throw new VaultConflictError();
    return transaction(this.#db, ['control'], 'readwrite', signal, (tx) => {
      const control = tx.store('control');
      tx.read(control.getKey(HEADER_KEY), (existing) => {
        if (existing !== undefined) throw new VaultConflictError();
        control.add(initial, HEADER_KEY);
      });
    });
  }

  replaceHeader(expected: VaultHeader, replacement: VaultHeader, signal?: AbortSignal): Promise<void> {
    const next = parseVaultHeader(replacement);
    if (next.vaultId !== expected.vaultId || next.revision !== expected.revision + 1) throw new VaultConflictError();
    return this.#fenced(expected, [], 'readwrite', signal, (tx) => { tx.store('control').put(next, HEADER_KEY); });
  }

  checkHeader(expected: VaultHeader, signal?: AbortSignal): Promise<void> {
    return this.#fenced(expected, [], 'readonly', signal, () => {});
  }

  readConfiguration(signal?: AbortSignal): Promise<{ header: VaultHeader; retention: PrivateRetention } | undefined> {
    return transaction(this.#db, ['control'], 'readonly', signal, (tx) => {
      const control = tx.store('control');
      tx.read(control.get(HEADER_KEY), (stored) => {
        if (stored === undefined) return;
        const header = parseVaultHeader(stored);
        tx.read(control.get(RETENTION_KEY), (value) => tx.result({ header, retention: normalizePrivateRetention(value) }));
      });
    });
  }

  async setRetention(vaultId: string, retention: PrivateRetention, signal?: AbortSignal): Promise<void> {
    await transaction(this.#db, ['control'], 'readwrite', signal, (tx) => {
      const control = tx.store('control');
      tx.read(control.get(HEADER_KEY), (stored) => {
        if (stored === undefined || parseVaultHeader(stored).vaultId !== vaultId) throw new VaultConflictError();
        control.put(normalizePrivateRetention(retention), RETENTION_KEY);
      });
    });
  }

  /** Clear the header and every ciphertext store in one transaction. Keep the empty schema. */
  clearVault(expected: VaultHeader, signal?: AbortSignal): Promise<void> {
    return this.#fenced(expected, STORES.filter((name) => name !== 'control'), 'readwrite', signal, (tx) => {
      for (const name of STORES) tx.store(name).clear();
    });
  }

  readLibraryState(expected: VaultHeader, signal: AbortSignal): Promise<VaultBytes | undefined> {
    return this.#fenced(expected, [], 'readonly', signal, (tx) => {
      tx.read(tx.store('control').get(LIBRARY_KEY), (value: unknown) => {
        if (value !== undefined && !(value instanceof Uint8Array)) throw new Error('Malformed private library state.');
        tx.result(value as VaultBytes | undefined);
      });
    });
  }

  writeLibraryState(expected: VaultHeader, data: VaultBytes, signal: AbortSignal): Promise<void> {
    return this.#fenced(expected, [], 'readwrite', signal, (tx) => { tx.store('control').put(data, LIBRARY_KEY); });
  }

  beginStage(expected: VaultHeader, stage: StagedDocument, signal: AbortSignal): Promise<void> {
    if (!isVaultObjectId(stage.documentId)) throw new Error('Malformed private document identifier.');
    const range = generationRange(stage.generationId);
    return this.#fenced(expected, ['staging', 'chunks'], 'readwrite', signal, (tx) => {
      tx.read(tx.store('chunks').getKey(range), (existing) => {
        if (existing !== undefined) throw new Error('Private vault generation identifier already in use.');
        tx.store('staging').add(stage.documentId, stage.generationId);
      });
    }, true);
  }

  writeStageChunk(expected: VaultHeader, stage: StagedDocument, offset: number, ciphertext: VaultBytes, signal: AbortSignal): Promise<void> {
    return this.#fenced(expected, ['staging', 'chunks'], 'readwrite', signal, (tx) => {
      tx.read(tx.store('staging').get(stage.generationId), (owner) => {
        if (owner !== stage.documentId) throw new Error('Private document staging is no longer active.');
        tx.store('chunks').add(ciphertext, [stage.generationId, offset]);
      });
    });
  }

  readChunk(expected: VaultHeader, generationId: string, offset: number, signal: AbortSignal): Promise<VaultBytes | undefined> {
    return this.#fenced(expected, ['chunks'], 'readonly', signal, (tx) => {
      tx.read(tx.store('chunks').get([generationId, offset]), (value) => {
        if (value !== undefined && !(value instanceof Uint8Array)) throw new Error('Malformed private ciphertext segment.');
        tx.result(value);
      });
    });
  }

  publishStage(expected: VaultHeader, stage: StagedDocument, manifest: VaultBytes, chunkCount: number, signal: AbortSignal): Promise<void> {
    const range = generationRange(stage.generationId);
    return this.#fenced(expected, ['documents', 'staging', 'chunks'], 'readwrite', signal, (tx) => {
      const staging = tx.store('staging');
      tx.read(staging.get(stage.generationId), (owner) => {
        if (owner !== stage.documentId) throw new Error('Private document staging is no longer active.');
        tx.read(tx.store('chunks').count(range), (count) => {
          if (count !== chunkCount) throw new Error('Incomplete private document generation.');
          tx.store('documents').add({ generationId: stage.generationId, manifest } satisfies StoredDocument, stage.documentId);
          staging.delete(stage.generationId);
        });
      });
    }, true);
  }

  discardStage(vaultId: string, stage: StagedDocument): Promise<void> {
    return transaction(this.#db, ['control', 'documents', 'staging', 'chunks'], 'readwrite', undefined, (tx) => {
      tx.read(tx.store('control').get(HEADER_KEY), (header) => {
        if (!header || parseVaultHeader(header).vaultId !== vaultId) return;
        tx.read(tx.store('staging').get(stage.generationId), (owner) => {
          if (owner === stage.documentId) this.#removeUnpublishedGeneration(tx, stage.generationId);
        });
      });
    });
  }

  #removeUnpublishedGeneration<T>(tx: Transaction<T>, id: string): void {
    tx.read(tx.store('documents').index('generation').getKey(id), (published) => {
      if (published === undefined) tx.store('chunks').delete(generationRange(id));
      tx.store('staging').delete(id);
    });
  }

  cleanStages(expected: VaultHeader, signal: AbortSignal): Promise<number> {
    return this.#fenced(expected, ['documents', 'staging', 'chunks'], 'readwrite', signal, (tx) => {
      tx.read(tx.store('staging').getAllKeys(), (ids) => {
        for (const id of ids) {
          if (!isVaultObjectId(id)) throw new Error('Malformed private vault staging identifier.');
          this.#removeUnpublishedGeneration(tx, id);
        }
        tx.result(ids.length);
      });
    });
  }

  listDocumentIds(expected: VaultHeader, signal: AbortSignal): Promise<string[]> {
    return this.#fenced(expected, ['documents'], 'readonly', signal, (tx) => {
      tx.read(tx.store('documents').getAllKeys(), (ids) => {
        if (!ids.every(isVaultObjectId)) throw new Error('Malformed private document identifier.');
        tx.result(ids);
      });
    });
  }

  readDocument(expected: VaultHeader, documentId: string, signal: AbortSignal): Promise<StoredDocument | undefined> {
    return this.#fenced(expected, ['documents'], 'readonly', signal, (tx) => {
      tx.read(tx.store('documents').get(documentId), (value) => tx.result(parseDocument(value)));
    });
  }

  hasDocumentGeneration(expected: VaultHeader, { documentId, generationId }: StagedDocument, signal: AbortSignal): Promise<boolean> {
    return this.#fenced(expected, ['documents'], 'readonly', signal, (tx) => {
      tx.read(tx.store('documents').index('generation').getKey(generationId), (id) => tx.result(id === documentId));
    });
  }

  readReaderState(expected: VaultHeader, document: StagedDocument, signal: AbortSignal): Promise<VaultBytes | undefined> {
    return this.#fenced(expected, ['documents', 'readerState'], 'readonly', signal, (tx) => {
      tx.read(tx.store('documents').index('generation').getKey(document.generationId), (id) => {
        if (id !== document.documentId) throw new Error('Private document generation changed.');
        tx.read(tx.store('readerState').get(document.generationId), (value: unknown) => {
          if (value !== undefined && !(value instanceof Uint8Array)) throw new Error('Malformed private reader state.');
          tx.result(value as VaultBytes | undefined);
        });
      });
    });
  }

  writeReaderState(expected: VaultHeader, document: StagedDocument, data: VaultBytes, signal: AbortSignal): Promise<void> {
    return this.#fenced(expected, ['documents', 'readerState'], 'readwrite', signal, (tx) => {
      tx.read(tx.store('documents').index('generation').getKey(document.generationId), (id) => {
        if (id !== document.documentId) throw new Error('Private document generation changed.');
        tx.store('readerState').put(data, document.generationId);
      });
    });
  }

  deleteDocument(expected: VaultHeader, { documentId, generationId }: StagedDocument, signal: AbortSignal): Promise<boolean> {
    return this.#fenced(expected, ['documents', 'chunks', 'readerState'], 'readwrite', signal, (tx) => {
      const documents = tx.store('documents');
      tx.read(documents.get(documentId), (value) => {
        const document = parseDocument(value);
        if (document) {
          if (document.generationId !== generationId) throw new Error('Private document generation changed.');
          tx.store('chunks').delete(generationRange(generationId));
          tx.store('readerState').delete(generationId);
          documents.delete(documentId);
        }
        tx.result(document !== undefined);
      });
    });
  }
}

export function openIndexedDbVault(factory: IDBFactory = indexedDB): Promise<IndexedDbVaultStorage> {
  return new Promise((resolve, reject) => {
    const request = factory.open(PRIVATE_VAULT_DB_NAME, DB_VERSION);
    let blocked = false;
    request.onupgradeneeded = (event) => {
      if (event.oldVersion < 1) {
        for (const name of STORES) {
          if (name === 'readerState') continue;
          const store = request.result.createObjectStore(name);
          if (name === 'documents') store.createIndex('generation', 'generationId', { unique: true });
        }
      }
      if (event.oldVersion < 2) request.result.createObjectStore('readerState');
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open private vault storage.'));
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Private vault storage upgrade is blocked by another connection.'));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      resolve(new IndexedDbVaultStorage(db));
    };
  });
}

/** Inspect configuration without creating the vault or upgrading its schema. */
export async function readExistingVaultConfiguration(signal: AbortSignal, factory: IDBFactory = indexedDB) {
  signal.throwIfAborted();
  const db = await new Promise<IDBDatabase | undefined>((resolve, reject) => {
    const request = factory.open(PRIVATE_VAULT_DB_NAME);
    let missing = false;
    let blocked = false;
    request.onupgradeneeded = () => {
      // Opening a missing database would create it. Abort that version transaction.
      missing = true;
      request.transaction!.abort();
    };
    request.onerror = () => missing ? resolve(undefined) : reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Private vault configuration is blocked by another connection.'));
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
  try {
    signal.throwIfAborted();
    if (!db) return undefined;
    if (db.version > DB_VERSION || !db.objectStoreNames.contains('control')) {
      throw new Error('Unsupported private vault storage schema.');
    }
    db.onversionchange = () => db.close();
    return await new IndexedDbVaultStorage(db).readConfiguration(signal);
  } finally {
    db?.close();
  }
}
