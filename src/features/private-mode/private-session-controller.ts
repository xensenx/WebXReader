import type { PrivateRetention } from '../../core/private-storage/retention';
import type { RetainedVaultConnection, VaultConnection } from './vault-access';

type ExitAuthorization = {
  wallDeadline: number;
  monotonicDeadline: number;
};

/** One tab's in-memory ownership. A suspended connection has no usable operation session. */
export class PrivateSessionController {
  #active?: VaultConnection;
  #suspended?: RetainedVaultConnection;
  #authorization?: ExitAuthorization;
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

  suspend(connection: VaultConnection, retention: PrivateRetention, allowNewWindow = true): boolean {
    this.expire();
    if (this.#active !== connection || connection.session.signal.aborted) {
      this.lock();
      return true;
    }
    if (!this.#authorization) {
      if (!allowNewWindow) return false;
      const milliseconds = retention === 'manual' ? Infinity : retention * 60_000;
      this.#authorization = { wallDeadline: Date.now() + milliseconds, monotonicDeadline: performance.now() + milliseconds };
    }
    try {
      const saved = connection.suspend();
      this.#active = undefined;
      this.#suspended = saved;
      this.#schedule();
    } catch { this.lock(); }
    return true;
  }

  expire() {
    if (this.#authorization && this.#remaining(this.#authorization) <= 0) {
      this.#authorization = undefined;
      this.#cancelTimer();
      if (this.#suspended) this.lock();
    }
  }

  resume(): VaultConnection | undefined {
    this.expire();
    const suspended = this.#suspended;
    if (!suspended) return undefined;
    this.#suspended = undefined;
    try {
      this.#active = suspended.resume();
      return this.#active;
    } catch {
      suspended.dispose();
      this.lock();
      return undefined;
    }
  }

  lock() {
    const active = this.#active;
    const suspended = this.#suspended;
    this.#active = undefined;
    this.#suspended = undefined;
    this.#authorization = undefined;
    this.#cancelTimer();
    active?.dispose();
    suspended?.dispose();
  }

  #remaining(authorization: ExitAuthorization) {
    // Wall time accounts for sleep; monotonic time also prevents a backward clock change extending the deadline.
    return Math.min(authorization.wallDeadline - Date.now(), authorization.monotonicDeadline - performance.now());
  }

  #cancelTimer() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #schedule() {
    this.#cancelTimer();
    const authorization = this.#authorization;
    if (!authorization) return;
    const remaining = this.#remaining(authorization);
    if (remaining <= 0) this.expire();
    else if (Number.isFinite(remaining)) this.#timer = setTimeout(() => {
      if (this.#authorization === authorization) this.#schedule();
    }, Math.ceil(remaining));
  }
}
