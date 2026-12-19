import { readPrivateConfiguration, type PrivateConfiguration } from './vault-access';
import { subscribeVaultEvents } from './vault-events';

type ConfigurationState =
  | { kind: 'loading' }
  | { kind: 'ready'; configuration: PrivateConfiguration | null }
  | { kind: 'error' };

const initialState: ConfigurationState = { kind: 'loading' };
let state: ConfigurationState = initialState;
let pending: AbortController | undefined;
let stopWatching: (() => void) | undefined;
const listeners = new Set<() => void>();

function publish(next: ConfigurationState) {
  state = next;
  for (const listener of listeners) listener();
}

function read(invalidate: boolean, restart: boolean) {
  if (!listeners.size || (pending && !restart)) return;
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  if (invalidate && state !== initialState) publish(initialState);
  void readPrivateConfiguration(controller.signal).then(
    (configuration) => {
      if (!controller.signal.aborted) publish({ kind: 'ready', configuration });
    },
    () => {
      if (!controller.signal.aborted) publish({ kind: 'error' });
    },
  ).finally(() => {
    if (pending === controller) pending = undefined;
  });
}

export function refreshPrivateConfiguration() {
  read(true, true);
}

export function getPrivateConfiguration() { return state; }

/** Shared, non-secret configuration snapshot for the lifetime of the workspace. */
export function subscribePrivateConfiguration(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    const unsubscribe = subscribeVaultEvents((event) => {
      if (event === 'configured' || event === 'reset') read(true, true);
      else if (event === 'configuration' || event === 'retention') read(false, true);
    });
    const foreground = () => {
      if (document.visibilityState !== 'hidden') read(false, false);
    };
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) foreground();
    };
    window.addEventListener('focus', foreground);
    window.addEventListener('pageshow', restored);
    document.addEventListener('visibilitychange', foreground);
    stopWatching = () => {
      unsubscribe();
      window.removeEventListener('focus', foreground);
      window.removeEventListener('pageshow', restored);
      document.removeEventListener('visibilitychange', foreground);
    };
    // Avoid duplicate database opens during Strict Mode's effect replay.
    queueMicrotask(() => {
      if (state.kind === 'loading') read(false, false);
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    stopWatching?.();
    stopWatching = undefined;
    pending?.abort();
    pending = undefined;
    state = initialState;
  };
}
