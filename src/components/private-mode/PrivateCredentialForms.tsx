import { useEffect, useId, useRef, useState, type FormEvent, type Ref } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { MAX_CREDENTIAL_LENGTH, RECOVERY_QUESTION_IDS, type RecoveryAnswer, type RecoveryQuestionId } from '../../core/crypto/vault-crypto';
import { newPasswordError, RECOVERY_QUESTIONS } from '../../features/private-mode/credentials';
import { Button } from '../common/Button';
import styles from './PrivateMode.module.css';

export function PrivateModeLogo({ className = styles.logo }: { className?: string }) {
  return <img className={className} src={`${import.meta.env.BASE_URL}webxreader-lock.svg`} alt="" />;
}

interface SecretFieldProps {
  label: string;
  accessibleLabel?: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: 'current-password' | 'new-password' | 'off';
  inputRef?: Ref<HTMLInputElement>;
  describedBy?: string;
  invalid?: boolean;
  disabled?: boolean;
}

function SecretField({ label, accessibleLabel, value, onChange, autoComplete, inputRef, describedBy, invalid, disabled }: SecretFieldProps) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  const Icon = visible ? EyeOff : Eye;
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      <div className={styles.secretInput}>
        <input id={id} ref={inputRef} type={visible ? 'text' : 'password'} value={value}
          autoComplete={autoComplete} autoCapitalize="none" autoCorrect="off" spellCheck={false}
          aria-label={accessibleLabel} aria-describedby={describedBy} aria-invalid={invalid || undefined} disabled={disabled}
          onChange={(event) => onChange(event.target.value)} />
        <Button type="button" variant="ghost" size="sm" className={styles.visibilityToggle} icon={<Icon size={18} />}
          aria-label={`${visible ? 'Hide' : 'Show'} ${accessibleLabel ?? label.toLowerCase()}`}
          aria-controls={id} disabled={disabled} onClick={() => setVisible((shown) => !shown)} />
      </div>
    </div>
  );
}

interface FormState {
  pending?: boolean;
  error?: string;
  onBack?: () => void;
  backLabel?: string;
  onCancel?: () => void;
}

function FormError({ error }: { error?: string }) {
  return error ? <p className={styles.error} role="alert">{error}</p> : null;
}

export function PasswordPrompt({ pending, error, onBack, backLabel = 'Cancel', onSubmit, alternative,
  confirmation, submitLabel = 'Unlock', pendingLabel = 'Unlocking…', destructive = false }: FormState & {
  onSubmit: (password: string) => void;
  alternative?: { label: string; onClick: () => void };
  confirmation?: string;
  submitLabel?: string;
  pendingLabel?: string;
  destructive?: boolean;
}) {
  const [value, setValue] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const tooLong = value.length > MAX_CREDENTIAL_LENGTH;
  useEffect(() => {
    if (!pending) input.current?.focus();
  }, [pending]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!value || tooLong || pending || (confirmation && !confirmed)) return;
    onSubmit(value);
    setValue('');
  }

  return (
    <form className={styles.form} onSubmit={submit}>
      <SecretField label="Password" value={value} onChange={setValue} inputRef={input}
        autoComplete="current-password" disabled={pending} invalid={tooLong} />
      {confirmation && <label className={styles.questionChoice}>
        <input type="checkbox" checked={confirmed} required disabled={pending}
          onChange={(event) => setConfirmed(event.target.checked)} />
        <span>{confirmation}</span>
      </label>}
      <FormError error={tooLong ? 'This password is too long.' : error} />
      <div className={alternative ? styles.unlockActions : styles.actions}>
        {alternative && <Button type="button" variant="ghost" className={styles.alternative}
          disabled={pending} onClick={alternative.onClick}>{alternative.label}</Button>}
        {onBack && <Button type="button" disabled={destructive && pending} onClick={onBack}>{backLabel}</Button>}
        <Button type="submit" variant={destructive ? 'danger' : 'primary'} loading={pending}
          disabled={!value || tooLong || Boolean(confirmation && !confirmed)}>
          {pending ? pendingLabel : submitLabel}
        </Button>
      </div>
    </form>
  );
}

export function NewPasswordForm({
  pending, error, onBack, backLabel = 'Back', onSubmit, submitLabel = 'Continue', passwordLabel = 'New password', savedPassword = '',
}: FormState & {
  onSubmit: (password: string) => void;
  submitLabel?: string;
  passwordLabel?: string;
  savedPassword?: string;
}) {
  const [password, setPassword] = useState(savedPassword);
  const [confirmation, setConfirmation] = useState(savedPassword);
  const input = useRef<HTMLInputElement>(null);
  const help = useId();
  const confirmationHelp = useId();
  const validation = newPasswordError(password, confirmation);
  const mismatch = !!confirmation && confirmation !== password;
  const length = Array.from(password).length;
  const variety = new Set(password).size;
  const strength = length >= 14 && variety >= 8 ? 'Stronger' : length >= 10 && variety >= 5 ? 'Moderate' : 'Weak';
  useEffect(() => { input.current?.focus(); }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!validation && !pending) onSubmit(password);
  }

  return (
    <form className={styles.form} onSubmit={submit}>
      <SecretField label={passwordLabel} value={password} onChange={setPassword} autoComplete="new-password"
        inputRef={input} describedBy={help} disabled={pending} invalid={password.length > MAX_CREDENTIAL_LENGTH} />
      <div id={help} className={styles.help} aria-live="polite">
        <p>Use at least six characters. A longer, unique password is harder to guess.</p>
        {password && <p className={styles.strength}>Password strength · {strength}</p>}
        {password.length > MAX_CREDENTIAL_LENGTH && <p className={styles.error}>This password is too long.</p>}
      </div>
      <SecretField label="Confirm password" value={confirmation} onChange={setConfirmation} autoComplete="new-password"
        describedBy={mismatch ? confirmationHelp : undefined} invalid={mismatch} disabled={pending} />
      {mismatch && <p id={confirmationHelp} className={styles.error} aria-live="polite">Passwords do not match.</p>}
      <FormError error={error} />
      <div className={styles.actions}>
        {onBack && <Button type="button" onClick={onBack}>{backLabel}</Button>}
        <Button type="submit" variant="primary" loading={pending} disabled={!!validation}>
          {pending ? 'Saving…' : submitLabel}
        </Button>
      </div>
    </form>
  );
}

