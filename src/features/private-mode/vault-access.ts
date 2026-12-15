import { VaultAuthenticationError, type RecoveryAnswer, type RecoveryQuestionId, type VaultCredential } from '../../core/crypto/vault-crypto';
import { openIndexedDbVault, type IndexedDbVaultStorage } from '../../core/private-storage/indexeddb-vault';
import { VaultSession } from '../../core/private-storage/vault-session';
import { VaultConflictError } from '../../core/private-storage/vault-storage';
import { newPasswordError } from './credentials';

export interface PrivateConfiguration {
  readonly questionIds: readonly RecoveryQuestionId[];
}

interface VaultConnection {
  readonly session: VaultSession;
  dispose(): void;
}

export async function readPrivateConfiguration(signal: AbortSignal): Promise<PrivateConfiguration | null> {
  const storage = await openIndexedDbVault();
  try {
    const header = await storage.readHeader(signal);
    return header ? { questionIds: header.recovery.questionIds } : null;
  } finally {
    storage.close();
  }
}

async function connect(
  signal: AbortSignal,
  open: (storage: IndexedDbVaultStorage) => Promise<VaultSession>,
): Promise<VaultConnection> {
  signal.throwIfAborted();
  const storage = await openIndexedDbVault();
  let session: VaultSession | undefined;
  try {
    signal.throwIfAborted();
    session = await open(storage);
    signal.throwIfAborted();
  } catch (error) {
    session?.lock();
    storage.close();
    throw error;
  }
  const active = session;
  return {
    session: active,
    dispose() {
      active.lock();
      storage.close();
    },
  };
}

function validateNewPassword(password: string) {
  const error = newPasswordError(password, password);
  if (error) throw new Error(error);
}

export async function configurePrivateMode(password: string, answers: readonly RecoveryAnswer[], signal: AbortSignal) {
  validateNewPassword(password);
  return connect(signal, (storage) => VaultSession.initialize(storage, password, answers, { signal }));
}

export function unlockPrivateMode(credential: VaultCredential, signal: AbortSignal) {
  return connect(signal, (storage) => VaultSession.unlock(storage, credential, { signal }));
}

export interface CredentialChange {
  replace(replacement: VaultCredential, signal: AbortSignal): Promise<void>;
  dispose(): void;
}

export async function authorizeCredentialChange(credential: VaultCredential, signal: AbortSignal): Promise<CredentialChange> {
  const connection = await unlockPrivateMode(credential, signal);
  const revision = connection.session.credentialRevision;
  // PM02 rechecks the authorizing credential when replacing a wrapper. Keep
  // the proof in this disposable closure, outside the forms and route state.
  let authorization: VaultCredential | undefined = credential;
  return {
    async replace(replacement, changeSignal) {
      const proof = authorization;
      if (!proof) throw new DOMException('Credential authorization ended.', 'AbortError');
      if (replacement.kind === 'password') validateNewPassword(replacement.password);
      await connection.session.replaceCredential(revision, proof, replacement, changeSignal);
    },
    dispose() {
      authorization = undefined;
      connection.dispose();
    },
  };
}

export type VaultAction = 'configure' | 'password' | 'recovery' | 'replace';

export function vaultErrorMessage(error: unknown, action: VaultAction): string {
  if (error instanceof VaultConflictError) {
    return action === 'configure'
      ? 'Private Mode was configured elsewhere. Return to Private Mode and try again.'
      : 'Private Mode changed in another tab. Return and authenticate again.';
  }
  if (error instanceof VaultAuthenticationError) {
    if (action === 'password') return 'Incorrect password or the private vault could not be unlocked.';
    if (action === 'recovery') return 'The answers did not match or the private vault could not be unlocked.';
  }
  if (error instanceof DOMException && error.name === 'QuotaExceededError') {
    return 'Browser storage is full. Free some space and try again.';
  }
  switch (action) {
    case 'configure': return 'Could not configure Private Mode. Check that browser storage is available and try again.';
    case 'password':
    case 'recovery': return 'Could not unlock Private Mode. Check that browser storage is available and try again.';
    case 'replace': return 'Could not save the credential change. Check that browser storage is available and try again.';
  }
}
