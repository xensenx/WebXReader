import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { Outlet, useLocation, useMatch, useNavigate } from 'react-router-dom';
import { Library, Plus, Upload } from 'lucide-react';
import { Button } from '../components/common/Button';
import { FileDropOverlay } from '../components/common/FileDropOverlay';
import { MainPageHeader } from '../components/common/MainPageHeader';
import { Modal } from '../components/common/Modal';
import { SearchInput } from '../components/common/SearchInput';
import { DonationDetails, WorkspaceNavigation } from '../components/common/WorkspaceNavigation';
import { LogoEasterEgg } from '../components/easter-egg/LogoEasterEgg';
import { ContinueReadingStrip, type ContinueReadingTransition } from '../components/library/ContinueReadingStrip';
import { ImportDialog } from '../components/library/ImportDialog';
import { hasBookContent } from '../core/storage/database';
import { getLibraryViewState, saveLibraryViewState } from '../features/library/library-state';
import { getPathShelfId } from '../features/library/shelf-path';
import { addSearchHistoryEntry } from '../features/search/search-history';
import { readSeriesBrowserState, saveSeriesBrowserState } from '../features/series/series-browser';
import { useBooks } from '../hooks/useBooks';
import { useResumeBook } from '../hooks/useResumeBook';
import { useShelves } from '../hooks/useShelves';
import { PRIVACY_PATH, TERMS_PATH, WELCOME_PATH } from './legal';
import { getAppNavigationState } from './navigation';
import { useSettingsContext } from './providers/useSettingsContext';
import { useWorkspaceViewport } from './use-workspace-viewport';
import type { PrivatePresentation, WorkspaceContext } from './workspace-context';
import type { PrivateLibraryEnvironment } from '../features/library/library-environment';
import styles from './ApplicationShell.module.css';
import privateModeTheme from '../components/private-mode/PrivateModeTheme.module.css';

const SIDEBAR_ID = 'workspace-sidebar';
const MOBILE_MENU_ID = 'workspace-menu';
const TOOLS_PANEL_ID = 'workspace-tools';
type Overlay = 'menu' | 'donate' | 'donate-from-menu' | 'returned-to-menu';

function isFileDrop(event: DragEvent) {
  const { types } = event.dataTransfer;
  return types.includes('Files') && !types.includes('application/x-webxreader-book');
}

function getHeaderPageTitle(pathname: string): string | undefined {
  switch (pathname) {
    case '/settings':
      return 'Settings & Library Data';
    case PRIVACY_PATH:
      return 'Privacy Policy';
    case TERMS_PATH:
      return 'Terms of Use';
    case '/about':
      return 'About WebXReader';
    case '/stats':
      return 'Stats';
    default:
      return undefined;
  }
}

interface ApplicationShellProps {
  blocked: boolean;
  searchHistory?: readonly string[];
  onRecordSearch?: (query: string) => void;
}

