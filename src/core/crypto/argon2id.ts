import { ARGON2ID_OPTIONS, type Argon2idRequest } from './argon2id-profile.ts';

/** Takes ownership of the request buffers. Terminating the worker releases its WASM instance. */
export async function deriveCredentialKey({ credential, salt }: Argon2idRequest, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./argon2id.worker.ts', import.meta.url), { type: 'module' });
  let onAbort: (() => void) | undefined;
  let result: Uint8Array<ArrayBuffer> | undefined;

  try {
    result = await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
      const fail = () => reject(new Error('Private Mode credential derivation failed.'));
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.onmessage = ({ data }: MessageEvent<Uint8Array<ArrayBuffer> | null>) => {
        if (data instanceof Uint8Array && data.byteLength === ARGON2ID_OPTIONS.hashLength) {
          resolve(data);
        } else {
          fail();
        }
      };
      worker.onerror = (event) => {
        event.preventDefault();
        fail();
      };
      worker.onmessageerror = fail;
      worker.postMessage({ credential, salt } satisfies Argon2idRequest, [credential.buffer, salt.buffer]);
    });
    signal?.throwIfAborted();
    const key = await crypto.subtle.importKey('raw', result, 'AES-GCM', false, ['encrypt', 'decrypt']);
    signal?.throwIfAborted();
    return key;
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    worker.terminate();
    result?.fill(0);
  }
}
