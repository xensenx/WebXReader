import { createContext } from 'react';

/** Portals mounted outside the workspace inherit its explicit presentation theme. */
export const OverlayThemeContext = createContext<string | undefined>(undefined);
