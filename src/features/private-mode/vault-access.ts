import { VaultAuthenticationError, type RecoveryAnswer, type RecoveryQuestionId, type VaultCredential } from '../../core/crypto/vault-crypto';
import { openIndexedDbVault, readExistingVaultConfiguration, type IndexedDbVaultStorage } from '../../core/private-storage/indexeddb-vault';
import { VaultSession } from '../../core/private-storage/vault-session';
import type { RetainedVaultSession } from '../../core/private-storage/vault-session';
import { VaultConflictError } from '../../core/private-storage/vault-storage';
import type { PrivateRetention } from '../../core/private-storage/retention';
import { newPasswordError } from './credentials';
import { publishVaultEvent, subscribeVaultEvents } from './vault-events';

export interface PrivateConfiguration {
  readonly questionIds: readonly RecoveryQuestionId[];
  readonly vaultId: string;
  readonly revision: number;
  readonly retention: PrivateRetention;
}

export interface RetainedVaultConnection {
  resume(): VaultConnection;
  dispose(): void;
}

export interface VaultConnection {
  readonly session: VaultSession;
  suspend(): RetainedVaultConnection;
  dispose(): void;
}

export async function readPrivateConfiguration(signal: AbortSignal): Promise<PrivateConfiguration | null> {
  const config = await readExistingVaultConfiguration(signal);
  return config ? {
    questionIds: config.header.recovery.questionIds,
    vaultId: config.header.vaultId,
    revision: config.header.revision,
    retention: config.retention,
  } : null;
}

async function connect(
  signal: AbortSignal,
  open: (storage: IndexedDbVaultStorage, signal: AbortSignal) => Promise<VaultSession>,
): Promise<VaultConnection> {
  signal.throwIfAborted();
  const revoked = new AbortController();
  const opening = AbortSignal.any([signal, revoked.signal]);
  let storage: IndexedDbVaultStorage | undefined;
  let active: VaultSession | undefined;
  let retained: RetainedVaultSession | undefined;
  const unsubscribe = subscribeVaultEvents((event) => {
    if (event === 'revoking' || event === 'reset') dispose();
  });

  function dispose() {
    revoked.abort();
    unsubscribe();
    const session = active;
    const saved = retained;
    active = undefined;
    retained = undefined;
    session?.lock();
    saved?.dispose();
    storage?.close();
  }

  function wrap(session: VaultSession): VaultConnection {
    active = session;
    return {
      session,
      dispose() { if (active === session) dispose(); },
      suspend() {
        if (active !== session || revoked.signal.aborted) throw new Error('Private session is no longer active.');
        if (session.signal.aborted) { dispose(); throw session.signal.reason; }
        active = undefined;
        const saved = session.suspend();
        retained = saved;
        return {
          resume() {
            if (retained !== saved || revoked.signal.aborted) throw new Error('Private session is no longer retained.');
            retained = undefined;
            return wrap(saved.resume());
          },
          dispose() { if (retained === saved) dispose(); },
        };
      },
    };
  }
  try {
    storage = await openIndexedDbVault();
    opening.throwIfAborted();
    active = await open(storage, opening);
    opening.throwIfAborted();
    return wrap(active);
  } catch (error) {
    dispose();
    throw error;
  }
}

function validateNewPassword(password: string) {
  const error = newPasswordError(password, password);
  if (error) throw new Error(error);
}

export async function configurePrivateMode(password: string, answers: readonly RecoveryAnswer[], signal: AbortSignal) {
  validateNewPassword(password);
  try {
    const connection = await connect(signal, (storage, active) => VaultSession.initialize(storage, password, answers, { signal: active }));
    publishVaultEvent('configured');
    return connection;
  } catch (error) {
    // Cancellation can race with an already committed header.
    publishVaultEvent('configuration');
    throw error;
  }
}

export function unlockPrivateMode(credential: VaultCredential, signal: AbortSignal) {
  return connect(signal, (storage, active) => VaultSession.unlock(storage, credential, { signal: active }));
}

export async function setPrivateRetention(vaultId: string, retention: PrivateRetention): Promise<void> {
  const storage = await openIndexedDbVault();
  try {
    await storage.setRetention(vaultId, retention);
    publishVaultEvent('retention');
  } finally { storage.close(); }
}

