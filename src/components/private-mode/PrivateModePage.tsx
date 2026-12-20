import { useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { UNSAFE_DataRouterContext, useNavigate } from 'react-router-dom';
import { useWorkspace } from '../../app/workspace-context';
import { DEFAULT_PRIVATE_RETENTION, type PrivateRetention } from '../../core/private-storage/retention';
import { subscribeVaultEvents } from '../../features/private-mode/vault-events';
import { usePrivateSessionController } from '../../features/private-mode/private-session-context';
import { loadPrivateCatalog, type PrivateCatalog } from '../../features/private-mode/private-library';
import { readPrivateOrganization, type PrivateOrganization } from '../../features/private-mode/private-library-operations';
import type { RecoveryAnswer } from '../../core/crypto/vault-crypto';
import type { VaultSession } from '../../core/private-storage/vault-session';
import { configurePrivateMode, unlockPrivateMode } from '../../features/private-mode/vault-access';
import { usePrivateConfiguration, useVaultTask } from '../../features/private-mode/use-private-mode';
import { Button } from '../common/Button';
import { NewPasswordForm, PasswordPrompt, PrivateModeLogo, RecoveryQuestionsForm } from './PrivateCredentialForms';
import { PrivateCredentialChange } from './PrivateCredentialChange';
import { PrivateEntryTransition } from './PrivateEntryTransition';
import { PrivateLibraryWorkspace } from './PrivateLibraryWorkspace';
import { PrivateReader } from './PrivateReader';
import { PrivateExitPrompt } from './PrivateExitPrompt';
import styles from './PrivateMode.module.css';

function PrivateModeFrame({ children, wide, step, busy }: {
  children?: ReactNode;
  wide?: boolean;
  step?: number;
  busy?: boolean;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return (
    <main className={styles.page} aria-labelledby="private-mode-heading" aria-busy={busy || undefined}>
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
        <li>Clearing browser storage, losing your device, or storage corruption may permanently remove your library. Ordinary Library backups do not include Private Mode, and Private Mode backups are currently unavailable, so keep independent backups of important books and files.</li>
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
  const sessionOwner = usePrivateSessionController();
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  const [resuming, setResuming] = useState(() => sessionOwner.state === 'suspended');
  const navigate = useNavigate();
  const [step, setStep] = useState<'entry' | 'password' | 'questionnaire' | 'acknowledge' | 'recover'>('entry');
  const [openingSession, setOpeningSession] = useState<VaultSession>();
  const [unlocked, setUnlocked] = useState<{ session: VaultSession; catalog: PrivateCatalog; organization: PrivateOrganization }>();
  const [reader, setReader] = useState<{ index: number; ids: string[] }>();
  const [message, setMessage] = useState('');
  const [entryError, setEntryError] = useState('');
  const [draftPassword, setDraftPassword] = useState('');
  const [draftAnswers, setDraftAnswers] = useState<readonly RecoveryAnswer[]>([]);
  const task = useVaultTask();
  const surface = useRef<HTMLDivElement>(null);
  const escapeAt = useRef<number | undefined>(undefined);
  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => {});
  const dispatchKey = useCallback((event: KeyboardEvent) => keyHandler.current(event), []);
  const connection = useRef<Awaited<ReturnType<typeof unlockPrivateMode>> | null>(null);
  const entryLifetime = useRef<AbortController | null>(null);
  const retention = useRef(DEFAULT_PRIVATE_RETENTION);
  const getRetention = useCallback(() => retention.current, []);
  useLayoutEffect(() => {
    if (state.kind === 'ready') retention.current = state.configuration?.retention ?? DEFAULT_PRIVATE_RETENTION;
  }, [state]);

  const resumeRetained = useEffectEvent(async (signal: AbortSignal) => {
    if (signal.aborted) return;
    const next = sessionOwner.resume();
    if (!next) {
      setResuming(false);
      return;
    }
    connection.current = next;
    const active = AbortSignal.any([signal, next.session.signal]);
    try {
      await next.session.checkAccess(active);
      const [catalog, organization] = await Promise.all([loadPrivateCatalog(next.session, active), readPrivateOrganization(next.session, active)]);
      await next.session.checkAccess(active);
      if (active.aborted || connection.current !== next) return;
      setUnlocked({ session: next.session, catalog, organization });
      setResuming(false);
    } catch {
      if (signal.aborted || connection.current !== next) return;
      refresh();
      returnToEntry();
    }
  });
  useLayoutEffect(() => {
    document.title = 'WebXReader';
    const lifetime = new AbortController();
    entryLifetime.current = lifetime;
    return () => {
      lifetime.abort();
      entryLifetime.current = null;
      const active = connection.current;
      connection.current = null;
      if (active) sessionOwner.release(active);
    };
  }, [sessionOwner]);

  useEffect(() => {
    const lifetime = entryLifetime.current;
    // Strict Mode can replay layout effects after their microtasks, during the passive
    // effect flush. Claim the one-shot retained connection only after that flush.
    if (lifetime) void Promise.resolve().then(() => resumeRetained(lifetime.signal));
  }, [sessionOwner]);

  function clearDraft() {
    setDraftPassword('');
    setDraftAnswers([]);
  }

  function startEntry(next: Awaited<ReturnType<typeof unlockPrivateMode>>) {
    sessionOwner.activate(next);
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
    if (active) sessionOwner.release(active);
    setResuming(false);
    if (document.fullscreenElement) void document.exitFullscreen?.().catch(() => {});
    clearDraft();
    setOpeningSession(undefined);
    setUnlocked(undefined);
    setReader(undefined);
    setStep('entry');
  }

  function leavePrivateMode(lock: boolean, policy: PrivateRetention, authorizedOnly = false): boolean {
    const active = connection.current;
    connection.current = null;
    if (active) {
      if (lock) sessionOwner.release(active);
      else if (!sessionOwner.suspend(active, policy, !authorizedOnly)) {
        connection.current = active;
        return false;
      }
    }
    if (surface.current) surface.current.hidden = true;
    document.getSelection()?.removeAllRanges();
    if (document.fullscreenElement) void document.exitFullscreen?.().catch(() => {});
    clearDraft();
    setOpeningSession(undefined);
    setResuming(false);
    setUnlocked(undefined);
    setReader(undefined);
    return true;
  }

  const unlockedSession = unlocked?.session;
  const onSessionRevoked = useEffectEvent(() => {
    if (connection.current?.session !== unlockedSession) return;
    if (surface.current) surface.current.hidden = true;
    returnToEntry();
  });
  useLayoutEffect(() => {
    if (!unlockedSession) return;
    const revoke = () => onSessionRevoked();
    if (unlockedSession.signal.aborted) revoke();
    else unlockedSession.signal.addEventListener('abort', revoke, { once: true });
    return () => unlockedSession.signal.removeEventListener('abort', revoke);
  }, [unlockedSession]);

  const checkVisibleSession = useEffectEvent(() => {
    const current = connection.current;
    if (!current || document.visibilityState === 'hidden') return;
    void current.session.checkAccess().catch(() => {
      if (connection.current === current) { refresh(); returnToEntry(); }
    });
  });
  const onReset = useEffectEvent(() => returnToEntry());
  useLayoutEffect(() => subscribeVaultEvents((event) => {
    if (event === 'revoking' || event === 'reset') onReset();
  }), []);
  useLayoutEffect(() => {
    const check = () => checkVisibleSession();
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);

  const presentation = unlocked ? (reader ? 'reader' : 'library') : 'ordinary';
  const setPresentation = workspace?.setPrivatePresentation;
  useLayoutEffect(() => {
    setPresentation?.(presentation);
    return () => setPresentation?.('ordinary');
  }, [presentation, setPresentation]);

  function emergencyLock() {
    escapeAt.current = undefined;
    if (surface.current) surface.current.hidden = true;
    document.getSelection()?.removeAllRanges();
    flushSync(() => {
      returnToEntry();
      sessionOwner.lock();
      navigate('/', { replace: true });
    });
  }

  const onPrivateKey = useEffectEvent((event: KeyboardEvent) => {
    if (reader && (event.ctrlKey || event.metaKey) && ['p', 's'].includes(event.key.toLowerCase())) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (event.key !== 'Escape' || event.repeat) return;
    const now = performance.now();
    if (escapeAt.current === undefined || now - escapeAt.current > 500) {
      escapeAt.current = now;
      return;
    }
    escapeAt.current = undefined;
    event.preventDefault();
    event.stopImmediatePropagation();
    emergencyLock();
  });
  const onPageHide = useEffectEvent(() => {
    if (surface.current) surface.current.hidden = true;
    returnToEntry();
  });
  useLayoutEffect(() => {
    keyHandler.current = (event) => onPrivateKey(event);
    window.addEventListener('keydown', dispatchKey, true);
    const hide = () => onPageHide();
    window.addEventListener('pagehide', hide);
    return () => {
      window.removeEventListener('keydown', dispatchKey, true);
      window.removeEventListener('pagehide', hide);
    };
  }, [dispatchKey]);

  if (openingSession) {
    return <PrivateEntryTransition session={openingSession} onCancel={returnToEntry}
      onReady={(session, catalog, organization) => {
        if (connection.current?.session !== session || session.signal.aborted) return;
        setOpeningSession(undefined);
        setUnlocked({ session, catalog, organization });
      }}
      onFailure={(session) => {
        if (connection.current?.session !== session) return;
        setEntryError('Could not open Private Mode. Unlock again to retry.');
        refresh();
        returnToEntry();
      }} />;
  }
  if (resuming && !unlocked) {
    return <>
      <div ref={surface} className={styles.privateSurface}><PrivateModeFrame busy /></div>
      {dataRouter && <PrivateExitPrompt surface={surface} onExit={leavePrivateMode} getRetention={getRetention}
        canBlock={() => !!connection.current && !connection.current.session.signal.aborted} />}
    </>;
  }
  if (unlocked) {
    const invalidate = () => {
      if (connection.current?.session !== unlocked.session) return;
      setEntryError('Private Mode was locked. Unlock again to continue.');
      refresh();
      returnToEntry();
    };
    return <>
      <div ref={surface} className={styles.privateSurface}>
      <PrivateLibraryWorkspace session={unlocked.session} initial={unlocked.catalog} initialOrganization={unlocked.organization}
        onLockAndExit={emergencyLock}
        onOrdinaryChange={workspace?.refreshOrdinaryLibrary} onInvalidated={invalidate}
        onCatalogChange={(catalog) => setUnlocked((current) => current && { ...current, catalog })}
        onOpen={(id, ids) => {
          if (unlocked.session.signal.aborted || !unlocked.catalog.books.some((book) => book.id === id)) return;
          const index = ids.indexOf(id);
          if (index >= 0) setReader({ index, ids });
        }}>
      {reader && <PrivateReader key={reader.ids[reader.index]} session={unlocked.session} bookId={reader.ids[reader.index]}
        onBack={() => {
          setReader(undefined);
          if (document.fullscreenElement) void document.exitFullscreen?.().catch(() => {});
        }}
        onAdjacent={(direction) => setReader((current) => {
          if (!current) return current;
          const index = current.index + direction;
          return index >= 0 && index < current.ids.length ? { ...current, index } : current;
        })}
        canGoPrevious={reader.index > 0} canGoNext={reader.index < reader.ids.length - 1}
        onKeyDown={dispatchKey} onInvalidated={invalidate} />}
      </PrivateLibraryWorkspace>
      </div>
      {dataRouter && <PrivateExitPrompt surface={surface} onExit={leavePrivateMode} getRetention={getRetention}
        canBlock={() => connection.current?.session === unlocked.session && !unlocked.session.signal.aborted} />}
    </>;
  }
  if (state.kind === 'loading') {
    return <PrivateModeFrame busy />;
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
        ? <PrivateCredentialChange key={`${state.configuration.vaultId}:${state.configuration.questionIds.join(',')}`} replacement="password" initialMethod="recovery"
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
