// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CredentialWorker } from './private-vault-test-worker.ts';
import { deriveCredentialKey } from '../core/crypto/argon2id.ts';
import { blobByteSource } from '../core/crypto/tink-streaming.ts';
import {
  createVault, generateVaultObjectId, parseVaultHeader, replaceVaultCredential, unlockVault,
  type RecoveryAnswer, type VaultCredential,
} from '../core/crypto/vault-crypto.ts';

const password = (text: string): VaultCredential => ({ kind: 'password', password: text });
const recovery = (answers: readonly RecoveryAnswer[]): VaultCredential => ({ kind: 'recovery', answers });
const oldPassword = 'lemongrass forest library amber';
const answers = [
  { questionId: 5, answer: 'Amber grove' },
  { questionId: 1, answer: '  Cafe\u0301 ink  ' },
  { questionId: 3, answer: 'Riddle sky' },
] as const;
const plaintext = new TextEncoder().encode('The original private document.');
const doc = { version: 1, documentId: generateVaultObjectId(), generationId: generateVaultObjectId() } as const;
const source = (...chunks: Uint8Array<ArrayBuffer>[]) => blobByteSource(new Blob(chunks));

async function collect(stream: AsyncIterable<Uint8Array<ArrayBuffer>>) {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

describe('Private Mode envelope encryption', () => {
  let vault: Awaited<ReturnType<typeof createVault>>;
  let ciphertext: Uint8Array<ArrayBuffer>[];

  beforeAll(async () => {
    vi.stubGlobal('Worker', CredentialWorker);
    vault = await createVault(oldPassword, answers);
    ciphertext = await collect(vault.documents.encrypt(source(plaintext), doc));
  }, 15000);

  afterAll(() => vi.unstubAllGlobals());

  it('matches a native Argon2id reference result through the worker and transfers the credential', async () => {
    // Node 24.22.1 crypto.argon2Sync('argon2id') with m=65536, t=3, p=4.
    const expected = new Uint8Array(Buffer.from('a9166dfccf627ae427ac3009d80ecddff7c9fea096829b0ec06ef9229c50419c', 'hex'));
    const credential = new TextEncoder().encode('WebXReader PM01 Argon2id');
    const salt = new Uint8Array(Buffer.from('00112233445566778899aabbccddeeff', 'hex'));
    const actual = await deriveCredentialKey({ credential, salt });
    const expectedKey = await crypto.subtle.importKey('raw', expected, 'AES-GCM', false, ['decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, actual, plaintext);
    expect(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, expectedKey, wrapped))).toEqual(plaintext);
    expect(actual.extractable).toBe(false);
    expect(credential.byteLength).toBe(0);
    expect(salt.byteLength).toBe(0);
  });

  it('uses independent wrappers and both credentials open the same document', async () => {
    const header = JSON.parse(JSON.stringify(vault.header));
    expect(parseVaultHeader(header)).toEqual(vault.header);
    expect(header.recovery.questionIds).toEqual([1, 3, 5]);
    expect(header.password.salt).not.toBe(header.recovery.salt);
    expect(header.password.nonce).not.toBe(header.recovery.nonce);
    expect(JSON.stringify(header)).not.toContain(oldPassword);
    expect(JSON.stringify(header)).not.toContain(answers[0].answer);

    const normalized = [...answers].reverse().map(({ questionId, answer }) => ({
      questionId, answer: answer.trim().normalize('NFC'),
    }));
    for (const credential of [password(oldPassword), recovery(normalized)]) {
      const unlocked = await unlockVault(header, credential);
      expect(await collect(unlocked.decrypt(source(...ciphertext), doc))).toEqual([plaintext]);
    }
  });

  it('folds Unicode case with canonical equivalence while preserving internal spacing and punctuation', async () => {
    const chosen = [
      { questionId: 2, answer: '  Café  Straße!  ' },
      { questionId: 4, answer: 'ΟΣ' },
      { questionId: 6, answer: 'İstanbul' },
    ] as const;
    const modern = await createVault(oldPassword, chosen);
    const equivalent = [
      { questionId: 6, answer: 'i\u0307STANBUL' },
      { questionId: 4, answer: 'οσ' },
      { questionId: 2, answer: '\tCAFE\u0301  STRASSE!\n' },
    ] as const;
    expect(modern.header.recovery.encoding).toBe('unicode-17-casefold-nfc-v2');
    await expect(unlockVault(modern.header, recovery(equivalent))).resolves.toBeDefined();
    for (const changed of ['Café Straße!', 'Café  Straße?', 'Café\tStraße!']) {
      await expect(unlockVault(modern.header, recovery([equivalent[0], equivalent[1], { questionId: 2, answer: changed }])))
        .rejects.toThrow('Invalid private vault credentials');
    }
    await expect(unlockVault({ ...modern.header, recovery: { ...modern.header.recovery, encoding: 'unknown' } }, password(oldPassword)))
      .rejects.toThrow('Malformed private vault header');
    await expect(unlockVault({ ...modern.header, recovery: { ...modern.header.recovery, encoding: undefined } }, password(oldPassword)))
      .rejects.toThrow('header authentication failed');
  }, 15000);

  it('opens a captured PM01 header using its original encoding and upgrades only a replaced recovery wrapper', async () => {
    const legacy = {
      version: 1,
      revision: 1,
      vaultId: '1d5de5f19bbd315d0dbb945dec42d2fa',
      documentProfile: 'AES128_GCM_HKDF_1MB',
      password: {
        kdf: 'argon2id-v19-m65536-t3-p4', salt: '9a1ccaabf464463dea1151ea3ae56094',
        nonce: '1e334d48b85b334f9b63cae5',
        ciphertext: '69973c44b2c3edaaf8b8ab15127900ce0c20322d715cd28c07057a3d4e50f68eecb484d21a9b4461df09f433ca188258',
      },
      recovery: {
        kdf: 'argon2id-v19-m65536-t3-p4', salt: 'c83337513f56ab221bdb61d37aecf1c4',
        nonce: 'fc80128be407926f7a9abf70',
        ciphertext: '41071fe928e50170bdd5371c46af0111dbbf58465d8642e29cc8380d78fe4d13e49d4738fa9fe6613549ea762a2e53d3',
        questionIds: [1, 2, 3],
      },
      authenticationTag: '090e552a9ebbaedf5e2d7525055d6aa62f70d9e34f153388ddbfd91195a80fd2',
    };
    const exact = recovery([
      { questionId: 1, answer: '  Caf? ' }, { questionId: 2, answer: 'Book' }, { questionId: 3, answer: 'Story' },
    ]);
    const changedCase = recovery([
      { questionId: 1, answer: 'CAF?' }, { questionId: 2, answer: 'book' }, { questionId: 3, answer: 'STORY' },
    ]);
    const legacyDocuments = await unlockVault(legacy, exact);
    const original = await collect(legacyDocuments.encrypt(source(plaintext), doc));
    await expect(unlockVault(legacy, changedCase)).rejects.toThrow('Invalid private vault credentials');
    const passwordChanged = await replaceVaultCredential(legacy, exact, password('new password'));
    expect(passwordChanged.recovery).toEqual(legacy.recovery);
    const updated = await replaceVaultCredential(passwordChanged, password('new password'), exact);
    expect(updated.recovery.encoding).toBe('unicode-17-casefold-nfc-v2');
    const authorized = await unlockVault(updated, changedCase);
    expect(await collect(authorized.decrypt(source(...original), doc))).toEqual([plaintext]);
  }, 15000);

  it('rejects the wrong password, every individual wrong answer and incorrect question sets', async () => {
    await expect(unlockVault(vault.header, password(oldPassword + ' '))).rejects.toThrow('Invalid private vault credentials');
    for (const { questionId } of answers) {
      const changed = answers.map((item) => item.questionId === questionId ? { ...item, answer: 'other' } : item);
      await expect(unlockVault(vault.header, recovery(changed))).rejects.toThrow('Invalid private vault credentials');
    }
    await expect(unlockVault(vault.header, recovery([{ questionId: 2, answer: 'Amber grove' }, answers[1], answers[2]])))
      .rejects.toThrow('Invalid private vault credentials');
    await expect(unlockVault(vault.header, recovery(answers.slice(1)))).rejects.toThrow('Exactly three');
    await expect(unlockVault(vault.header, recovery([answers[0], answers[1], answers[1]]))).rejects.toThrow('distinct');
  }, 15000);

  it('replaces either credential using the other and keeps existing ciphertext valid', async () => {
    const newPassword = password('a new long passphrase');
    const newAnswers = [answers[1], answers[2], { questionId: 6, answer: 'Harbor clouds' }] as const;
    const passwordChanged = await replaceVaultCredential(vault.header, recovery(answers), newPassword);
    expect(passwordChanged.revision).toBe(2);
    expect(passwordChanged.vaultId).toBe(vault.header.vaultId);
    expect(passwordChanged.recovery).toEqual(vault.header.recovery);
    expect(passwordChanged.password.salt).not.toBe(vault.header.password.salt);
    await expect(unlockVault(passwordChanged, password(oldPassword))).rejects.toThrow('Invalid private vault credentials');

    const bothChanged = await replaceVaultCredential(passwordChanged, newPassword, recovery(newAnswers));
    expect(bothChanged.revision).toBe(3);
    expect(bothChanged.password).toEqual(passwordChanged.password);
    expect(bothChanged.recovery.salt).not.toBe(passwordChanged.recovery.salt);
    expect(vault.header.revision).toBe(1);
    await expect(unlockVault(bothChanged, recovery(answers))).rejects.toThrow('Invalid private vault credentials');
    for (const credential of [newPassword, recovery(newAnswers)]) {
      const unlocked = await unlockVault(bothChanged, credential);
      expect(await collect(unlocked.decrypt(source(...ciphertext), doc))).toEqual([plaintext]);
    }
    // The intact old password wrapper cannot be spliced into the new header.
    await expect(unlockVault({ ...bothChanged, password: vault.header.password }, recovery(newAnswers)))
      .rejects.toThrow('header authentication failed');
  }, 20000);

  it('binds ciphertext to the vault, document ID and generation ID', async () => {
    for (const other of [
      { ...doc, documentId: generateVaultObjectId() },
      { ...doc, generationId: generateVaultObjectId() },
    ]) {
      await expect(collect(vault.documents.decrypt(source(...ciphertext), other))).rejects.toThrow();
    }
    const other = await createVault(oldPassword, answers);
    await expect(collect(other.documents.decrypt(source(...ciphertext), doc))).rejects.toThrow();
    expect(() => vault.documents.decrypt(source(...ciphertext), { ...doc, version: 2 } as unknown as typeof doc))
      .toThrow('unsupported private document context');
  }, 15000);

  it('rejects malformed or unsupported header parameters before allocating KDF memory', async () => {
    const started = CredentialWorker.started;
    for (const malformed of [
      null, { ...vault.header, version: 2 }, { ...vault.header, documentProfile: 'other' },
      { ...vault.header, revision: 0 }, { ...vault.header, revision: 2 ** 32 }, { ...vault.header, vaultId: 'zz' },
      { ...vault.header, password: { ...vault.header.password, kdf: { memorySize: 2 ** 31 } } },
      { ...vault.header, password: { ...vault.header.password, salt: '0011' } },
      { ...vault.header, password: { ...vault.header.password, nonce: vault.header.password.nonce + '\n' } },
      { ...vault.header, password: { ...vault.header.password, ciphertext: 'ab' } },
      { ...vault.header, recovery: { ...vault.header.recovery, questionIds: [1, 5, 3] } },
      { ...vault.header, authenticationTag: '' },
    ]) {
      await expect(unlockVault(malformed, password(oldPassword))).rejects.toThrow();
    }
    expect(CredentialWorker.started).toBe(started);
  });

  it('rejects tampering with the master wrapper, revision, and the header authentication tag', async () => {
    const flip = (hex: string) => (hex.startsWith('0') ? '1' : '0') + hex.slice(1);
    const { header } = vault;
    const passwordWrapper = { ...header.password, ciphertext: flip(header.password.ciphertext) };
    await expect(unlockVault({ ...header, password: passwordWrapper }, password(oldPassword))).rejects.toThrow('damaged key wrapper');
    await expect(unlockVault({ ...header, revision: 2 }, password(oldPassword))).rejects.toThrow('header authentication failed');
    await expect(unlockVault({ ...header, authenticationTag: flip(header.authenticationTag) }, password(oldPassword)))
      .rejects.toThrow('header authentication failed');
  }, 15000);

  it('terminates an in-flight KDF on abort and discards its result', async () => {
    const controller = new AbortController();
    const terminated = CredentialWorker.terminated;
    const unlock = unlockVault(vault.header, password(oldPassword), controller.signal);
    controller.abort();
    await expect(unlock).rejects.toMatchObject({ name: 'AbortError' });
    expect(CredentialWorker.terminated).toBe(terminated + 1);
  });
});
