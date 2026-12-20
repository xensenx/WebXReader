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

it('keeps the original deadline through repeated reentries and departures', () => {
  const active = connection();
  owner.activate(active);
  owner.suspend(active, 1);
  vi.advanceTimersByTime(45_000);
  const resumed = owner.resume()!;
  expect(resumed.session.signal.aborted).toBe(false);
  vi.advanceTimersByTime(5_000);
  expect(owner.suspend(resumed, 60, false)).toBe(true);
  vi.advanceTimersByTime(9_999);
  expect(owner.state).toBe('suspended');
  vi.advanceTimersByTime(1);
  expect(owner.state).toBe('locked');
});

it('expires authorization while active without revoking the session and requires a fresh confirmed exit', () => {
  const active = connection();
  owner.activate(active);
  owner.suspend(active, 1);
  const resumed = owner.resume()!;
  vi.advanceTimersByTime(60_000);
  expect(owner.state).toBe('active');
  expect(resumed.session.signal.aborted).toBe(false);
  expect(owner.suspend(resumed, 1, false)).toBe(false);
  expect(owner.state).toBe('active');
  owner.suspend(resumed, 1);
  vi.advanceTimersByTime(59_999);
  expect(owner.state).toBe('suspended');
  vi.advanceTimersByTime(1);
  expect(owner.state).toBe('locked');
});

it('checks a delayed deadline before authorizing another departure and discards it on manual lock', () => {
  const active = connection();
  owner.activate(active);
  owner.suspend(active, 1);
  const resumed = owner.resume()!;
  vi.setSystemTime(Date.now() + 60_001);
  expect(owner.suspend(resumed, 1, false)).toBe(false);
  expect(resumed.session.signal.aborted).toBe(false);
  owner.suspend(resumed, 1);
  const next = owner.resume()!;
  owner.lock();
  expect(next.session.signal.aborted).toBe(true);
  const fresh = connection();
  owner.activate(fresh);
  expect(owner.suspend(fresh, 1, false)).toBe(false);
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
