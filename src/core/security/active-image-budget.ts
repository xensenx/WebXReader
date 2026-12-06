/** Estimated single-frame RGBA bytes for owned URLs in one reader window.
 * This is separate from encoded bytes, canvas copies, animation work, and
 * browser-managed decoder/GPU allocations. Release when a URL leaves the window.
 */
// Three maximum-size (64 MP) page canvases: a spread and one adjacent page.
export const ACTIVE_IMAGE_RGBA_LIMIT = 768 * 1024 * 1024;

export class ActiveImageBudget<Key> {
  private readonly reservations = new Map<Key, number>();
  private readonly limit: number;
  private used = 0;

  constructor(limit = ACTIVE_IMAGE_RGBA_LIMIT) {
    this.limit = Number.isSafeInteger(limit) && limit >= 0
      ? Math.min(limit, ACTIVE_IMAGE_RGBA_LIMIT)
      : ACTIVE_IMAGE_RGBA_LIMIT;
  }

  reserve(key: Key, width: number, height: number): boolean {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return false;
    const bytes = width * height * 4;
    if (this.reservations.has(key)) return true;
    if (!Number.isSafeInteger(bytes) || bytes > this.limit - this.used) return false;
    this.reservations.set(key, bytes);
    this.used += bytes;
    return true;
  }

  release(key: Key): void {
    const bytes = this.reservations.get(key);
    if (bytes === undefined) return;
    this.used -= bytes;
    this.reservations.delete(key);
  }

  clear(): void {
    this.reservations.clear();
    this.used = 0;
  }

  get reservedBytes(): number { return this.used; }
}