export function RecoveryQuestionsForm({
  questionIds = [], select, pending, error, onBack, backLabel = 'Back', onCancel, onSubmit, submitLabel, alternative, draft,
}: FormState & {
  questionIds?: readonly RecoveryQuestionId[];
  select?: boolean;
  onSubmit: (answers: readonly RecoveryAnswer[]) => void;
  submitLabel: string;
  alternative?: { label: string; onClick: () => void };
  draft?: { answers: readonly RecoveryAnswer[]; onChange: (answers: readonly RecoveryAnswer[]) => void };
}) {
  const [localAnswers, setLocalAnswers] = useState<readonly RecoveryAnswer[]>(() =>
    questionIds.map((questionId) => ({ questionId, answer: '' })));
  const answers = draft?.answers ?? localAnswers;
  const setAnswers = draft?.onChange ?? setLocalAnswers;
  const firstQuestion = useRef<HTMLInputElement>(null);
  const help = useId();
  const order = select ? RECOVERY_QUESTION_IDS : questionIds;
  const atLimit = answers.length === 3;
  const tooLong = answers.some(({ answer }) => answer.length > MAX_CREDENTIAL_LENGTH);
  const valid = atLimit && !tooLong && answers.every(({ answer }) => !!answer.trim());
  useEffect(() => {
    if (!pending) firstQuestion.current?.focus();
  }, [pending]);

  function changeSelection(id: RecoveryQuestionId, checked: boolean) {
    if (checked) {
      if (!atLimit && !answers.some(({ questionId }) => id === questionId)) {
        setAnswers([...answers, { questionId: id, answer: '' }]);
      }
    } else {
      setAnswers(answers.filter(({ questionId }) => questionId !== id));
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || pending) return;
    onSubmit(answers);
    if (!select) setAnswers(answers.map(({ questionId }) => ({ questionId, answer: '' })));
  }

  return (
    <form className={styles.form} onSubmit={submit}>
      <fieldset className={styles.questions} aria-describedby={help}>
        <legend className={styles.legend}>{select ? 'Choose three questions' : 'Answer your three questions'}</legend>
        <p id={help} className={styles.help}>{select
          ? 'Choose three questions to help recover access to your private library if you forget your password. Your recovery information stays on your device and is cryptographically protected. Choose memorable answers that others cannot easily guess.'
          : 'Enter the answers you set when configuring Private Mode.'}</p>
        {select && <p className={styles.counter} role="status">{answers.length} of 3 questions selected</p>}
        {order.map((id, index) => {
          const selected = answers.find(({ questionId }) => questionId === id);
          return (
            <div key={id} className={styles.question}>
              {select && <label className={styles.questionChoice}>
                <input ref={index === 0 ? firstQuestion : undefined} type="checkbox" checked={!!selected}
                  disabled={pending || (!selected && atLimit)}
                  onChange={(event) => changeSelection(id, event.target.checked)} />
                <span>{RECOVERY_QUESTIONS[id]}</span>
              </label>}
              {selected && <SecretField label={select ? 'Answer' : RECOVERY_QUESTIONS[id]}
                accessibleLabel={select ? `Answer for ${RECOVERY_QUESTIONS[id]}` : undefined}
                value={selected.answer}
                onChange={(value) => setAnswers(answers.map((entry) => entry.questionId === id ? { questionId: id, answer: value } : entry))}
                autoComplete="off" disabled={pending} inputRef={!select && index === 0 ? firstQuestion : undefined}
                invalid={selected.answer.length > MAX_CREDENTIAL_LENGTH} />}
            </div>
          );
        })}
      </fieldset>
      <FormError error={tooLong ? 'One or more answers are too long. Use shorter answers.' : error} />
      <div className={styles.actions}>
        {onCancel && <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>}
        {onBack && <Button type="button" onClick={onBack}>{backLabel}</Button>}
        <Button type="submit" variant="primary" loading={pending} disabled={!valid}>
          {pending ? (select ? 'Saving…' : 'Checking answers…') : submitLabel}
        </Button>
      </div>
      {alternative && <Button type="button" variant="ghost" className={styles.alternative}
        disabled={pending} onClick={alternative.onClick}>{alternative.label}</Button>}
    </form>
  );
}
