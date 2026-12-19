import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { vaultErrorMessage, type VaultAction } from './vault-access';
import { getPrivateConfiguration, refreshPrivateConfiguration, subscribePrivateConfiguration } from './private-configuration';

export function usePrivateConfiguration() {
  const state = useSyncExternalStore(subscribePrivateConfiguration, getPrivateConfiguration);
  return { state, refresh: refreshPrivateConfiguration };
}

export function useVaultTask() {
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useLayoutEffect(() => () => active.current?.abort(), []);

  async function run<T>(
    action: VaultAction, operation: (signal: AbortSignal) => Promise<T>, success: (result: T) => void,
    dispose?: (result: T) => void, onError?: (cause: unknown) => void,
  ) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setError('');
    try {
      const result = await operation(controller.signal);
      if (controller.signal.aborted) dispose?.(result);
      else success(result);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(vaultErrorMessage(cause, action));
        onError?.(cause);
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        if (!controller.signal.aborted) setPending(false);
      }
    }
  }

  const cancel = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setPending(false);
    setError('');
  }, []);

  return { run, cancel, pending, error };
}
