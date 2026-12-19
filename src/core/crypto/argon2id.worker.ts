import { argon2id } from 'hash-wasm';
import { ARGON2ID_OPTIONS, type Argon2idRequest } from './argon2id-profile.ts';

const scope = self as unknown as Pick<MessagePort, 'onmessage' | 'postMessage'>;

scope.onmessage = async ({ data }: MessageEvent<Argon2idRequest>) => {
  const { credential, salt } = data;
  let result: Uint8Array | null = null;
  try {
    result = await argon2id({ ...ARGON2ID_OPTIONS, password: credential, salt });
  } catch {
    // Only structured success/failure leaves the worker.
  } finally {
    credential.fill(0);
  }
  scope.postMessage(result, result ? [result.buffer] : []);
};
