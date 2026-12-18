import type { PrivateRetention } from '../../core/private-storage/retention';
import type { RetainedVaultConnection, VaultConnection } from './vault-access';

type Suspended = {
  connection: RetainedVaultConnection;
  wallDeadline: number;
  monotonicDeadline: number;
};

/** One tab's in-memory ownership. A suspended connection has no usable operation session. */
export class PrivateSessionController {
  #active?: VaultConnection;
  #suspended?: Suspended;
  #timer?: ReturnType<typeof setTimeout>;

  get state(): 'locked' | 'active' | 'suspended' {
    if (this.#active && !this.#active.session.signal.aborted) return 'active';
    return this.#suspended ? 'suspended' : 'locked';
  }

  activate(connection: VaultConnection) {
    this.lock();
    this.#active = connection;
  }

  release(connection: VaultConnection) {
    if (this.#active === connection) this.lock();
  }

  suspend(connection: VaultConnection, retention: PrivateRetention) {
    if (this.#active !== connection || connection.session.signal.aborted) {
      this.lock();
      return;
    }
    const milliseconds = retention === 'manual' ? Infinity : retention * 60_000;
    const wallDeadline = Date.now() + milliseconds;
    const monotonicDeadline = performance.now() + milliseconds;
    try {
      const saved = connection.suspend();
      this.#active = undefined;
      this.#suspended = { connection: saved, wallDeadline, monotonicDeadline };
      this.#schedule();
    } catch { this.lock(); }
  }

  expire() {
    const suspended = this.#suspended;
    if (suspended && this.#remaining(suspended) <= 0) this.lock();
  }

  resume(): VaultConnection | undefined {
    this.expire();
    const suspended = this.#suspended;
    if (!suspended) return undefined;
    this.#suspended = undefined;
    this.#cancelTimer();
    try {
      this.#active = suspended.connection.resume();
      return this.#active;
    } catch {
      suspended.connection.dispose();
      return undefined;
    }
  }

  lock() {
    const active = this.#active;
    const suspended = this.#suspended;
    this.#active = undefined;
    this.#suspended = undefined;
    this.#cancelTimer();
    active?.dispose();
    suspended?.connection.dispose();
  }

  #remaining(suspended: Suspended) {
    // Wall time accounts for sleep; monotonic time also prevents a backward clock change extending the deadline.
    return Math.min(suspended.wallDeadline - Date.now(), suspended.monotonicDeadline - performance.now());
  }

  #cancelTimer() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #schedule() {
    this.#cancelTimer();
    const suspended = this.#suspended;
    if (!suspended) return;
    const remaining = this.#remaining(suspended);
    if (remaining <= 0) this.lock();
    else if (Number.isFinite(remaining)) this.#timer = setTimeout(() => this.#schedule(), Math.ceil(remaining));
  }
}
