import { MAX_CREDENTIAL_LENGTH, type RecoveryQuestionId } from '../../core/crypto/vault-crypto';

export const RECOVERY_QUESTIONS = {
  1: 'Who is your favorite author?',
  2: 'What is your favorite book?',
  3: 'What was the first book you ever read?',
  4: 'What is your favorite genre?',
  5: 'Which book do you think is criminally underrated?',
  6: 'Who was your first fictional crush?',
} as const satisfies Record<RecoveryQuestionId, string>;

export function newPasswordError(password: string, confirmation: string): string | undefined {
  if (Array.from(password).length < 6) return 'Use at least six characters.';
  if (password.length > MAX_CREDENTIAL_LENGTH) return 'This password is too long. Use a shorter password.';
  if (password !== confirmation) return 'Passwords do not match.';
}
