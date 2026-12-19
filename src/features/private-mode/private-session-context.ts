import { createContext, useContext } from 'react';
import type { PrivateSessionController } from './private-session-controller';

export const PrivateSessionContext = createContext<PrivateSessionController | null>(null);

export function usePrivateSessionController() {
  const controller = useContext(PrivateSessionContext);
  if (!controller) throw new Error('Private Mode requires a session owner.');
  return controller;
}
