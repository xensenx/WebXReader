import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { RecoveryAnswer } from '../../core/crypto/vault-crypto';
import { configurePrivateMode, unlockPrivateMode } from '../../features/private-mode/vault-access';
import { usePrivateConfiguration, useVaultTask } from '../../features/private-mode/use-private-mode';
import { Button } from '../common/Button';
import { NewPasswordForm, PasswordPrompt, PrivateModeLogo, RecoveryQuestionsForm } from './PrivateCredentialForms';
import { PrivateCredentialChange } from './PrivateCredentialChange';
import styles from './PrivateMode.module.css';

function PrivateModeFrame({ children, wide, focusHeading }: { children: ReactNode; wide?: boolean; focusHeading?: boolean }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusHeading) heading.current?.focus();
  }, [focusHeading]);
  return (
    <main className={styles.page} aria-labelledby="private-mode-heading">
      <section className={wide ? styles.wide : styles.panel}>
        <div className={styles.brand}>
          <PrivateModeLogo />
          <h1 id="private-mode-heading" ref={heading} tabIndex={-1}>Private Mode</h1>
        </div>
        {children}
      </section>
    </main>
  );
}

export default function PrivateModePage() {
  const { state, refresh } = usePrivateConfiguration();
  const [step, setStep] = useState<'entry' | 'password' | 'questionnaire' | 'recover' | 'authenticated'>('entry');
  const [message, setMessage] = useState('');
  const task = useVaultTask();
  const draftPassword = useRef('');
  const connection = useRef<Awaited<ReturnType<typeof unlockPrivateMode>> | null>(null);

  useLayoutEffect(() => () => {
    draftPassword.current = '';
    connection.current?.dispose();
    connection.current = null;
  }, []);

  function authenticated(next: Awaited<ReturnType<typeof unlockPrivateMode>>) {
    connection.current = next;
    draftPassword.current = '';
    setStep('authenticated');
  }

  function configure(answers: readonly RecoveryAnswer[]) {
    void task.run('configure', (signal) => configurePrivateMode(draftPassword.current, answers, signal),
      authenticated, (next) => next.dispose());
  }

  function returnToEntry() {
    task.cancel();
    draftPassword.current = '';
    refresh();
    setStep('entry');
  }

  if (step === 'authenticated') {
    return <PrivateModeFrame focusHeading><p className={styles.centered} role="status">Private Mode is unlocked.</p></PrivateModeFrame>;
  }
  if (state.kind === 'loading') {
    return <PrivateModeFrame><p className={styles.centered} role="status">Checking Private Mode…</p></PrivateModeFrame>;
  }
  if (state.kind === 'error') {
    return <PrivateModeFrame>
      <p className={styles.error} role="alert">Could not read Private Mode settings. Check that browser storage is available.</p>
      <div className={styles.centered}><Button type="button" onClick={refresh}>Try again</Button></div>
    </PrivateModeFrame>;
  }
  if (state.configuration) {
    return <PrivateModeFrame wide={step === 'recover'}>
      {step === 'recover'
        ? <PrivateCredentialChange replacement="password" initialMethod="recovery"
          questionIds={state.configuration.questionIds} onCancel={returnToEntry} onSaved={() => {
            setMessage('Password updated. Unlock with your new password.');
            returnToEntry();
          }} />
        : <>
          {message && <p className={styles.notice} role="status">{message}</p>}
          <p className={styles.centered}>Enter your password to unlock your private library.</p>
          <PasswordPrompt pending={task.pending} error={task.error} onSubmit={(password) => {
            setMessage('');
            void task.run('password', (signal) => unlockPrivateMode({ kind: 'password', password }, signal),
              authenticated, (next) => next.dispose());
          }} alternative={{ label: 'Forgot password?', onClick: () => {
            task.cancel();
            setMessage('');
            setStep('recover');
          } }} />
        </>}
    </PrivateModeFrame>;
  }
  if (step === 'password') {
    return <PrivateModeFrame>
      <NewPasswordForm passwordLabel="Password" onBack={returnToEntry}
        onSubmit={(password) => {
          draftPassword.current = password;
          setStep('questionnaire');
        }} />
    </PrivateModeFrame>;
  }
  if (step === 'questionnaire') {
    return <PrivateModeFrame wide>
      <RecoveryQuestionsForm select pending={task.pending} error={task.error} onSubmit={configure}
        onBack={() => {
          if (task.pending) {
            returnToEntry();
          } else {
            task.cancel();
            draftPassword.current = '';
            setStep('password');
          }
        }} backLabel={task.pending ? 'Cancel' : 'Back'} submitLabel="Configure Private Mode"
        notice={<p className={styles.notice}>
          Private documents are encrypted and stored on this device. WebXReader keeps no remote copy of the vault or its credentials.
          Clearing browser storage may permanently remove private documents. If you lose both your password and recovery answers, you may lose access to your private library.
        </p>} />
    </PrivateModeFrame>;
  }
  return <PrivateModeFrame>
    <p className={styles.centered}>Keep your personal documents in a separate, encrypted library protected by your password. Your documents and credentials remain stored locally on your device.</p>
    <div className={styles.centered}>
      <Button type="button" variant="primary" size="lg" onClick={() => setStep('password')}>Configure</Button>
    </div>
  </PrivateModeFrame>;
}
