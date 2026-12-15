import { useLayoutEffect, useRef, useState } from 'react';
import type { RecoveryAnswer, RecoveryQuestionId, VaultCredential } from '../../core/crypto/vault-crypto';
import { authorizeCredentialChange, type CredentialChange } from '../../features/private-mode/vault-access';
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
  const authorization = useRef<CredentialChange | null>(null);
  const task = useVaultTask();
  const { pending, error } = task;

  useLayoutEffect(() => () => {
    authorization.current?.dispose();
    authorization.current = null;
  }, []);

  function authenticate(credential: VaultCredential) {
    void task.run(credential.kind, (signal) => authorizeCredentialChange(credential, signal), (change) => {
      authorization.current = change;
      setStep('replace');
    }, (change) => change.dispose());
  }

  function save(credential: VaultCredential) {
    const change = authorization.current;
    if (!change) return;
    void task.run('replace', (signal) => change.replace(credential, signal), () => {
      change.dispose();
      authorization.current = null;
      onSaved(credential.kind === 'recovery'
        ? credential.answers.map(({ questionId }) => questionId).sort((first, second) => first - second)
        : undefined);
    });
  }

  function cancel() {
    task.cancel();
    authorization.current?.dispose();
    authorization.current = null;
    onCancel();
  }

  function switchMethod(method: 'password' | 'recovery') {
    task.cancel();
    setStep(method);
  }

  if (step === 'password') {
    return <>
      <p className={styles.help}>Unlock Private Mode to change your credentials.</p>
      <PasswordPrompt pending={pending} error={error} onBack={cancel}
        onSubmit={(password) => authenticate({ kind: 'password', password })}
        alternative={{ label: 'Use recovery questions', onClick: () => switchMethod('recovery') }} />
    </>;
  }
  if (step === 'recovery') {
    return <RecoveryQuestionsForm pending={pending} error={error} questionIds={questionIds} onBack={cancel}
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
