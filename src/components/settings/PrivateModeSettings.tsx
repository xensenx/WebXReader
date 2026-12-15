import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { usePrivateConfiguration } from '../../features/private-mode/use-private-mode';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { PrivateModeLogo } from '../private-mode/PrivateCredentialForms';
import { PrivateCredentialChange } from '../private-mode/PrivateCredentialChange';
import privateStyles from '../private-mode/PrivateMode.module.css';
import privateModeTheme from '../private-mode/PrivateModeTheme.module.css';
import styles from './SettingsView.module.css';

export default function PrivateModeSettings() {
  const { state, refresh, updateConfiguration } = usePrivateConfiguration();
  const [action, setAction] = useState<'password' | 'recovery' | null>(null);
  const [message, setMessage] = useState('');
  const trigger = useRef<HTMLElement | null>(null);
  const configuration = state.kind === 'ready' ? state.configuration : null;
  const close = () => setAction(null);

  return (
    <section className={`${styles.card} ${privateModeTheme.theme}`} aria-labelledby="private-mode-settings-title">
      <div className={styles.cardHeader}>
        <PrivateModeLogo className={privateStyles.settingsLogo} />
        <div className={styles.cardTitleGroup}>
          <h2 className={styles.cardTitle} id="private-mode-settings-title">Private Mode</h2>
          {state.kind === 'loading' && <p className={styles.cardDesc} role="status">Checking configuration…</p>}
          {state.kind === 'ready' && <p className={styles.cardDesc}>
            {configuration ? 'Private Mode is configured on this device.' : 'Private Mode is not configured.'}
          </p>}
        </div>
      </div>
      {state.kind === 'error' && <>
        <p role="alert">Could not check the Private Mode configuration.</p>
        <div><Button type="button" onClick={refresh}>Try again</Button></div>
      </>}
      {state.kind === 'ready' && !configuration && <Link to="/private-mode">Configure Private Mode</Link>}
      {message && <p className={styles.infoBox} role="status">{message}</p>}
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
      <Modal isOpen={!!configuration && action !== null} title={action === 'recovery' ? 'Change recovery questions' : 'Change Private Mode password'}
        className={privateModeTheme.theme}
        titleAddon={<PrivateModeLogo className={privateStyles.settingsLogo} />} size="md"
        returnFocusRef={trigger} onClose={close}>
        {configuration && action && <div className={privateStyles.dialogContent}>
          <PrivateCredentialChange replacement={action} questionIds={configuration.questionIds} onCancel={close}
            onSaved={(questionIds) => {
              if (questionIds) updateConfiguration({ questionIds });
              setMessage(action === 'recovery' ? 'Recovery questions updated.' : 'Private Mode password updated.');
              close();
            }} />
        </div>}
      </Modal>
    </section>
  );
}
