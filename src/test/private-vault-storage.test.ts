// @vitest-environment node
import { IDBFactory, IDBObjectStore as FakeObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blobByteSource, TINK_SEGMENT_SIZE } from '../core/crypto/tink-streaming.ts';
import { generateVaultObjectId, type VaultCredential } from '../core/crypto/vault-crypto.ts';
import { openIndexedDbVault, readExistingVaultConfiguration, PRIVATE_VAULT_DB_NAME, type IndexedDbVaultStorage } from '../core/private-storage/indexeddb-vault.ts';
import { VaultSession } from '../core/private-storage/vault-session.ts';
import type { StoredDocument, VaultBytes, VaultExclusiveLock, VaultLockName } from '../core/private-storage/vault-storage.ts';
import { CredentialWorker } from './private-vault-test-worker.ts';
import { createPrivateLibraryOperations, deletePrivateBooks, readPrivateOrganization, updatePrivateLibrarySettings } from '../features/private-mode/private-library-operations';
import { shelfEntryId } from '../features/library/shelf-path';

const PASSWORD = 'intentionally private integration password';
const ANSWERS = [
  { questionId: 6, answer: 'private recovery six' },
  { questionId: 2, answer: 'private recovery two' },
  { questionId: 4, answer: 'private recovery four' },
] as const;
const SECRET_METADATA = {
  filename: 'private-sentinel.epub', title: 'private sentinel title', cover: 'private sentinel cover',
  shelf: 'private sentinel shelf', progress: { snippet: 'private sentinel progress' },
  annotations: ['private sentinel annotation'], query: 'private sentinel query',
} as const;
const TEXT = new TextEncoder().encode('private sentinel original document body');
const password = (value = PASSWORD): VaultCredential => ({ kind: 'password', password: value });
const recovery: VaultCredential = { kind: 'recovery', answers: ANSWERS };
const bytesSource = (bytes = TEXT) => blobByteSource(new Blob([bytes]));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function coordinator(): VaultExclusiveLock {
  const pending = new Map<VaultLockName, Promise<void>>();
  return async (name, signal, operation) => {
    const previous = pending.get(name);
    const released = deferred();
    pending.set(name, released.promise);
    await previous;
    try {
      signal.throwIfAborted();
      return await operation();
    } finally {
      released.resolve();
      if (pending.get(name) === released.promise) pending.delete(name);
    }
  };
}

type Store = 'documents' | 'staging' | 'chunks' | 'control' | 'readerState';

