import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useWorkspace } from '../../app/workspace-context';
import type { PrivateCatalog } from '../../features/private-mode/private-library';
import type { RecoveryAnswer } from '../../core/crypto/vault-crypto';
import type { VaultSession } from '../../core/private-storage/vault-session';
import { configurePrivateMode, unlockPrivateMode } from '../../features/private-mode/vault-access';
import { usePrivateConfiguration, useVaultTask } from '../../features/private-mode/use-private-mode';
import { Button } from '../common/Button';
import { NewPasswordForm, PasswordPrompt, PrivateModeLogo, RecoveryQuestionsForm } from './PrivateCredentialForms';
import { PrivateCredentialChange } from './PrivateCredentialChange';
import { PrivateEntryTransition } from './PrivateEntryTransition';
import { PrivateLibrary } from './PrivateLibrary';
import styles from './PrivateMode.module.css';

function PrivateModeFrame({ children, wide, step }: {
  children: ReactNode;
  wide?: boolean;
  step?: number;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return (
    <main className={styles.page} aria-labelledby="private-mode-heading">
      <section className={wide ? styles.wide : styles.panel}>
        <div className={styles.brand}>
          <PrivateModeLogo />
          <h1 id="private-mode-heading" ref={heading} tabIndex={-1}>Private Mode</h1>
        </div>
        {step && <p className={styles.step}>Step {step} of 3</p>}
        {children}
      </section>
    </main>
  );
}

function RiskAcknowledgement({ pending, error, onBack, onCancel, onSubmit }: {
  pending: boolean;
  error: string;
  onBack: () => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return (
    <form className={styles.form} aria-labelledby="private-mode-risks" onSubmit={(event) => {
      event.preventDefault();
      if (acknowledged && !pending) onSubmit();
    }}>
      <h2 id="private-mode-risks" className={styles.legend} ref={heading} tabIndex={-1}>Before you finish</h2>
      <ul className={styles.risks}>
        <li>Private Mode encrypts your books and files and stores them in this browser. WebXReader keeps no external copy of your credentials or encrypted library.</li>
        <li>If you lose both your password and recovery answers, your encrypted library will be inaccessible. There is no developer override or universal recovery password.</li>
        <li>Clearing browser storage, losing your device, or storage corruption may permanently remove your library. You are responsible for keeping independent backups of important books and files.</li>
      </ul>
      <label className={styles.questionChoice}>
        <input type="checkbox" required checked={acknowledged} disabled={pending}
          onChange={(event) => setAcknowledged(event.target.checked)} />
        <span>I understand the risks associated with Private Mode, including the possibility of permanent data loss.</span>
      </label>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.actions}>
        <Button type="button" variant="ghost" className={styles.cancelSetup} onClick={onCancel}>Cancel</Button>
        <Button type="button" onClick={onBack} disabled={pending}>Back</Button>
        <Button type="submit" variant="primary" loading={pending} disabled={!acknowledged}>
          {pending ? 'Saving…' : 'Configure Private Mode'}
        </Button>
      </div>
    </form>
  );
}

export default function PrivateModePage() {
  const { state, refresh } = usePrivateConfiguration();
  const workspace = useWorkspace();
  const [step, setStep] = useState<'entry' | 'password' | 'questionnaire' | 'acknowledge' | 'recover'>('entry');
  const [openingSession, setOpeningSession] = useState<VaultSession>();
  const [unlocked, setUnlocked] = useState<{ session: VaultSession; catalog: PrivateCatalog }>();
  const [message, setMessage] = useState('');
  const [entryError, setEntryError] = useState('');
  const [draftPassword, setDraftPassword] = useState('');
  const [draftAnswers, setDraftAnswers] = useState<readonly RecoveryAnswer[]>([]);
  const task = useVaultTask();
  const connection = useRef<Awaited<ReturnType<typeof unlockPrivateMode>> | null>(null);

  useLayoutEffect(() => {
    document.title = 'WebXReader';
    return () => {
      const active = connection.current;
      connection.current = null;
      active?.dispose();
    };
  }, []);

  function clearDraft() {
    setDraftPassword('');
    setDraftAnswers([]);
  }

  function startEntry(next: Awaited<ReturnType<typeof unlockPrivateMode>>) {
    connection.current = next;
    clearDraft();
    setOpeningSession(next.session);
  }

  function configure() {
    void task.run('configure', (signal) => configurePrivateMode(draftPassword, draftAnswers, signal),
      startEntry, (next) => next.dispose());
  }

  function returnToEntry() {
    task.cancel();
    const active = connection.current;
    connection.current = null;
    active?.dispose();
    clearDraft();
    setOpeningSession(undefined);
    setUnlocked(undefined);
    refresh();
    setStep('entry');
  }

  if (openingSession) {
    return <PrivateEntryTransition session={openingSession} onCancel={returnToEntry}
      onReady={(session, catalog) => {
        if (connection.current?.session !== session || session.signal.aborted) return;
        setOpeningSession(undefined);
        setUnlocked({ session, catalog });
      }}
      onFailure={(session) => {
        if (connection.current?.session !== session) return;
        setEntryError('Could not open Private Mode. Unlock again to retry.');
        returnToEntry();
      }} />;
  }
  if (unlocked) {
    return <PrivateLibrary session={unlocked.session} initial={unlocked.catalog}
      onOrdinaryChange={workspace?.library.refreshBooks} onInvalidated={() => {
        if (connection.current?.session !== unlocked.session) return;
        setEntryError('Private Mode was locked. Unlock again to continue.');
        returnToEntry();
      }} />;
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
          <PasswordPrompt pending={task.pending} error={task.error || entryError} onSubmit={(password) => {
            setMessage('');
            setEntryError('');
            void task.run('password', (signal) => unlockPrivateMode({ kind: 'password', password }, signal),
              startEntry, (next) => next.dispose());
          }} alternative={{ label: 'Forgot password?', onClick: () => {
            task.cancel();
            setMessage('');
            setEntryError('');
            setStep('recover');
          } }} />
        </>}
    </PrivateModeFrame>;
  }
  if (step === 'password') {
    return <PrivateModeFrame step={1}>
      <NewPasswordForm passwordLabel="Password" savedPassword={draftPassword} onBack={returnToEntry}
        onSubmit={(password) => {
          setDraftPassword(password);
          setStep('questionnaire');
        }} />
    </PrivateModeFrame>;
  }
  if (step === 'questionnaire') {
    return <PrivateModeFrame wide step={2}>
      <RecoveryQuestionsForm select draft={{ answers: draftAnswers, onChange: setDraftAnswers }}
        onSubmit={() => setStep('acknowledge')} onBack={() => setStep('password')} onCancel={returnToEntry}
        submitLabel="Continue" />
    </PrivateModeFrame>;
  }
  if (step === 'acknowledge') {
    return <PrivateModeFrame wide step={3}>
      <RiskAcknowledgement pending={task.pending} error={task.error} onSubmit={configure} onCancel={returnToEntry}
        onBack={() => { task.cancel(); setStep('questionnaire'); }} />
    </PrivateModeFrame>;
  }
  return <PrivateModeFrame>
    <p className={styles.centered}>Keep your personal books and files in a separate, encrypted library protected by your password. Your books and files stay in this browser.</p>
    <div className={styles.centered}>
      <Button type="button" variant="primary" size="lg" onClick={() => setStep('password')}>Configure</Button>
    </div>
  </PrivateModeFrame>;
}
