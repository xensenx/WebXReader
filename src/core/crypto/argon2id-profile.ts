/** RFC 9106's second recommended profile, with salt and output lengths in bytes. */
export const ARGON2ID_PROFILE = 'argon2id-v19-m65536-t3-p4';
export const ARGON2ID_SALT_SIZE = 16;
export const ARGON2ID_OPTIONS = Object.freeze({
  memorySize: 64 * 1024,
  iterations: 3,
  parallelism: 4,
  hashLength: 32,
  outputType: 'binary',
} as const);

export interface Argon2idRequest {
  readonly credential: Uint8Array<ArrayBuffer>;
  readonly salt: Uint8Array<ArrayBuffer>;
}