function raw<T>(
  factory: IDBFactory, name: Store, mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = factory.open(PRIVATE_VAULT_DB_NAME);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(name, mode);
      const request = operation(tx.objectStore(name));
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

const get = <T>(factory: IDBFactory, store: Store, key: IDBValidKey): Promise<T> =>
  raw(factory, store, 'readonly', (records) => records.get(key));
const count = (factory: IDBFactory, store: Store): Promise<number> =>
  raw(factory, store, 'readonly', (records) => records.count());
const put = (factory: IDBFactory, store: Store, key: IDBValidKey, value: unknown) =>
  raw(factory, store, 'readwrite', (records) => records.put(value, key));
const remove = (factory: IDBFactory, store: Store, key: IDBValidKey) =>
  raw(factory, store, 'readwrite', (records) => records.delete(key));

async function collect(session: VaultSession, id: string) {
  const chunks: VaultBytes[] = [];
  await session.readDocument(id, (bytes) => { chunks.push(bytes.slice()); });
  return Buffer.concat(chunks);
}

describe('encrypted IndexedDB vault and revocable sessions', () => {
  let factory: IDBFactory;
  let exclusiveLock: VaultExclusiveLock;
  let storage: IndexedDbVaultStorage;
  let session: VaultSession;
  let connections: IndexedDbVaultStorage[];
  let sessions: VaultSession[];

  async function connect() {
    const connection = await openIndexedDbVault(factory);
    connections.push(connection);
    return connection;
  }

  async function unlock(credential = password(), connection = storage) {
    const next = await VaultSession.unlock(connection, credential, { exclusiveLock });
    sessions.push(next);
    return next;
  }

  beforeEach(async () => {
    factory = new IDBFactory();
    exclusiveLock = coordinator();
    connections = [];
    sessions = [];
    vi.stubGlobal('Worker', CredentialWorker);
    storage = await connect();
    session = await VaultSession.initialize(storage, PASSWORD, ANSWERS, { exclusiveLock });
    sessions.push(session);
  }, 15000);

  afterEach(() => {
    for (const open of sessions) open.lock();
    for (const connection of connections) connection.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reads an absent or older vault configuration without creating or upgrading the database', async () => {
    const other = new IDBFactory();
    const signal = new AbortController().signal;
    expect(await readExistingVaultConfiguration(signal, other)).toBeUndefined();
    expect(await other.databases()).toEqual([]);

    const header = await storage.readHeader();
    const old = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = other.open(PRIVATE_VAULT_DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('control').add(header, 'header');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    old.close();
    expect(await readExistingVaultConfiguration(signal, other)).toEqual({ header, retention: 5 });
    expect(await other.databases()).toEqual([{ name: PRIVATE_VAULT_DB_NAME, version: 1 }]);
  });

  it('initializes once, reopens by either credential, and rejects wrong passwords', async () => {
    const header = await storage.readHeader();
    await expect(VaultSession.initialize(storage, PASSWORD, ANSWERS, { exclusiveLock })).rejects.toMatchObject({ name: 'VaultConflictError' });
    expect(await storage.readHeader()).toEqual(header);
    const id = await session.createDocument(bytesSource(), SECRET_METADATA);
    session.lock();
    storage.close();
    const reopened = await connect();
    await expect(unlock(password('incorrect'), reopened)).rejects.toThrow('Invalid private vault credentials');
    for (const credential of [password(), recovery]) {
      const authorized = await unlock(credential, reopened);
      expect(authorized.credentialRevision).toBe(1);
      expect(await collect(authorized, id)).toEqual(Buffer.from(TEXT));
    }
  }, 15000);

  it('requires fresh password proof and atomically resets all private records', async () => {
    const header = (await storage.readHeader())!;
    const id = await session.createDocument(bytesSource(), SECRET_METADATA);
    await createPrivateLibraryOperations(session).createShelf('Private reset shelf', [id]);
    await session.updateReaderState(id, () => ({ progress: 0.7, annotation: 'private note' }));
    await storage.setRetention(header.vaultId, 30);
    const stage = { documentId: generateVaultObjectId(), generationId: generateVaultObjectId() };
    await storage.beginStage(header, stage, new AbortController().signal);
    await storage.writeStageChunk(header, stage, 0, new Uint8Array([1, 2, 3]), new AbortController().signal);
    const stores: Store[] = ['control', 'documents', 'staging', 'chunks', 'readerState'];
    const before = await Promise.all(stores.map((name) => count(factory, name)));
    const verified = vi.fn();

    await expect(VaultSession.reset(storage, 'wrong password', { expectedVaultId: header.vaultId, exclusiveLock, onVerified: verified })).rejects.toThrow();
    expect(verified).not.toHaveBeenCalled();
    expect(await Promise.all(stores.map((name) => count(factory, name)))).toEqual(before);
    expect(await collect(session, id)).toEqual(Buffer.from(TEXT));

    const clear = FakeObjectStore.prototype.clear;
    const failure = vi.spyOn(FakeObjectStore.prototype, 'clear').mockImplementation(function (this: IDBObjectStore) {
      if (this.name === 'chunks') throw new DOMException('Simulated storage failure', 'QuotaExceededError');
      return clear.call(this);
    });
    await expect(VaultSession.reset(storage, PASSWORD, { expectedVaultId: header.vaultId, exclusiveLock })).rejects.toThrow();
    failure.mockRestore();
    expect(await Promise.all(stores.map((name) => count(factory, name)))).toEqual(before);

    await VaultSession.reset(storage, PASSWORD, { expectedVaultId: header.vaultId, expectedRevision: header.revision, exclusiveLock, onVerified: verified });
    expect(verified).toHaveBeenCalledOnce();
    expect(await Promise.all(stores.map((name) => count(factory, name)))).toEqual(stores.map(() => 0));
    expect(await storage.readConfiguration()).toBeUndefined();
    await expect(session.checkAccess()).rejects.toMatchObject({ name: 'VaultConflictError' });
    const fresh = await VaultSession.initialize(storage, PASSWORD, ANSWERS, { exclusiveLock });
    sessions.push(fresh);
    expect(await storage.readConfiguration()).toMatchObject({ retention: 5 });
    expect(await fresh.listDocumentIds()).toEqual([]);
  }, 15000);

  it('encrypts and serializes private shelf membership, ordering, and book edits across sessions', async () => {
    const first = await session.createDocument(bytesSource(), SECRET_METADATA);
    const second = await session.createDocument(bytesSource(), SECRET_METADATA);
    const third = await session.createDocument(bytesSource(), SECRET_METADATA);
    const operations = createPrivateLibraryOperations(session);
    const concurrent = createPrivateLibraryOperations(await unlock(password(), await connect()));
    const [grouped, other] = await Promise.all([
      operations.groupBooksIntoShelf(first, second), concurrent.createShelf('Private second shelf', [third]),
    ]);
    await expect(operations.moveBooksToShelf(grouped.id, [third])).rejects.toThrow('Shelf membership changed');
    await operations.moveBooksToShelf(grouped.id, [third], new Map([[third, other.id]]));
    await operations.editShelf(grouped.id, 'Private shelf sentinel', 'Private label sentinel');
    await operations.reorderShelf(grouped.id, [third, first, second]);
    await operations.sortShelf(grouped.id, 'custom', 'desc');
    await updatePrivateLibrarySettings(session, { libraryLayout: 'list', customLibraryOrder: [shelfEntryId(grouped.id), shelfEntryId(other.id)] });
    await session.updateReaderState(first, () => ({ progress: { overallProgress: 0.4 } }));
    await operations.patchBook(first, { favorite: true });
    expect(await session.readReaderState(first)).toMatchObject({ progress: { overallProgress: 0.4 }, libraryBook: { favorite: true } });
    const ciphertext = await get<VaultBytes>(factory, 'control', 'library');
    expect(ciphertext).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(ciphertext).toString()).not.toMatch(/Private shelf sentinel|Private label sentinel/);
    const entered = deferred();
    const release = deferred();
    const stale = session.updateLibraryState(async (data) => {
      entered.resolve();
      await release.promise;
      return { data: { ...data, shelves: [] }, result: undefined };
    });
    const rejected = expect(stale).rejects.toMatchObject({ name: 'AbortError' });
    await entered.promise;
    const saved = session.suspend();
    release.resolve();
    await rejected;
    await expect(operations.dissolveShelf(grouped.id)).rejects.toMatchObject({ name: 'AbortError' });
    const resumed = saved.resume();
    sessions.push(resumed);
    const state = await readPrivateOrganization(resumed);
    expect(state.shelves.find(({ id }) => id === grouped.id)).toMatchObject({ name: 'Private shelf sentinel', label: 'Private label sentinel', bookIds: [third, first, second], sortDirection: 'desc' });
    expect(state.shelves.find(({ id }) => id === other.id)?.bookIds).toEqual([]);
    expect(state.settings).toMatchObject({ libraryLayout: 'list', customLibraryOrder: [shelfEntryId(grouped.id), shelfEntryId(other.id)] });
    await deletePrivateBooks(resumed, [second]);
    expect((await readPrivateOrganization(resumed)).shelves.find(({ id }) => id === grouped.id)?.bookIds).toEqual([third, first]);
    await createPrivateLibraryOperations(resumed).dissolveShelf(grouped.id);
    expect(await resumed.listDocumentIds()).toEqual(expect.arrayContaining([first, third]));
    expect((await readPrivateOrganization(resumed)).shelves.map(({ id }) => id)).toEqual([other.id]);
    const damaged = (await get<VaultBytes>(factory, 'control', 'library')).slice();
    damaged[damaged.length - 1] ^= 1;
    await put(factory, 'control', 'library', damaged);
    await expect(readPrivateOrganization(resumed)).rejects.toThrow();
    // The organization ciphertext cannot be substituted for a document record.
    await put(factory, 'control', 'library', (await get<StoredDocument>(factory, 'documents', first)).manifest);
    await expect(readPrivateOrganization(resumed)).rejects.toThrow();
  }, 15000);

  it('revokes the previous operation lifetime when suspending and permits a fresh session only once', async () => {
    const id = await session.createDocument(bytesSource(), SECRET_METADATA);
    const paused = deferred();
    const entered = deferred();
    const read = session.readDocument(id, async () => { entered.resolve(); await paused.promise; });
    const cancelled = expect(read).rejects.toMatchObject({ name: 'AbortError' });
    await entered.promise;
    const retained = session.suspend();
    await cancelled;
    paused.resolve();
    expect(session.signal.aborted).toBe(true);
    await expect(session.getDocumentInfo(id)).rejects.toThrow();
    const resumed = retained.resume();
    sessions.push(resumed);
    expect(await collect(resumed, id)).toEqual(Buffer.from(TEXT));
    expect(() => retained.resume()).toThrow();
  });

  it('fences a staged import even if another tab has not processed its reset notification', async () => {
    const entered = deferred();
    const pending = deferred();
    const source = {
      size: TEXT.length,
      async read(offset: number, length: number) {
        entered.resolve();
        await pending.promise;
        return TEXT.slice(offset, offset + length);
      },
    };
    const writing = session.createDocument(source, SECRET_METADATA);
    const rejected = expect(writing).rejects.toThrow();
    await entered.promise;
    const oldHeader = (await storage.readHeader())!;
    const second = await connect();
    await VaultSession.reset(second, PASSWORD, { expectedVaultId: oldHeader.vaultId, exclusiveLock });
    const fresh = await VaultSession.initialize(second, PASSWORD, ANSWERS, { exclusiveLock });
    sessions.push(fresh);
    pending.resolve();
    await rejected;
    expect(await fresh.listDocumentIds()).toEqual([]);
    expect(await count(factory, 'staging')).toBe(0);
    expect(await count(factory, 'chunks')).toBe(0);
    await expect(session.updateReaderState(generateVaultObjectId(), () => ({}))).rejects.toThrow();
  }, 15000);

  it('round-trips empty and multi-segment documents, then deletes only the requested document', async () => {
    const large = Uint8Array.from({ length: 2 * TINK_SEGMENT_SIZE + 19 }, (_, i) => i % 251);
    const empty = await session.createDocument(bytesSource(new Uint8Array()), {});
    const id = await session.createDocument(bytesSource(large), SECRET_METADATA);
    expect(await session.getDocumentInfo(id)).toEqual({ id, size: large.length, metadata: SECRET_METADATA });
    expect(await session.listDocumentIds()).toEqual([empty, id].sort());
    expect(await collect(session, empty)).toHaveLength(0);
    expect(await collect(session, id)).toEqual(Buffer.from(large));
    expect(await count(factory, 'chunks')).toBe(6);

    expect(await session.deleteDocument(id)).toBe(true);
    expect(await session.deleteDocument(id)).toBe(false);
    expect(await session.getDocumentInfo(id)).toBeUndefined();
    expect(await session.listDocumentIds()).toEqual([empty]);
    expect(await count(factory, 'chunks')).toBe(2);
    expect(await collect(session, empty)).toHaveLength(0);
  });

  it('persists opaque keys and ciphertext without private plaintext, and leaves ordinary storage intact', async () => {
    // Point the existing ordinary repository at the same IDB factory to check origin-level isolation.
    vi.stubGlobal('indexedDB', factory);
    const ordinary = await import('../core/storage/database.ts');
    const { DEFAULT_SETTINGS } = await import('../types/book.ts');
    await ordinary.saveSettings({ ...DEFAULT_SETTINGS, libraryName: 'ordinary sentinel' });
    await ordinary.saveTermsAcceptance({ accepted: true, termsVersion: 'ordinary', acceptedAt: 7 });
    const id = await session.createDocument(bytesSource(), SECRET_METADATA);
    const stored = await get<StoredDocument>(factory, 'documents', id);
    const storedChunks = await raw<VaultBytes[]>(factory, 'chunks', 'readonly', (records) => records.getAll());
    const chunkKeys = await raw(factory, 'chunks', 'readonly', (records) => records.getAllKeys());
    const header = await storage.readHeader();
    const catalogue = await raw(factory, 'documents', 'readonly', (records) => records.getAllKeys());
    const ciphertext = Buffer.concat([stored.manifest, ...storedChunks]);
    const structure = JSON.stringify({ header, catalogue, chunkKeys, documentFields: Object.keys(stored) });
    for (const secret of [PASSWORD, ...ANSWERS.map(({ answer }) => answer), ...JSON.stringify(SECRET_METADATA).match(/private[^"]+/g) ?? []]) {
      expect(structure).not.toContain(secret);
      expect(ciphertext.includes(Buffer.from(secret))).toBe(false);
    }
    expect(ciphertext.includes(Buffer.from(TEXT))).toBe(false);
    expect(catalogue).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/)]);
    expect(Object.keys(stored).sort()).toEqual(['generationId', 'manifest']);
    expect(await factory.databases()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'webxreader', version: 4 }),
      expect.objectContaining({ name: PRIVATE_VAULT_DB_NAME, version: 2 }),
    ]));
    expect(await ordinary.getSettings()).toMatchObject({ libraryName: 'ordinary sentinel' });
    expect(await ordinary.getTermsAcceptance()).toMatchObject({ termsVersion: 'ordinary', acceptedAt: 7 });
    expect(await ordinary.listBooks()).toEqual([]);
    expect((await ordinary.exportBackup()).books).toEqual([]);
    await ordinary.clearDatabase();
    expect(await session.listDocumentIds()).toEqual([id]);
  });

  it('keeps in-progress bytes invisible, and aborts an import even while its source is waiting', async () => {
    const reached = deferred();
    const release = deferred();
    const read = vi.fn(async () => {
      reached.resolve();
      await release.promise;
      return TEXT;
    });
    const other = await unlock(password(), await connect());
    const writing = session.createDocument({ size: TEXT.byteLength, read }, SECRET_METADATA);
    await reached.promise;
    expect(await count(factory, 'staging')).toBe(1);
    expect(await count(factory, 'chunks')).toBe(1);
    expect(await other.listDocumentIds()).toEqual([]);
    const sweeping = other.cleanupOrphans();
    expect(await count(factory, 'staging')).toBe(1);
    session.lock();
    await expect(writing).rejects.toMatchObject({ name: 'AbortError' });
    await expect(sweeping).resolves.toBe(0);
    release.resolve();
    expect(await other.listDocumentIds()).toEqual([]);
    expect(await count(factory, 'chunks')).toBe(0);
  });

  it('stops an active reader and wipes its borrowed bytes immediately on lock', async () => {
    const id = await session.createDocument(bytesSource(), SECRET_METADATA);
    const reached = deferred();
    const release = deferred();
    let borrowed: VaultBytes | undefined;
    const reading = session.readDocument(id, async (bytes, signal) => {
      borrowed = bytes;
      expect(signal.aborted).toBe(false);
      reached.resolve();
      await release.promise;
    });
    await reached.promise;
    expect(borrowed).toEqual(TEXT);
    session.lock();
    expect(borrowed).toEqual(new Uint8Array(TEXT.length));
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    await expect(session.listDocumentIds()).rejects.toMatchObject({ name: 'AbortError' });
    await expect(session.createDocument(bytesSource(), {})).rejects.toMatchObject({ name: 'AbortError' });
    release.resolve();
  });

  it('does not return a result after lock even if the publication transaction already committed', async () => {
    const committed = deferred();
    const release = deferred();
    const delayedLock: VaultExclusiveLock = async (name, signal, operation) => {
      const result = await exclusiveLock(name, signal, operation);
      committed.resolve();
      await release.promise;
      return result;
    };
    const writer = await VaultSession.unlock(storage, password(), { exclusiveLock: delayedLock });
    sessions.push(writer);
    const writing = writer.createDocument(bytesSource(), SECRET_METADATA);
    await committed.promise;
    writer.lock();
    release.resolve();
    await expect(writing).rejects.toMatchObject({ name: 'AbortError' });
    const [id] = await session.listDocumentIds();
    expect(await collect(session, id)).toEqual(Buffer.from(TEXT));
  });

  it('fences a writer that started before a different tab replaced the header', async () => {
    const other = await unlock(password(), await connect());
    const ready = deferred();
    const release = deferred();
    const writing = session.createDocument({
      size: TEXT.length,
      read: async () => {
        ready.resolve();
        await release.promise;
        return TEXT;
      },
    }, {});
    await ready.promise;
    await other.replaceCredential(1, recovery, password('replacement password from another tab'));
    release.resolve();
    await expect(writing).rejects.toMatchObject({ name: 'VaultConflictError' });
    expect(await other.listDocumentIds()).toEqual([]);
    expect(await count(factory, 'chunks')).toBe(0);
  }, 15000);

  it('serializes tab credential changes, rejects stale revisions, and preserves document ciphertext', async () => {
    const id = await session.createDocument(bytesSource(), SECRET_METADATA);
    const before = await get<StoredDocument>(factory, 'documents', id);
    const other = await unlock(password(), await connect());
    const winning = password('replacement primary password');
    const changes = await Promise.allSettled([
      session.replaceCredential(1, recovery, winning),
      other.replaceCredential(1, password(), password('later stale password')),
    ]);
    expect(changes[0]).toEqual({ status: 'fulfilled', value: 2 });
    expect(changes[1]).toMatchObject({ status: 'rejected', reason: { name: 'VaultConflictError' } });
    await expect(other.listDocumentIds()).rejects.toMatchObject({ name: 'VaultConflictError' });
    await expect(session.replaceCredential(1, recovery, winning)).rejects.toMatchObject({ name: 'VaultConflictError' });

    const changed = ANSWERS.map(({ questionId, answer }) => ({ questionId, answer: answer + ' updated' }));
    const newRecovery = { kind: 'recovery', answers: changed } as const;
    expect(await session.replaceCredential(2, winning, newRecovery)).toBe(3);
    await expect(unlock(recovery)).rejects.toThrow('Invalid private vault credentials');
    expect(await collect(await unlock(newRecovery), id)).toEqual(Buffer.from(TEXT));
    expect(await collect(await unlock(winning), id)).toEqual(Buffer.from(TEXT));
    expect(await get(factory, 'documents', id)).toEqual(before);
  }, 15000);

  it('detects a restored older header while open, without claiming freshness after a new unlock', async () => {
    const original = await storage.readHeader();
    const id = await session.createDocument(bytesSource(), SECRET_METADATA);
    await session.replaceCredential(1, recovery, password('new password before snapshot rollback'));
    await put(factory, 'control', 'header', original);
    await expect(session.listDocumentIds()).rejects.toMatchObject({ name: 'VaultConflictError' });
    const reopened = await unlock(password(), await connect());
    expect(await collect(reopened, id)).toEqual(Buffer.from(TEXT));
  }, 15000);

  it('does not publish on quota failure, an aborted commit, or failed ciphertext validation', async () => {
    const valid = await session.createDocument(bytesSource(), SECRET_METADATA);
    const add = FakeObjectStore.prototype.add;
    const quota = vi.spyOn(FakeObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === 'chunks') throw new DOMException('Simulated quota', 'QuotaExceededError');
      return add.call(this, value, key);
    });
    await expect(session.createDocument(bytesSource(), {})).rejects.toMatchObject({ name: 'QuotaExceededError' });
    quota.mockRestore();

    const abort = vi.spyOn(FakeObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
      const request = add.call(this, value, key);
      if (this.name === 'documents') this.transaction.abort();
      return request;
    });
    await expect(session.createDocument(bytesSource(), {})).rejects.toThrow();
    abort.mockRestore();

    const readChunk = storage.readChunk.bind(storage);
    const corruption = vi.spyOn(storage, 'readChunk').mockImplementation(async (...args) => {
      const chunk = await readChunk(...args);
      if (chunk && args[2] > 0) chunk[chunk.length - 1] ^= 1;
      return chunk;
    });
    await expect(session.createDocument(bytesSource(), {})).rejects.toThrow();
    corruption.mockRestore();
    expect(await session.listDocumentIds()).toEqual([valid]);
    expect(await count(factory, 'staging')).toBe(0);
    expect(await count(factory, 'chunks')).toBe(2);
    expect(await collect(session, valid)).toEqual(Buffer.from(TEXT));
  });

  it('restores an interrupted staging database and collects only unpublished generations', async () => {
    const valid = await session.createDocument(bytesSource(), SECRET_METADATA);
    const committed = await get<StoredDocument>(factory, 'documents', valid);
    const header = (await storage.readHeader())!;
    const stage = { documentId: generateVaultObjectId(), generationId: generateVaultObjectId() };
    await storage.beginStage(header, stage, session.signal);
    await storage.writeStageChunk(header, stage, 0, Uint8Array.of(24), session.signal);
    // Simulate a stale staging marker on a generation that is already reachable.
    await put(factory, 'staging', committed.generationId, valid);
    storage.close();
    session.lock();
    const reopened = await unlock(password(), await connect());
    expect(await reopened.listDocumentIds()).toEqual([valid]);
    expect(await reopened.cleanupOrphans()).toBe(2);
    expect(await reopened.cleanupOrphans()).toBe(0);
    expect(await count(factory, 'chunks')).toBe(2);
    expect(await collect(reopened, valid)).toEqual(Buffer.from(TEXT));
  });

  it('rejects switched manifests, switched body segments, and truncated streams without retaining borrowed plaintext', async () => {
    const body = new Uint8Array(TINK_SEGMENT_SIZE + 20).fill(49);
    const id = await session.createDocument(bytesSource(body), SECRET_METADATA);
    const otherId = await session.createDocument(bytesSource(body), {});
    const original = await get<StoredDocument>(factory, 'documents', id);
    const other = await get<StoredDocument>(factory, 'documents', otherId);
    await put(factory, 'documents', id, { ...original, manifest: other.manifest });
    await expect(session.getDocumentInfo(id)).rejects.toThrow();
    await expect(session.deleteDocument(id)).rejects.toThrow();
    const header = await get<VaultBytes>(factory, 'chunks', [original.generationId, 0]);
    const part = await get<VaultBytes>(factory, 'chunks', [original.generationId, 24]);
    await put(factory, 'documents', id, { ...original, manifest: new Uint8Array(Buffer.concat([header, part])) });
    await expect(session.getDocumentInfo(id)).rejects.toThrow();
    await put(factory, 'documents', id, original);

    const lastKey = [original.generationId, TINK_SEGMENT_SIZE];
    const swapped = await get<VaultBytes>(factory, 'chunks', [other.generationId, TINK_SEGMENT_SIZE]);
    await put(factory, 'chunks', lastKey, swapped);
    const borrowed: VaultBytes[] = [];
    const consume = (bytes: VaultBytes) => { borrowed.push(bytes); };
    await expect(session.readDocument(id, consume)).rejects.toThrow();
    expect(borrowed).toHaveLength(1);
    expect(borrowed[0].every((byte) => byte === 0)).toBe(true);
    await remove(factory, 'chunks', lastKey);
    await expect(session.readDocument(id, consume)).rejects.toThrow('Missing or changed');
    expect(borrowed[1].every((byte) => byte === 0)).toBe(true);
    expect((await collect(session, otherId)).length).toBe(body.length);
  });

  it('rejects a stale vault reset when a replacement vault shares the same password, including mid-verification', async () => {
    const vaultA = (await storage.readHeader())!;
    const second = await connect();
    await VaultSession.reset(second, PASSWORD, { expectedVaultId: vaultA.vaultId, exclusiveLock });
    const vaultBSession = await VaultSession.initialize(second, PASSWORD, ANSWERS, { exclusiveLock });
    sessions.push(vaultBSession);
    const vaultB = (await storage.readHeader())!;
    expect(vaultB.vaultId).not.toBe(vaultA.vaultId);
    const docB = await vaultBSession.createDocument(bytesSource(), SECRET_METADATA);
    const verified = vi.fn();

    await expect(VaultSession.reset(storage, PASSWORD, {
      expectedVaultId: vaultA.vaultId, expectedRevision: vaultA.revision, exclusiveLock, onVerified: verified,
    })).rejects.toMatchObject({ name: 'VaultConflictError' });
    expect(verified).not.toHaveBeenCalled();
    expect(vaultBSession.signal.aborted).toBe(false);
    expect(await vaultBSession.listDocumentIds()).toEqual([docB]);
    expect(await collect(vaultBSession, docB)).toEqual(Buffer.from(TEXT));
    await expect(storage.clearVault(vaultA)).rejects.toMatchObject({ name: 'VaultConflictError' });
    expect(await vaultBSession.listDocumentIds()).toEqual([docB]);

    // Stale revision on the same vault is also rejected.
    await vaultBSession.replaceCredential(vaultB.revision, recovery, password('changed password same vault'));
    await expect(VaultSession.reset(storage, PASSWORD, {
      expectedVaultId: vaultB.vaultId, expectedRevision: vaultB.revision, exclusiveLock, onVerified: verified,
    })).rejects.toMatchObject({ name: 'VaultConflictError' });
    expect(verified).not.toHaveBeenCalled();
    expect(await vaultBSession.listDocumentIds()).toEqual([docB]);

    // Replace the header directly during asynchronous verification (bypassing the lock) to verify pre-revoking + tx fences.
    const latest = (await storage.readHeader())!;
    const pause = deferred();
    const entered = deferred();
    const origPost = CredentialWorker.prototype.postMessage;
    const workerSpy = vi.spyOn(CredentialWorker.prototype, 'postMessage').mockImplementation(function (this: CredentialWorker, ...args: Parameters<CredentialWorker['postMessage']>) {
      entered.resolve();
      void pause.promise.then(() => origPost.apply(this, args));
    });
    const resetPromise = VaultSession.reset(storage, 'changed password same vault', {
      expectedVaultId: latest.vaultId, expectedRevision: latest.revision, exclusiveLock, onVerified: verified,
    });
    const rejected = expect(resetPromise).rejects.toMatchObject({ name: 'VaultConflictError' });
    await entered.promise;
    await put(factory, 'control', 'header', vaultA);
    pause.resolve();
    await rejected;
    workerSpy.mockRestore();
    expect(verified).not.toHaveBeenCalled();
    expect((await storage.readHeader())?.vaultId).toBe(vaultA.vaultId);
  }, 15000);
});
