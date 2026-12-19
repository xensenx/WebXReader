import { deriveCredentialKey } from './argon2id.ts';
import { ARGON2ID_PROFILE, ARGON2ID_SALT_SIZE } from './argon2id-profile.ts';
import { decryptTinkStream, encryptTinkStream, TINK_STREAM_PROFILE, type ByteSource } from './tink-streaming.ts';
import { normalizeRecoveryAnswer } from './recovery-normalization.ts';

const VERSION = 1;
const MASTER_SIZE = 32;
const ID_SIZE = 16;
const NONCE_SIZE = 12;
const TAG_SIZE = 16;
const MAX_REVISION = 0xffffffff;
export const MAX_CREDENTIAL_LENGTH = 1024;
const RECOVERY_ENCODING = 'unicode-17-casefold-nfc-v2';
const DOMAIN = 'WebXReader Private Mode';
const encoder = new TextEncoder();

export const RECOVERY_QUESTION_IDS = [1, 2, 3, 4, 5, 6] as const;
export type RecoveryQuestionId = (typeof RECOVERY_QUESTION_IDS)[number];
export interface RecoveryAnswer {
  readonly questionId: RecoveryQuestionId;
  readonly answer: string;
}
export type VaultCredential =
  | { readonly kind: 'password'; readonly password: string }
  | { readonly kind: 'recovery'; readonly answers: readonly RecoveryAnswer[] };

export class VaultAuthenticationError extends Error {
  constructor(message = 'Invalid private vault credentials.') {
    super(message);
    this.name = 'VaultAuthenticationError';
  }
}

interface KeyWrapper {
  readonly kdf: typeof ARGON2ID_PROFILE;
  readonly salt: string;
  readonly nonce: string;
  readonly ciphertext: string;
}

/** JSON-safe header. Only the authenticated master-key wrappers are stored. */
export interface VaultHeader {
  readonly version: typeof VERSION;
  readonly revision: number;
  readonly vaultId: string;
  readonly documentProfile: typeof TINK_STREAM_PROFILE;
  readonly password: KeyWrapper;
  readonly recovery: KeyWrapper & {
    readonly questionIds: readonly RecoveryQuestionId[];
    /** An absent encoding identifies the original case-sensitive PM01 wrapper. */
    readonly encoding?: typeof RECOVERY_ENCODING;
  };
  readonly authenticationTag: string;
}
type UnsignedHeader = Omit<VaultHeader, 'authenticationTag'>;

export interface VaultDocumentContext {
  readonly version: typeof VERSION;
  readonly documentId: string;
  readonly generationId: string;
  readonly purpose?: 'manifest' | 'reader-state' | 'library-state';
}

/** Memory-only capabilities. Use independent trusted identifiers for the expected document and generation. */
export interface VaultDocumentCrypto {
  encrypt(source: ByteSource, context: VaultDocumentContext, signal?: AbortSignal): AsyncGenerator<Uint8Array<ArrayBuffer>, void>;
  decrypt(source: ByteSource, context: VaultDocumentContext, signal?: AbortSignal): AsyncGenerator<Uint8Array<ArrayBuffer>, void>;
}

function randomBytes(size: number) {
  return crypto.getRandomValues(new Uint8Array(size));
}

function toHex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function isHex(value: unknown, size: number): value is string {
  return typeof value === 'string' && value.length === size * 2 && !/[^0-9a-f]/.test(value);
}

