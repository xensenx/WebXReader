import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { RecoveryAnswer, RecoveryQuestionId, VaultCredential } from '../../core/crypto/vault-crypto';
import { VaultAuthenticationError } from '../../core/crypto/vault-crypto';
import { VaultConflictError } from '../../core/private-storage/vault-storage';
import { authorizeCredentialChange, vaultErrorMessage, type CredentialChange } from '../../features/private-mode/vault-access';
import { getPrivateConfiguration, subscribePrivateConfiguration } from '../../features/private-mode/private-configuration';
import { useVaultTask } from '../../features/private-mode/use-private-mode';
import { NewPasswordForm, PasswordPrompt, RecoveryQuestionsForm } from './PrivateCredentialForms';
import styles from './PrivateMode.module.css';

export function PrivateCredentialChange({ replacement, initialMethod = 'password', questionIds, onCancel, onSaved }: {
  replacement: 'password' | 'recovery';
  initialMethod?: 'password' | 'recovery';
  questionIds: readonly RecoveryQuestionId[];
  onCancel: () => void;
  onSaved: (questionIds?: readonly RecoveryQuestionId[]) => void;
}) {
  const [step, setStep] = useState<'password' | 'recovery' | 'replace'>(initialMethod);
  const [authorized, setAuthorized] = useState<{ vaultId: string; revision: number; signal: AbortSignal } | null>(null);
  const [invalidationError, setInvalidationError] = useState('');
  const authorization = useRef<CredentialChange | null>(null);
  const saving = useRef(false);
  const task = useVaultTask();
  const { pending, error, cancel: cancelTask } = task;

  useLayoutEffect(() => () => {
    saving.current = false;
    authorization.current?.dispose();
    authorization.current = null;
  }, []);

  const invalidate = useCallback((message: string) => {
    saving.current = false;
    cancelTask();
    authorization.current?.dispose();
    authorization.current = null;
    setAuthorized(null);
    setInvalidationError(message);
    setStep(initialMethod);
  }, [cancelTask, initialMethod]);

  const onAuthorizedAbort = useEffectEvent(() => {
    if (!saving.current && authorization.current?.signal === authorized?.signal) {
      invalidate('Authorization ended. Authenticate again to continue.');
    }
  });
  useEffect(() => {
    if (!authorized) return;
    if (authorized.signal.aborted) {
      queueMicrotask(onAuthorizedAbort);
      return;
    }
    authorized.signal.addEventListener('abort', onAuthorizedAbort, { once: true });
    return () => authorized.signal.removeEventListener('abort', onAuthorizedAbort);
  }, [authorized]);

  const checkConfiguration = useEffectEvent(() => {
    if (!authorized || step !== 'replace' || saving.current) return;
    const configurationState = getPrivateConfiguration();
    if (configurationState.kind !== 'ready' || !configurationState.configuration) return;
    if (configurationState.configuration.vaultId !== authorized.vaultId
      || configurationState.configuration.revision !== authorized.revision) {
      invalidate('Private Mode changed in another tab. Authenticate again to continue.');
    }
  });
  useEffect(() => {
    if (!authorized || step !== 'replace') return;
    return subscribePrivateConfiguration(checkConfiguration);
  }, [authorized, step]);

  function authenticate(credential: VaultCredential) {
    setInvalidationError('');
    void task.run(credential.kind, (signal) => authorizeCredentialChange(credential, signal), (change) => {
      authorization.current = change;
      setAuthorized({ vaultId: change.vaultId, revision: change.revision, signal: change.signal });
      setStep('replace');
    }, (change) => change.dispose());
  }

  function save(credential: VaultCredential) {
    const change = authorization.current;
    if (!change || saving.current) return;
    saving.current = true;
    void task.run('replace', async (signal) => {
      try {
        await change.replace(credential, signal);
      } finally {
        saving.current = false;
      }
    }, () => {
      change.dispose();
      authorization.current = null;
      setAuthorized(null);
      onSaved(credential.kind === 'recovery'
        ? credential.answers.map(({ questionId }) => questionId).sort((first, second) => first - second)
        : undefined);
    }, undefined, (cause) => {
      if (cause instanceof VaultConflictError || cause instanceof VaultAuthenticationError) {
        invalidate(vaultErrorMessage(cause, 'replace'));
      } else if (cause instanceof DOMException && cause.name === 'AbortError') {
        invalidate('Authorization ended. Authenticate again to continue.');
      }
    });
  }

  function cancel() {
    saving.current = false;
    setInvalidationError('');
    task.cancel();
    authorization.current?.dispose();
    authorization.current = null;
    setAuthorized(null);
    onCancel();
  }

  function switchMethod(method: 'password' | 'recovery') {
    setInvalidationError('');
    task.cancel();
    setStep(method);
  }

  const authError = error || invalidationError;
  if (step === 'password') {
    return <>
      <p className={styles.help}>Unlock Private Mode to change your credentials.</p>
      <PasswordPrompt pending={pending} error={authError} onBack={cancel}
        onSubmit={(password) => authenticate({ kind: 'password', password })}
        alternative={{ label: 'Use recovery questions', onClick: () => switchMethod('recovery') }} />
    </>;
  }
  if (step === 'recovery') {
    return <RecoveryQuestionsForm pending={pending} error={authError} questionIds={questionIds} onBack={cancel}
      backLabel={initialMethod === 'recovery' ? 'Back' : 'Cancel'}
      submitLabel="Continue"
      onSubmit={(answers) => authenticate({ kind: 'recovery', answers })}
      alternative={initialMethod === 'password'
        ? { label: 'Use password', onClick: () => switchMethod('password') }
        : undefined} />;
  }
  if (replacement === 'recovery') {
    return <RecoveryQuestionsForm pending={pending} error={error} questionIds={questionIds} onBack={cancel}
      backLabel="Cancel" submitLabel="Save recovery questions" select
      onSubmit={(answers: readonly RecoveryAnswer[]) => save({ kind: 'recovery', answers })} />;
  }
  return <NewPasswordForm pending={pending} error={error} onBack={cancel} backLabel="Cancel" submitLabel="Save password"
    onSubmit={(password) => save({ kind: 'password', password })} />;
}
