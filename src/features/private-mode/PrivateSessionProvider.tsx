import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { PrivateSessionController } from './private-session-controller';
import { PrivateSessionContext } from './private-session-context';
import { subscribeVaultEvents } from './vault-events';
import { subscribePrivateConfiguration } from './private-configuration';

export function PrivateSessionProvider({ children }: { children: ReactNode }) {
  const [controller] = useState(() => new PrivateSessionController());
  const navigate = useNavigate();
  const escapeAt = useRef<number | undefined>(undefined);
  // Warm the configuration while ordinary pages are visible and keep it across navigation.
  useEffect(() => subscribePrivateConfiguration(() => {}), []);
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (controller.state !== 'suspended') { escapeAt.current = undefined; return; }
    if (event.key !== 'Escape' || event.repeat) return;
    const now = performance.now();
    if (escapeAt.current === undefined || now - escapeAt.current > 500) {
      escapeAt.current = now;
      return;
    }
    escapeAt.current = undefined;
    event.preventDefault();
    event.stopImmediatePropagation();
    controller.lock();
    void navigate('/', { replace: true });
  });
  useLayoutEffect(() => {
    const lock = () => controller.lock();
    const expire = () => controller.expire();
    const key = (event: KeyboardEvent) => onKey(event);
    const unsubscribe = subscribeVaultEvents((event) => {
      if (event === 'revoking' || event === 'reset') lock();
    });
    window.addEventListener('pagehide', lock);
    window.addEventListener('focus', expire);
    window.addEventListener('keydown', key, true);
    document.addEventListener('visibilitychange', expire);
    return () => {
      unsubscribe();
      window.removeEventListener('pagehide', lock);
      window.removeEventListener('focus', expire);
      window.removeEventListener('keydown', key, true);
      document.removeEventListener('visibilitychange', expire);
      lock();
    };
  }, [controller]);
  return <PrivateSessionContext.Provider value={controller}>{children}</PrivateSessionContext.Provider>;
}