export function generateVaultObjectId(): string {
  return toHex(randomBytes(ID_SIZE));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isQuestionId(id: unknown): id is RecoveryQuestionId {
  return RECOVERY_QUESTION_IDS.some((known) => known === id);
}

function isOrderedQuestionIds(ids: unknown): ids is RecoveryQuestionId[] {
  return Array.isArray(ids) && ids.length === 3 &&
    isQuestionId(ids[0]) && isQuestionId(ids[1]) && isQuestionId(ids[2]) &&
    ids[0] < ids[1] && ids[1] < ids[2];
}

function readWrapper(value: unknown): KeyWrapper {
  if (!isRecord(value) || value.kdf !== ARGON2ID_PROFILE || !isHex(value.salt, ARGON2ID_SALT_SIZE) ||
      !isHex(value.nonce, NONCE_SIZE) || !isHex(value.ciphertext, MASTER_SIZE + TAG_SIZE)) {
    throw new Error('Malformed or unsupported private vault key wrapper.');
  }
  return { kdf: value.kdf, salt: value.salt, nonce: value.nonce, ciphertext: value.ciphertext };
}

/** Validate shape, supported parameters and lengths before starting a KDF. */
export function parseVaultHeader(value: unknown): VaultHeader {
  if (!isRecord(value) || value.version !== VERSION || value.documentProfile !== TINK_STREAM_PROFILE) {
    throw new Error('Unsupported private vault format.');
  }
  const { revision, vaultId, password, recovery, authenticationTag } = value;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || revision > MAX_REVISION ||
      !isHex(vaultId, ID_SIZE) || !isHex(authenticationTag, 32) ||
      !isRecord(recovery) || !isOrderedQuestionIds(recovery.questionIds) ||
      (recovery.encoding !== undefined && recovery.encoding !== RECOVERY_ENCODING)) {
    throw new Error('Malformed private vault header.');
  }
  return {
    version: VERSION, revision, vaultId, documentProfile: TINK_STREAM_PROFILE,
    password: readWrapper(password),
    recovery: {
      ...readWrapper(recovery), questionIds: [...recovery.questionIds],
      ...(recovery.encoding ? { encoding: recovery.encoding } : {}),
    },
    authenticationTag,
  };
}

interface PreparedCredential {
  readonly kind: VaultCredential['kind'];
  readonly payload: string | readonly (readonly [RecoveryQuestionId, string])[];
  readonly questionIds: readonly RecoveryQuestionId[];
  readonly encoding?: typeof RECOVERY_ENCODING;
}

function prepareCredential(
  credential: VaultCredential, encoding: typeof RECOVERY_ENCODING | null = RECOVERY_ENCODING,
): PreparedCredential {
  if (credential.kind === 'password') {
    if (typeof credential.password !== 'string' || !credential.password || credential.password.length > MAX_CREDENTIAL_LENGTH) {
      throw new Error('Invalid private vault password.');
    }
    return { kind: 'password', payload: credential.password, questionIds: [] };
  }
  if (credential.kind !== 'recovery' || !Array.isArray(credential.answers) || credential.answers.length !== 3) {
    throw new Error('Exactly three recovery answers are required.');
  }

  const answers = Array.from(credential.answers, (entry: RecoveryAnswer) => {
    if (!entry || !isQuestionId(entry.questionId) || typeof entry.answer !== 'string' ||
        entry.answer.length > MAX_CREDENTIAL_LENGTH || !entry.answer.trim()) {
      throw new Error('Invalid recovery answer.');
    }
    const answer = encoding ? normalizeRecoveryAnswer(entry.answer) : entry.answer.trim().normalize('NFC');
    return [entry.questionId, answer] as const;
  }).sort(([first], [second]) => first - second);
  const questionIds = answers.map(([id]) => id);
  if (!isOrderedQuestionIds(questionIds)) throw new Error('Select three distinct recovery questions.');
  return { kind: 'recovery', payload: answers, questionIds, ...(encoding ? { encoding } : {}) };
}

// Fixed-order JSON arrays provide field boundaries and deterministic UTF-8 encoding.
function encode(label: string, ...fields: readonly unknown[]) {
  return encoder.encode(JSON.stringify([DOMAIN, VERSION, label, ...fields]));
}

