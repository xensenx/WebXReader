import { useOutletContext } from 'react-router-dom';
import type { useBooks } from '../hooks/useBooks';
import type { useShelves } from '../hooks/useShelves';
import type { PrivateLibraryEnvironment } from '../features/library/library-environment';

export type PrivatePresentation = 'ordinary' | 'library' | 'reader';

export interface WorkspaceContext extends ReturnType<typeof useShelves> {
  setPrivatePresentation: (value: PrivatePresentation) => void;
  setPrivateLibraryEnvironment: (value: PrivateLibraryEnvironment | undefined) => void;
  library: ReturnType<typeof useBooks>;
  refreshOrdinaryLibrary: () => Promise<void>;
  librarySearch: string;
  setLibrarySearch: (query: string) => void;
  seriesSearch: string;
  setSeriesSearch: (query: string) => void;
  openImport: () => void;
  openBook: (id: string) => void;
  toolsHost: HTMLElement | null;
  toolsOpen: boolean;
  openTools: () => void;
  closeTools: (options?: { restoreFocus?: boolean }) => void;
  setToolsActiveFilters: (active: boolean) => void;
  setToolsHasSelectedBooks: (selected: boolean) => void;
  registerSeriesCreate: (handler: (() => void) | null, enabled?: boolean) => void;
}

export function useWorkspace() {
  return useOutletContext<WorkspaceContext | null>();
}
