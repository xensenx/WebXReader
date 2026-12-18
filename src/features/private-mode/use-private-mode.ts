import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { readPrivateConfiguration, vaultErrorMessage, type PrivateConfiguration, type VaultAction } from './vault-access';
import { subscribeVaultEvents } from './vault-events';

type ConfigurationState =
  | { kind: 'loading' }
  | { kind: 'ready'; configuration: PrivateConfiguration | null }
  | { kind: 'error' };

export function usePrivateConfiguration() {
  const [generation, setGeneration] = useState(0);
  const [result, setResult] = useState<{ generation: number; state: ConfigurationState }>();
  useEffect(() => subscribeVaultEvents((event) => {
    if (event === 'reset' || event === 'retention') setGeneration((value) => value + 1);
  }), []);
  useEffect(() => {
    const controller = new AbortController();
    void readPrivateConfiguration(controller.signal).then(
      (configuration) => {
        if (!controller.signal.aborted) setResult({ generation, state: { kind: 'ready', configuration } });
      },
      () => {
        if (!controller.signal.aborted) setResult({ generation, state: { kind: 'error' } });
      },
    );
    return () => controller.abort();
  }, [generation]);
  const state: ConfigurationState = result?.generation === generation ? result.state : { kind: 'loading' };
  return {
    state,
    refresh: () => setGeneration((value) => value + 1),
    updateConfiguration: (configuration: PrivateConfiguration) =>
      setResult({ generation, state: { kind: 'ready', configuration } }),
  };
}

export function useVaultTask() {
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useLayoutEffect(() => () => active.current?.abort(), []);

  async function run<T>(
    action: VaultAction, operation: (signal: AbortSignal) => Promise<T>, success: (result: T) => void,
    dispose?: (result: T) => void,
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
      if (!controller.signal.aborted) setError(vaultErrorMessage(cause, action));
    } finally {
      if (active.current === controller) {
        active.current = null;
        if (!controller.signal.aborted) setPending(false);
      }
    }
  }

  function cancel() {
    active.current?.abort();
    active.current = null;
    setPending(false);
    setError('');
  }

  return { run, cancel, pending, error };
}