export interface ExpectedVaultTarget {
  readonly vaultId: string;
  readonly revision?: number;
}

export async function clearPrivateMode(password: string, expected: ExpectedVaultTarget, signal: AbortSignal): Promise<void> {
  const storage = await openIndexedDbVault();
  try {
    await VaultSession.reset(storage, password, {
      signal,
      expectedVaultId: expected.vaultId,
      expectedRevision: expected.revision,
      onVerified: () => publishVaultEvent('revoking'),
    });
    publishVaultEvent('reset');
  } finally { storage.close(); }
}

export interface CredentialChange {
  readonly vaultId: string;
  readonly revision: number;
  readonly signal: AbortSignal;
  replace(replacement: VaultCredential, signal: AbortSignal): Promise<void>;
  dispose(): void;
}

export async function authorizeCredentialChange(credential: VaultCredential, signal: AbortSignal): Promise<CredentialChange> {
  signal.throwIfAborted();
  const revoked = new AbortController();
  const opening = AbortSignal.any([revoked.signal, signal]);
  // PM02 rechecks the authorizing credential when replacing a wrapper. Keep
  // the proof in this disposable closure, outside the forms and route state.
  let authorization: VaultCredential | undefined = credential;
  let connection: VaultConnection | undefined;
  let disposed = false;
  let inFlight = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    authorization = undefined;
    const active = connection;
    connection = undefined;
    revoked.abort(new DOMException('Credential authorization ended.', 'AbortError'));
    active?.session.signal.removeEventListener('abort', dispose);
    globalThis.window?.removeEventListener('pagehide', dispose);
    active?.dispose();
  };
  // Register document-lifetime revocation before async authentication begins.
  globalThis.window?.addEventListener('pagehide', dispose);
  try {
    const unlocked = await unlockPrivateMode(credential, opening);
    if (disposed || opening.aborted || unlocked.session.signal.aborted) {
      unlocked.dispose();
      const reason = revoked.signal.aborted
        ? revoked.signal.reason
        : opening.aborted
          ? opening.reason
          : new DOMException('Credential authorization ended.', 'AbortError');
      dispose();
      throw reason;
    }
    connection = unlocked;
    const vaultId = unlocked.session.vaultId;
    const revision = unlocked.session.credentialRevision;
    unlocked.session.signal.addEventListener('abort', dispose, { once: true });
    if (disposed || opening.aborted || unlocked.session.signal.aborted) {
      dispose();
      throw new DOMException('Credential authorization ended.', 'AbortError');
    }
    return {
      vaultId,
      revision,
      signal: revoked.signal,
      async replace(replacement, changeSignal) {
        const proof = authorization;
        const active = connection;
        if (disposed || !proof || !active) throw new DOMException('Credential authorization ended.', 'AbortError');
        if (inFlight) throw new Error('A credential change is already in progress.');
        if (replacement.kind === 'password') validateNewPassword(replacement.password);
        inFlight = true;
        const combined = AbortSignal.any([revoked.signal, changeSignal]);
        try {
          await active.session.replaceCredential(revision, proof, replacement, combined);
          dispose();
        } catch (error) {
          if (disposed || active.session.signal.aborted || error instanceof VaultConflictError || error instanceof VaultAuthenticationError) {
            dispose();
          }
          throw error;
        } finally {
          inFlight = false;
          // Read the committed header even if cancellation raced with replacement.
          publishVaultEvent('configuration');
        }
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export type VaultAction = 'configure' | 'password' | 'recovery' | 'replace' | 'reset';

export function vaultErrorMessage(error: unknown, action: VaultAction): string {
  if (error instanceof VaultConflictError) {
    return action === 'configure'
      ? 'Private Mode was configured elsewhere. Return to Private Mode and try again.'
      : 'Private Mode changed in another tab. Return and authenticate again.';
  }
  if (error instanceof VaultAuthenticationError) {
    if (action === 'password' || action === 'reset') return 'Incorrect password or the private vault could not be unlocked.';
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
    case 'reset': return 'Could not clear Private Mode. Check browser storage and try again.';
  }
}
