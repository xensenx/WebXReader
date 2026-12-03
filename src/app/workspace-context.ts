import { useOutletContext } from 'react-router-dom';
import type { useBooks } from '../hooks/useBooks';

export interface WorkspaceContext {
  library: ReturnType<typeof useBooks>;
  librarySearch: string;
  setLibrarySearch: (query: string) => void;
  seriesSearch: string;
  setSeriesSearch: (query: string) => void;
  openImport: () => void;
  openBook: (id: string) => void;
  toolsHost: HTMLElement | null;
  toolsOpen: boolean;
  closeTools: (options?: { restoreFocus?: boolean }) => void;
  setToolsActiveFilters: (active: boolean) => void;
  registerSeriesCreate: (handler: (() => void) | null, enabled?: boolean) => void;
}

export function useWorkspace() {
  return useOutletContext<WorkspaceContext | null>();
}