export function ApplicationShell({ blocked, searchHistory, onRecordSearch }: ApplicationShellProps) {
  const { pathname } = useLocation();
  const isPrivate = !!useMatch('/private-mode');
  const navigate = useNavigate();
  const { settings, updateSettings } = useSettingsContext();
  const library = useBooks(!isPrivate);
  const [fallbackSearchHistory, setFallbackSearchHistory] = useState<string[]>([]);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const closeMobileMenu = useCallback(() => setOverlay((current) => current === 'donate' ? current : null), []);
  const { mobile, overlayTools, wide } = useWorkspaceViewport(closeMobileMenu);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [importRequest, setImportRequest] = useState<{ files: File[] | null; shelfId?: string }>();
  const [search, setSearch] = useState(() => ({ shelfId: getPathShelfId(pathname), query: getLibraryViewState(getPathShelfId(pathname)).searchQuery }));
  const [seriesSearch, setSeriesSearchState] = useState(() => readSeriesBrowserState().query);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolsClosing, setToolsClosing] = useState(false);
  const [toolsActiveFilters, setToolsActiveFiltersState] = useState(false);
  const [toolsHasSelectedBooks, setToolsHasSelectedBooks] = useState(false);
  const [inlineToolsHost, setInlineToolsHost] = useState<HTMLElement | null>(null);
  const [drawerToolsHost, setDrawerToolsHost] = useState<HTMLElement | null>(null);
  const seriesCreateHandlerRef = useRef<(() => void) | null>(null);
  const [seriesCreateState, setSeriesCreateState] = useState<{ enabled: boolean } | null>(null);
  const [stripTransition, setStripTransition] = useState<{ bookId: string; phase: ContinueReadingTransition } | null>(null);
  const [highlightBookId, setHighlightBookId] = useState<string | null>(null);
  const toolsCloseTimerRef = useRef<number | null>(null);
  const stripTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const toolsToggleRef = useRef<HTMLButtonElement>(null);
  const donateRef = useRef<HTMLButtonElement>(null);

  const shelfId = getPathShelfId(pathname);
  const isLibrary = pathname === '/' || pathname === WELCOME_PATH || shelfId !== undefined;
  const librarySearch = search.shelfId === shelfId ? search.query : getLibraryViewState(shelfId).searchQuery;
  const { shelves, shelvesLoading, shelvesError, refreshShelves } = useShelves(isLibrary);
  const isSeriesBrowser = pathname === '/series';
  const [privatePresentation, setPrivatePresentation] = useState<PrivatePresentation>('ordinary');
  const [privateEnvironment, setPrivateLibraryEnvironment] = useState<PrivateLibraryEnvironment>();
  const privateThemed = isPrivate && privatePresentation !== 'ordinary';
  const privateReading = isPrivate && privatePresentation === 'reader';
  const privateLibrary = privateThemed && !privateReading && !privateEnvironment?.signal.aborted ? privateEnvironment : undefined;
  const hasLibrary = isLibrary || !!privateLibrary;
  const hasTools = hasLibrary || isSeriesBrowser;
  const hasSearch = hasLibrary || isSeriesBrowser;
  const canImport = (!isPrivate || !!privateLibrary) && !blocked;
  const pageTitle = getHeaderPageTitle(pathname);
  const sidebarExpanded = privateLibrary ? privateLibrary.settings.sidebarExpanded : settings.sidebarExpanded;
  const expanded = typeof sidebarExpanded === 'boolean' ? sidebarExpanded : wide;
  const menuOpen = mobile && (overlay === 'menu' || overlay === 'returned-to-menu');
  const donating = overlay === 'donate' || (mobile && overlay === 'donate-from-menu');
  const showInlineToolsContainer = hasTools && !overlayTools;
  const showInlineTools = showInlineToolsContainer && toolsOpen;
  const effectiveToolsClosing = showInlineToolsContainer && !toolsOpen && toolsClosing;
  const showDrawerTools = hasTools && toolsOpen && overlayTools;
  const toolsHost = overlayTools ? drawerToolsHost : inlineToolsHost;

  const ordinaryResumeBook = useResumeBook(library.books, !isPrivate && !blocked && !library.loading && !library.error);
  const privateResumeBook = privateLibrary?.library.books.filter((book) => !book.archived &&
    (book.readingStatus === 'reading' || (book.lastOpenedAt ?? 0) > 0)).sort((first, second) => (second.lastOpenedAt ?? 0) - (first.lastOpenedAt ?? 0))[0];
  const resumeBook = isPrivate ? privateResumeBook : ordinaryResumeBook;
  const continueReadingRetracted = (privateLibrary ? privateLibrary.settings : settings).continueReadingRetracted === true;
  const effectiveStripPhase: ContinueReadingTransition =
    resumeBook && stripTransition?.bookId === resumeBook.id ? stripTransition.phase : 'idle';
  const effectiveRetractHighlight = Boolean(resumeBook && highlightBookId === resumeBook.id);
  const showBottomStrip = Boolean(resumeBook) && !continueReadingRetracted;
  const renderBottomStrip = Boolean(resumeBook) && (!continueReadingRetracted || effectiveStripPhase === 'retracting');
  const retractedBook = resumeBook && continueReadingRetracted ? resumeBook : undefined;

  const clearContinueReadingTimers = useCallback(() => {
    if (stripTimerRef.current !== null) {
      window.clearTimeout(stripTimerRef.current);
      stripTimerRef.current = null;
    }
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearContinueReadingTimers, [clearContinueReadingTimers]);
  useLayoutEffect(() => {
    clearContinueReadingTimers();
    // oxlint-disable-next-line react/set-state-in-effect -- Drop private transition identifiers when the workspace lifetime changes.
    setStripTransition(null);
    setHighlightBookId(null);
  }, [isPrivate, privatePresentation, clearContinueReadingTimers]);

  useEffect(() => {
    if (!hasTools) setToolsActiveFiltersState(false);
  }, [hasTools]);

  const setLibrarySearch = useCallback((query: string) => {
    setSearch({ shelfId, query });
    saveLibraryViewState({ searchQuery: query, scrollY: 0, lastOpenedBookId: null }, shelfId);
  }, [shelfId]);

  const setSeriesSearch = useCallback((query: string) => {
    setSeriesSearchState(query);
    const current = readSeriesBrowserState();
    saveSeriesBrowserState({ ...current, query });
  }, []);

  const openBook = useCallback((id: string) => {
    if (isLibrary) {
      saveLibraryViewState({
        scrollY: Math.max(0, window.scrollY, document.scrollingElement?.scrollTop ?? 0),
        lastOpenedBookId: id,
      }, shelfId);
    }
    navigate(`/read/${id}`, { state: shelfId ? { fromShelf: shelfId } : isLibrary ? undefined : getAppNavigationState(pathname) });
  }, [isLibrary, navigate, pathname, shelfId]);

  const clearToolsCloseTimer = useCallback(() => {
    if (toolsCloseTimerRef.current !== null) {
      window.clearTimeout(toolsCloseTimerRef.current);
      toolsCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearToolsCloseTimer, [clearToolsCloseTimer]);

  const openImport = useCallback(() => setImportRequest({ files: null, shelfId }), [shelfId]);
  const setToolsVisibility = useCallback((nextOpen: boolean, options?: { restoreFocus?: boolean }) => {
    clearToolsCloseTimer();
    if (nextOpen) {
      setToolsClosing(false);
      setToolsOpen(true);
      return;
    }
    setToolsOpen(false);
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (hasTools && !overlayTools && !reducedMotion) {
      setToolsClosing(true);
      toolsCloseTimerRef.current = window.setTimeout(() => {
        toolsCloseTimerRef.current = null;
        setToolsClosing(false);
      }, 200);
    } else {
      setToolsClosing(false);
    }
    if (options?.restoreFocus) {
      toolsToggleRef.current?.focus();
    }
  }, [clearToolsCloseTimer, hasTools, overlayTools]);
  const openTools = useCallback(() => setToolsVisibility(true), [setToolsVisibility]);
  const closeTools = useCallback((options?: { restoreFocus?: boolean }) => {
    setToolsVisibility(false, options);
  }, [setToolsVisibility]);
  const setToolsActiveFilters = useCallback((active: boolean) => {
    setToolsActiveFiltersState((prev) => (prev === active ? prev : active));
  }, []);
  const registerSeriesCreate = useCallback((handler: (() => void) | null, enabled = false) => {
    seriesCreateHandlerRef.current = handler;
    setSeriesCreateState((prev) => {
      if (!handler) return prev === null ? null : null;
      if (prev && prev.enabled === enabled) return prev;
      return { enabled };
    });
  }, []);

  function closeOverlay() {
    setOverlay(overlay === 'donate-from-menu' ? 'returned-to-menu' : null);
  }

  const resume = useCallback(async (id: string) => {
    if (privateLibrary) {
      privateLibrary.openBook(id, privateLibrary.library.books.map((book) => book.id));
      return;
    }
    if (isPrivate) return;
    if (await hasBookContent(id).catch(() => false)) openBook(id);
    else await library.refreshBooks();
  }, [library, openBook, privateLibrary, isPrivate]);

  function retractContinueReading() {
    if (!resumeBook) return;
    const bookId = resumeBook.id;
    clearContinueReadingTimers();
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion) {
      setStripTransition(null);
      setHighlightBookId(null);
    } else {
      setStripTransition({ bookId, phase: 'retracting' });
      setHighlightBookId(bookId);
      stripTimerRef.current = window.setTimeout(() => {
        stripTimerRef.current = null;
        setStripTransition(null);
      }, 220);
      highlightTimerRef.current = window.setTimeout(() => {
        highlightTimerRef.current = null;
        setHighlightBookId(null);
      }, 1150);
    }
    void (privateLibrary ? privateLibrary.updateSettings({ continueReadingRetracted: true }) : updateSettings({ continueReadingRetracted: true })).catch(() => {});
  }

  function restoreContinueReading() {
    if (!resumeBook) return;
    const bookId = resumeBook.id;
    clearContinueReadingTimers();
    setHighlightBookId(null);
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion) {
      setStripTransition(null);
    } else {
      setStripTransition({ bookId, phase: 'restoring' });
      stripTimerRef.current = window.setTimeout(() => {
        stripTimerRef.current = null;
        setStripTransition(null);
      }, 220);
    }
    void (privateLibrary ? privateLibrary.updateSettings({ continueReadingRetracted: false }) : updateSettings({ continueReadingRetracted: false })).catch(() => {});
  }

  const workspaceContext = useMemo<WorkspaceContext>(() => ({
    setPrivatePresentation,
    setPrivateLibraryEnvironment,
    library: privateLibrary ? privateLibrary.library : library,
    refreshOrdinaryLibrary: library.refreshBooks,
    shelves: privateLibrary ? privateLibrary.shelves : shelves,
    shelvesLoading: privateLibrary ? privateLibrary.shelvesLoading : shelvesLoading,
    shelvesError: privateLibrary ? privateLibrary.shelvesError : shelvesError,
    refreshShelves: privateLibrary ? privateLibrary.refreshShelves : refreshShelves,
    librarySearch: privateLibrary ? privateLibrary.librarySearch : librarySearch,
    setLibrarySearch: privateLibrary ? privateLibrary.setLibrarySearch : setLibrarySearch,
    seriesSearch,
    setSeriesSearch,
    openImport: privateLibrary ? privateLibrary.openImport : openImport,
    openBook: privateLibrary ? (id) => privateLibrary.openBook(id, privateLibrary.library.books.map((book) => book.id)) : openBook,
    toolsHost,
    toolsOpen: hasTools && (toolsOpen || effectiveToolsClosing),
    openTools,
    closeTools,
    setToolsActiveFilters,
    setToolsHasSelectedBooks,
    registerSeriesCreate,
  }), [
    library,
    privateLibrary,
    shelves,
    shelvesLoading,
    shelvesError,
    refreshShelves,
    librarySearch,
    setLibrarySearch,
    seriesSearch,
    setSeriesSearch,
    openImport,
    openBook,
    toolsHost,
    hasTools,
    toolsOpen,
    effectiveToolsClosing,
    openTools,
    closeTools,
    setToolsActiveFilters,
    registerSeriesCreate,
  ]);

  const activeSearchHistory = isPrivate ? [] : (searchHistory ?? fallbackSearchHistory);
  const recordSearch = useCallback(
    (query: string) => {
      if (isPrivate) return;
      if (onRecordSearch) onRecordSearch(query);
      else setFallbackSearchHistory((prev) => addSearchHistoryEntry(prev, query));
    },
    [isPrivate, onRecordSearch],
  );

  const headerSearch = hasLibrary ? (
    <SearchInput
      key={privateLibrary ? `private:${privateLibrary.shelfId ?? 'root'}` : 'ordinary-library'}
      value={privateLibrary ? privateLibrary.librarySearch : librarySearch}
      onChange={privateLibrary ? privateLibrary.setLibrarySearch : setLibrarySearch}
      placeholder="Search by title, author, or tags"
      history={activeSearchHistory}
      onCommitQuery={recordSearch}
      privateMode={isPrivate}
    />
  ) : isSeriesBrowser ? (
    <SearchInput
      value={seriesSearch}
      onChange={setSeriesSearch}
      placeholder="Search series"
      history={activeSearchHistory}
      onCommitQuery={recordSearch}
      privateMode={isPrivate}
    />
  ) : undefined;

  const headerActions = hasLibrary ? (<>
    <Button
      className={styles.primaryActionButton}
      type="button"
      size="sm"
      variant="primary"
      icon={<Upload size={15} />}
      aria-label="Import Book"
      title="Import Book"
      disabled={privateLibrary?.importBusy}
      onClick={privateLibrary ? privateLibrary.openImport : openImport}
    >
      <span className={styles.primaryActionLabel}>Import Book</span>
    </Button>
    {privateLibrary && <Button className={styles.primaryActionButton} type="button" size="sm" icon={<Library size={15} />}
      aria-label="Import from Library" title="Import from Library" disabled={privateLibrary.importBusy} onClick={privateLibrary.importFromLibrary}>
      <span className={styles.primaryActionLabel}>Import from Library</span>
    </Button>}
  </>) : isSeriesBrowser && seriesCreateState ? (
    <Button
      className={styles.primaryActionButton}
      type="button"
      size="sm"
      variant="primary"
      icon={<Plus size={15} />}
      aria-label="Create series"
      title="Create series"
      disabled={!seriesCreateState.enabled}
      onClick={() => seriesCreateHandlerRef.current?.()}
    >
      <span className={styles.primaryActionLabel}>Create series</span>
    </Button>
  ) : undefined;

  const shellInert = blocked || menuOpen || donating || showDrawerTools;

  return (
    <>
      <div
        className={privateThemed ? `${styles.shell} ${privateModeTheme.theme}` : styles.shell}
        data-private-reading={privateReading || undefined}
        data-search={hasSearch || undefined}
        data-resume={showBottomStrip || undefined}
        data-expanded={expanded || undefined}
        data-tools={showInlineTools || undefined}
        inert={shellInert}
        aria-hidden={shellInert || undefined}
        onDragOver={(event) => {
          if (!canImport || importRequest || !isFileDrop(event)) return;
          event.preventDefault();
          setDraggingFiles(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingFiles(false);
        }}
        onDrop={(event) => {
          setDraggingFiles(false);
          if (!canImport || importRequest || !isFileDrop(event)) return;
          event.preventDefault();
          if (event.dataTransfer.files.length) {
            const files = Array.from(event.dataTransfer.files);
            if (privateLibrary) privateLibrary.dropFiles(files);
            else setImportRequest({ files, shelfId });
          }
        }}
      >
        {!privateReading && <MainPageHeader
          mobile={mobile}
          expanded={mobile ? menuOpen : expanded}
          navigationId={mobile ? MOBILE_MENU_ID : SIDEBAR_ID}
          toggleRef={toggleRef}
          onToggleNavigation={() => {
            if (mobile) setOverlay('menu');
            else void (privateLibrary ? privateLibrary.updateSettings({ sidebarExpanded: !expanded }) : updateSettings({ sidebarExpanded: !expanded })).catch(() => {});
          }}
          pageTitle={pageTitle}
          dialogClassName={privateThemed ? privateModeTheme.theme : undefined}
          search={headerSearch}
          searchLabel={isSeriesBrowser ? 'Series' : 'Library'}
          actions={headerActions}
          toolsExpanded={hasTools && toolsOpen}
          toolsId={TOOLS_PANEL_ID}
          toolsToggleRef={toolsToggleRef}
          toolsHasActiveFilters={hasTools && toolsActiveFilters}
          toolsHasSelectedBooks={hasLibrary && toolsHasSelectedBooks}
          onToggleTools={hasTools ? () => setToolsVisibility(!toolsOpen) : undefined}
          onLockAndExit={privateLibrary?.onLockAndExit}
        />}

        <div className={styles.body}>
          {!mobile && !privateReading && (
            <aside className={styles.sidebar} id={SIDEBAR_ID}>
              <WorkspaceNavigation
                collapsed={!expanded}
                onDonate={() => setOverlay('donate')}
                donateRef={donateRef}
                retractedBook={retractedBook}
                retractHighlight={effectiveRetractHighlight}
                onResumeBook={() => retractedBook && void resume(retractedBook.id)}
                onRestoreStrip={restoreContinueReading}
              />
            </aside>
          )}

          <div className={styles.content}>
            <Outlet context={workspaceContext} />
          </div>

          {showInlineToolsContainer && (
            <aside
              className={styles.toolsSidebar}
              id={TOOLS_PANEL_ID}
              aria-label={isSeriesBrowser ? 'Series tools' : 'Library tools'}
              data-active={showInlineTools || undefined}
              data-closing={effectiveToolsClosing || undefined}
              aria-hidden={!showInlineTools || undefined}
              inert={!showInlineTools}
            >
              <div ref={setInlineToolsHost} className={styles.toolsSidebarInner} />
            </aside>
          )}
        </div>

        {renderBottomStrip && resumeBook && (
          <ContinueReadingStrip
            book={resumeBook}
            transitionState={effectiveStripPhase}
            onResume={() => void resume(resumeBook.id)}
            onRetract={retractContinueReading}
          />
        )}
      </div>

      <Modal
        isOpen={menuOpen || donating}
        className={privateThemed ? privateModeTheme.theme : undefined}
        onClose={closeOverlay}
        restoreScroll={false}
        title={donating ? 'Donate' : 'Menu'}
        closeLabel={donating ? 'Close donation details' : 'Close menu'}
        id={menuOpen ? MOBILE_MENU_ID : undefined}
        placement={menuOpen ? 'start' : undefined}
        initialFocusRef={overlay === 'returned-to-menu' ? donateRef : undefined}
        returnFocusRef={overlay === 'donate' ? donateRef : toggleRef}
      >
        {donating ? (
          <DonationDetails onSupport={() => setOverlay(null)} />
        ) : (
          <WorkspaceNavigation
            onNavigate={() => setOverlay(null)}
            onDonate={() => setOverlay('donate-from-menu')}
            donateRef={donateRef}
            retractedBook={retractedBook}
            retractHighlight={effectiveRetractHighlight}
            onResumeBook={() => retractedBook && void resume(retractedBook.id)}
            onRestoreStrip={restoreContinueReading}
          />
        )}
      </Modal>

      <Modal
        isOpen={showDrawerTools}
        className={privateThemed ? privateModeTheme.theme : undefined}
        onClose={closeTools}
        restoreScroll={false}
        placement="end"
        title={isSeriesBrowser ? 'Series tools' : 'Library tools'}
        closeLabel="Close tools panel"
        id={TOOLS_PANEL_ID}
        returnFocusRef={toolsToggleRef}
      >
        <div ref={setDrawerToolsHost} />
      </Modal>

      {canImport && draggingFiles && <FileDropOverlay />}
      {canImport && !isPrivate && (
        <ImportDialog
          isOpen={importRequest !== undefined}
          initialFiles={importRequest?.files}
          shelfId={importRequest?.shelfId}
          onClose={() => setImportRequest(undefined)}
          onOpenExisting={openBook}
          onImportSuccess={async (book, openDirectly) => {
            await Promise.all([library.refreshBooks(), importRequest?.shelfId ? refreshShelves() : undefined]);
            if (openDirectly) openBook(book.id);
          }}
        />
      )}
      {!blocked && <LogoEasterEgg />}
    </>
  );
}