async function wrappingKey(credential: PreparedCredential, salt: string, signal?: AbortSignal) {
  const bytes = encode('credential', credential.kind, credential.payload,
    ...(credential.encoding ? [credential.encoding] : []));
  try {
    return await deriveCredentialKey({ credential: bytes, salt: fromHex(salt) }, signal);
  } finally {
    // Successful transfer detaches the buffer. Wipe it locally if transfer failed.
    if (bytes.byteLength) bytes.fill(0);
  }
}

function wrapperParams(vaultId: string, credential: PreparedCredential, nonce: string): AesGcmParams {
  return {
    name: 'AES-GCM',
    iv: fromHex(nonce),
    additionalData: encode('master-key wrapper', vaultId, credential.kind, credential.questionIds, ARGON2ID_PROFILE,
      ...(credential.encoding ? [credential.encoding] : [])),
    tagLength: 128,
  };
}

async function wrapMaster(
  master: Uint8Array<ArrayBuffer>, vaultId: string, credential: PreparedCredential, signal?: AbortSignal,
): Promise<KeyWrapper> {
  const salt = toHex(randomBytes(ARGON2ID_SALT_SIZE));
  const nonce = toHex(randomBytes(NONCE_SIZE));
  const key = await wrappingKey(credential, salt, signal);
  signal?.throwIfAborted();
  const ciphertext = await crypto.subtle.encrypt(wrapperParams(vaultId, credential, nonce), key, master);
  signal?.throwIfAborted();
  return { kdf: ARGON2ID_PROFILE, salt, nonce, ciphertext: toHex(new Uint8Array(ciphertext)) };
}

function importMaster(master: Uint8Array<ArrayBuffer>) {
  return crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey', 'deriveBits']);
}

function vaultHkdf(vaultId: string, purpose: string): HkdfParams {
  return { name: 'HKDF', hash: 'SHA-256', salt: fromHex(vaultId), info: encode(purpose) };
}

function headerKey(root: CryptoKey, vaultId: string, usage: KeyUsage) {
  return crypto.subtle.deriveKey(
    vaultHkdf(vaultId, 'header authentication key'),
    root, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, [usage],
  );
}

function encodeHeader(header: UnsignedHeader) {
  const fields = ({ kdf, salt, nonce, ciphertext }: KeyWrapper) => [kdf, salt, nonce, ciphertext];
  return encode('header', header.vaultId, header.revision, header.documentProfile,
    fields(header.password), fields(header.recovery), header.recovery.questionIds,
    ...(header.recovery.encoding ? [header.recovery.encoding] : []));
}

async function authenticateHeader(root: CryptoKey, header: UnsignedHeader, signal?: AbortSignal): Promise<VaultHeader> {
  const key = await headerKey(root, header.vaultId, 'sign');
  const tag = await crypto.subtle.sign('HMAC', key, encodeHeader(header));
  signal?.throwIfAborted();
  return { ...header, authenticationTag: toHex(new Uint8Array(tag)) };
}

async function unwrapMaster(header: VaultHeader, credential: PreparedCredential, signal?: AbortSignal) {
  if (credential.kind === 'recovery' &&
      !header.recovery.questionIds.every((id, index) => id === credential.questionIds[index])) {
    throw new VaultAuthenticationError();
  }
  const { salt, nonce, ciphertext } = header[credential.kind];
  const key = await wrappingKey(credential, salt, signal);
  signal?.throwIfAborted();
  let master: Uint8Array<ArrayBuffer>;
  try {
    master = new Uint8Array(await crypto.subtle.decrypt(
      wrapperParams(header.vaultId, credential, nonce), key, fromHex(ciphertext),
    ));
  } catch {
    throw new VaultAuthenticationError('Invalid private vault credentials or damaged key wrapper.');
  }

  try {
    signal?.throwIfAborted();
    const root = await importMaster(master);
    const authKey = await headerKey(root, header.vaultId, 'verify');
    if (!await crypto.subtle.verify('HMAC', authKey, fromHex(header.authenticationTag), encodeHeader(header))) {
      throw new Error('Private vault header authentication failed.');
    }
    signal?.throwIfAborted();
    return { master, root };
  } catch (error) {
    master.fill(0);
    throw error;
  }
}

