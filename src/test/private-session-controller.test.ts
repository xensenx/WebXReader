import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PrivateSessionController } from '../features/private-mode/private-session-controller';
import type { VaultConnection } from '../features/private-mode/vault-access';

function connection(): VaultConnection {
  const controller = new AbortController();
  return {
    session: { signal: controller.signal } as VaultConnection['session'],
    dispose() { controller.abort(); },
    suspend() {
      controller.abort();
      const next = connection();
      return { resume: () => next, dispose: () => next.dispose() };
    },
  };
}

let owner: PrivateSessionController;
beforeEach(() => { vi.useFakeTimers(); owner = new PrivateSessionController(); });
afterEach(() => { owner.lock(); vi.useRealTimers(); });

it('revokes the active operation session and expires the retained credential at its deadline', () => {
  const active = connection();
  owner.activate(active);
  expect(owner.state).toBe('active');
  owner.suspend(active, 1);
  expect(active.session.signal.aborted).toBe(true);
  expect(owner.state).toBe('suspended');
  vi.advanceTimersByTime(59_999);
  expect(owner.state).toBe('suspended');
  vi.advanceTimersByTime(1);
  expect(owner.state).toBe('locked');
  expect(owner.resume()).toBeUndefined();
});

it('checks an expired wall-clock deadline even when timers have not run', () => {
  const active = connection();
  owner.activate(active);
  owner.suspend(active, 5);
  vi.setSystemTime(Date.now() + 300_001);
  expect(owner.resume()).toBeUndefined();
  expect(owner.state).toBe('locked');
});

it('cancels the previous timer on reentry and restarts the full interval at the next exit', () => {
  const active = connection();
  owner.activate(active);
  owner.suspend(active, 1);
  vi.advanceTimersByTime(45_000);
  const resumed = owner.resume()!;
  expect(resumed.session.signal.aborted).toBe(false);
  vi.advanceTimersByTime(30_000);
  expect(owner.state).toBe('active');
  owner.suspend(resumed, 1);
  vi.advanceTimersByTime(59_999);
  expect(owner.state).toBe('suspended');
  vi.advanceTimersByTime(1);
  expect(owner.state).toBe('locked');
});

it('retains indefinitely only until explicitly locked or the owning tab is disposed', () => {
  const active = connection();
  owner.activate(active);
  owner.suspend(active, 'manual');
  vi.advanceTimersByTime(24 * 60 * 60_000);
  expect(owner.state).toBe('suspended');
  owner.lock();
  expect(owner.resume()).toBeUndefined();
});
