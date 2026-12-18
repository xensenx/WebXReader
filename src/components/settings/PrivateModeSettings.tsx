import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { usePrivateConfiguration, useVaultTask } from '../../features/private-mode/use-private-mode';
import { clearPrivateMode, setPrivateRetention } from '../../features/private-mode/vault-access';
import { subscribeVaultEvents } from '../../features/private-mode/vault-events';
import { DEFAULT_PRIVATE_RETENTION, PRIVATE_RETENTION_OPTIONS, normalizePrivateRetention, type PrivateRetention } from '../../core/private-storage/retention';
import { Button } from '../common/Button';
import { DropdownSelect } from '../common/DropdownSelect';
import { Modal } from '../common/Modal';
import { PasswordPrompt, PrivateModeLogo } from '../private-mode/PrivateCredentialForms';
import { PrivateCredentialChange } from '../private-mode/PrivateCredentialChange';
import privateStyles from '../private-mode/PrivateMode.module.css';
import styles from './SettingsView.module.css';

export default function PrivateModeSettings() {
  const { state, refresh } = usePrivateConfiguration();
  const navigate = useNavigate();
  const [action, setAction] = useState<'password' | 'recovery' | 'reset' | null>(null);
  const [message, setMessage] = useState('');
  const [preferenceError, setPreferenceError] = useState('');
  const [savingRetention, setSavingRetention] = useState(false);
  const resetTask = useVaultTask();
  useEffect(() => subscribeVaultEvents((event) => {
    if (event === 'reset') setAction((current) => current === 'reset' ? current : null);
  }), []);
  const trigger = useRef<HTMLElement | null>(null);
  const configuration = state.kind === 'ready' ? state.configuration : null;
  const close = () => {
    if (resetTask.pending) return;
    resetTask.cancel();
    setAction(null);
  };

  async function changeRetention(retention: PrivateRetention) {
    if (!configuration || savingRetention) return;
    setSavingRetention(true);
    setPreferenceError('');
    try { await setPrivateRetention(configuration.vaultId, retention); }
    catch { setPreferenceError('Could not save the Private Mode retention setting.'); }
    finally { setSavingRetention(false); }
  }

  return (
    <section className={styles.card} aria-labelledby="private-mode-settings-title" aria-busy={state.kind === 'loading' || undefined}>
      <div className={styles.cardHeader}>
        <div className={styles.cardTitleGroup}>
          <h2 className={styles.cardTitle} id="private-mode-settings-title">Private Mode</h2>
          {state.kind === 'ready' && <p className={styles.cardDesc}>
            {configuration ? 'Private Mode is configured on this device.' : 'Private Mode is not configured.'}
          </p>}
        </div>
      </div>
      {state.kind === 'error' && <>
        <p role="alert">Could not check the Private Mode configuration.</p>
        <div><Button type="button" onClick={refresh}>Try again</Button></div>
      </>}
      {state.kind === 'ready' && !configuration && <div>
        <Button type="button" variant="primary" onClick={() => void navigate('/private-mode')}>Configure Private Mode</Button>
      </div>}
      {message && <p className={styles.infoBox} role="status">{message}</p>}
      {state.kind !== 'loading' && <div className={styles.row}>
        <div className={styles.rowCol}>
          <span className={styles.rowLabel}>Remain unlocked after exiting</span>
          <span className={styles.rowDesc}>Choose how long Private Mode remains unlocked after you exit without locking it.</span>
        </div>
        <DropdownSelect className={styles.select} ariaLabel="Remain unlocked after exiting"
          value={String(configuration?.retention ?? DEFAULT_PRIVATE_RETENTION)}
          disabled={!configuration || savingRetention} onChange={(value) => {
            void changeRetention(normalizePrivateRetention(value === 'manual' ? value : Number(value)));
          }} options={PRIVATE_RETENTION_OPTIONS.map((option) => ({
            value: String(option),
            label: option === 'manual' ? 'Until manually locked' : option === 60 ? '1 hour' : option === 1 ? '1 minute' : `${option} minutes`,
          }))} />
      </div>}
      {preferenceError && <p role="alert">{preferenceError}</p>}
      {configuration && <>
        <div className={styles.row}>
          <span className={styles.rowLabel}>Private Mode password</span>
          <Button type="button" onClick={(event) => {
            trigger.current = event.currentTarget;
            setMessage('');
            setAction('password');
          }}>Change password</Button>
        </div>
        <div className={styles.row}>
          <span className={styles.rowLabel}>Recovery questionnaire</span>
          <Button type="button" onClick={(event) => {
            trigger.current = event.currentTarget;
            setMessage('');
            setAction('recovery');
          }}>Change recovery questions</Button>
        </div>
      </>}
      {state.kind !== 'loading' && <div className={styles.row}>
        <div>
          <span className={styles.rowLabel}>Clear Private Mode</span>
          <p className={styles.cardDesc}>Permanently delete the private library and its configuration.</p>
        </div>
        <Button type="button" variant="danger" disabled={!configuration} onClick={(event) => {
          trigger.current = event.currentTarget;
          setMessage('');
          setAction('reset');
        }}>Clear Private Mode</Button>
      </div>}
      <Modal isOpen={!!configuration && action !== null && action !== 'reset'} title={action === 'recovery' ? 'Change recovery questions' : 'Change Private Mode password'}
        titleAddon={<PrivateModeLogo className={privateStyles.settingsLogo} />} size="md"
        returnFocusRef={trigger} onClose={close}>
        {configuration && action && action !== 'reset' && <div className={privateStyles.dialogContent}>
          <PrivateCredentialChange key={`${configuration.vaultId}:${configuration.questionIds.join(',')}`} replacement={action} questionIds={configuration.questionIds} onCancel={close}
            onSaved={() => {
              setMessage(action === 'recovery' ? 'Recovery questions updated.' : 'Private Mode password updated.');
              close();
            }} />
        </div>}
      </Modal>
      <Modal isOpen={action === 'reset'} title="Clear Private Mode?" size="sm" returnFocusRef={trigger} onClose={close}>
        <div className={privateStyles.dialogContent}>
          <p>This permanently deletes all private books and files, metadata, reading progress, bookmarks, annotations, private settings, and password and recovery configuration in this browser.</p>
          <p>Enter your current Private Mode password to continue.</p>
          <PasswordPrompt pending={resetTask.pending} error={resetTask.error} onBack={close}
            confirmation="I understand that clearing Private Mode permanently deletes my private library."
            destructive submitLabel="Clear Private Mode" pendingLabel="Clearing…" onSubmit={(password) => {
              void resetTask.run('reset', (signal) => clearPrivateMode(password, signal), () => {
                setMessage('Private Mode cleared.');
                setAction(null);
              });
            }} />
        </div>
      </Modal>
    </section>
  );
}