async function documentCrypto(root: CryptoKey, vaultId: string): Promise<VaultDocumentCrypto> {
  const raw = new Uint8Array(await crypto.subtle.deriveBits(vaultHkdf(vaultId, 'document streaming key'), root, 128));
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  } finally {
    raw.fill(0);
  }

  function documentInfo(context: VaultDocumentContext) {
    if (context.version !== VERSION || !isHex(context.documentId, ID_SIZE) || !isHex(context.generationId, ID_SIZE) ||
        (context.purpose !== undefined && context.purpose !== 'manifest' && context.purpose !== 'reader-state' && context.purpose !== 'library-state')) {
      throw new Error('Malformed or unsupported private document context.');
    }
    const purpose = context.purpose === 'manifest' ? 'document manifest'
      : context.purpose === 'reader-state' ? 'document reader state v1'
        : context.purpose === 'library-state' ? 'library organization v1' : 'document';
    return encode(purpose, vaultId, TINK_STREAM_PROFILE, context.documentId, context.generationId);
  }

  return {
    encrypt: (source, context, signal) => encryptTinkStream(key, source, documentInfo(context), signal),
    decrypt: (source, context, signal) => decryptTinkStream(key, source, documentInfo(context), signal),
  };
}

export async function createVault(password: string, recovery: readonly RecoveryAnswer[], signal?: AbortSignal) {
  const passwordCredential = prepareCredential({ kind: 'password', password });
  const recoveryCredential = prepareCredential({ kind: 'recovery', answers: recovery });
  signal?.throwIfAborted();

  const vaultId = generateVaultObjectId();
  const master = randomBytes(MASTER_SIZE);
  try {
    const root = await importMaster(master);
    const passwordWrapper = await wrapMaster(master, vaultId, passwordCredential, signal);
    const recoveryWrapper = await wrapMaster(master, vaultId, recoveryCredential, signal);
    const header = await authenticateHeader(root, {
      version: VERSION, revision: 1, vaultId, documentProfile: TINK_STREAM_PROFILE,
      password: passwordWrapper,
      recovery: { ...recoveryWrapper, questionIds: recoveryCredential.questionIds, encoding: RECOVERY_ENCODING },
    }, signal);
    const documents = await documentCrypto(root, vaultId);
    signal?.throwIfAborted();
    return { header, documents };
  } finally {
    master.fill(0);
  }
}

export async function unlockVault(header: unknown, credential: VaultCredential, signal?: AbortSignal) {
  const parsed = parseVaultHeader(header);
  const { master, root } = await unwrapMaster(parsed, prepareCredential(credential, parsed.recovery.encoding ?? null), signal);
  master.fill(0);
  const documents = await documentCrypto(root, parsed.vaultId);
  signal?.throwIfAborted();
  return documents;
}

/** Return a replacement header for a revision-checked commit by the caller. */
export async function replaceVaultCredential(
  header: unknown, authorization: VaultCredential, replacement: VaultCredential, signal?: AbortSignal,
): Promise<VaultHeader> {
  const parsed = parseVaultHeader(header);
  if (parsed.revision === MAX_REVISION) throw new Error('Private vault revision limit reached.');
  const next = prepareCredential(replacement);
  const { master, root } = await unwrapMaster(parsed, prepareCredential(authorization, parsed.recovery.encoding ?? null), signal);
  try {
    const wrapper = await wrapMaster(master, parsed.vaultId, next, signal);
    const updated: UnsignedHeader = next.kind === 'password'
      ? { ...parsed, password: wrapper }
      : { ...parsed, recovery: { ...wrapper, questionIds: next.questionIds, encoding: RECOVERY_ENCODING } };
    return await authenticateHeader(root, { ...updated, revision: parsed.revision + 1 }, signal);
  } finally {
    master.fill(0);
  }
}
