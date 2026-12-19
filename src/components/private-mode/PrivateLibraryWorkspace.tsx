import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useWorkspace } from '../../app/workspace-context';
import { VaultConflictError } from '../../core/private-storage/vault-storage';
import type { VaultSession } from '../../core/private-storage/vault-session';
import { getAcceptAttribute } from '../../formats';
import { importPrivateFile, privateImportMessage, transferLibraryBook } from '../../features/private-mode/private-import';
import { loadPrivateCatalog, type PrivateCatalog } from '../../features/private-mode/private-library';
import { createPrivateLibraryOperations, createPrivateViewState, deletePrivateBooks, readPrivateOrganization,
  updatePrivateLibrarySettings, type PrivateOrganization } from '../../features/private-mode/private-library-operations';
import type { PrivateLibraryEnvironment } from '../../features/library/library-environment';
import { DEFAULT_SETTINGS, type BookShelf, type ReadingStatus, type UserSettings } from '../../types/book';
import { Button } from '../common/Button';
import { OverlayThemeContext } from '../common/overlay-theme';
import { LibraryView } from '../library/LibraryView';
import { PrivateLibraryTransfer } from './PrivateLibraryTransfer';
import theme from './PrivateModeTheme.module.css';
import styles from './PrivateLibrary.module.css';

type ImportTask = { operation: 'file'; files: File[] } | { operation: 'copy' | 'move'; ids: string[] };
type ImportPhase = 'preparing' | 'encrypting' | 'verifying';
type ImportProgress = { item: number; total: number; phase: ImportPhase | 'cancelling' | 'refreshing'; fraction?: number };

/** Owns only one active vault's library adapter, while LibraryView owns the shared UI. */
export function PrivateLibraryWorkspace({ session, initial, initialOrganization, onInvalidated, onOrdinaryChange, onCatalogChange, onOpen, onLockAndExit, children }: {
  session: VaultSession;
  initial: PrivateCatalog;
  initialOrganization: PrivateOrganization;
  onInvalidated: () => void;
  onLockAndExit: () => void;
  onCatalogChange: (catalog: PrivateCatalog) => void;
  onOpen: (id: string, orderedIds: string[]) => void;
  onOrdinaryChange?: () => Promise<void>;
  children?: ReactNode;
}) {
  const workspace = useWorkspace();
  const register = workspace?.setPrivateLibraryEnvironment;
  const callbacks = useRef({ onInvalidated, onOrdinaryChange, onCatalogChange, onOpen, onLockAndExit });
  useLayoutEffect(() => { callbacks.current = { onInvalidated, onOrdinaryChange, onCatalogChange, onOpen, onLockAndExit }; }, [onInvalidated, onOrdinaryChange, onCatalogChange, onOpen, onLockAndExit]);
  const [catalog, setCatalog] = useState(initial);
  const [shelves, setShelves] = useState<BookShelf[]>(initialOrganization.shelves);
  const [settings, setSettings] = useState<UserSettings>({ ...DEFAULT_SETTINGS, ...initialOrganization.settings });
  const shelvesLoading = false;
  const [shelvesError, setShelvesError] = useState(false);
  const [shelfId, setShelfId] = useState<string>();
  const [query, setQuery] = useState('');
  const [picker, setPicker] = useState(false);
  const [progress, setProgress] = useState<ImportProgress>();
  const [summary, setSummary] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [settingsError, setSettingsError] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const work = useRef<AbortController | null>(null);
  const refreshVersion = useRef(0);
  const shelfVersion = useRef(0);
  const operations = useMemo(() => createPrivateLibraryOperations(session), [session]);
  const viewState = useMemo(() => createPrivateViewState(session.signal), [session]);
  const books = useMemo(() => catalog.books.map((book) => ({ ...book, readingProgress: book.readingProgress ?? 0 })), [catalog]);

  const fail = useCallback(async () => {
    if (session.signal.aborted) return;
    try { await session.checkAccess(); } catch { if (!session.signal.aborted) callbacks.current.onInvalidated(); }
  }, [session]);

  const refreshBooks = useCallback(async () => {
    const version = ++refreshVersion.current;
    try {
      const next = await loadPrivateCatalog(session, session.signal);
      if (session.signal.aborted || version !== refreshVersion.current) return;
      setCatalog(next);
      setRefreshFailed(false);
      callbacks.current.onCatalogChange(next);
    } catch {
      if (session.signal.aborted || version !== refreshVersion.current) return;
      setRefreshFailed(true);
      await fail();
    }
  }, [session, fail]);

  const refreshShelves = useCallback(async () => {
    const version = ++shelfVersion.current;
    try {
      const next = await readPrivateOrganization(session);
      if (session.signal.aborted || version !== shelfVersion.current) return;
      setShelves(next.shelves);
      setSettings({ ...DEFAULT_SETTINGS, ...next.settings });
      setShelvesError(false);
    } catch {
      if (session.signal.aborted || version !== shelfVersion.current) return;
      setShelvesError(true);
      await fail();
    }
  }, [session, fail]);

  const wasReading = useRef(false);
  useEffect(() => {
    if (wasReading.current && !children) void refreshBooks();
    wasReading.current = !!children;
  }, [children, refreshBooks]);

  useLayoutEffect(() => {
    const locked = () => { viewState.clear(); register?.(undefined); callbacks.current.onInvalidated(); };
    session.signal.addEventListener('abort', locked, { once: true });
    return () => {
      session.signal.removeEventListener('abort', locked);
      const pending = work.current;
      work.current = null;
      pending?.abort();
      viewState.clear();
      // oxlint-disable-next-line react-hooks/exhaustive-deps -- Invalidate all pending reads from the disposed workspace.
      refreshVersion.current++;
      // oxlint-disable-next-line react-hooks/exhaustive-deps -- Invalidate all pending reads from the disposed workspace.
      shelfVersion.current++;
    };
  }, [session, register, viewState]);

  const updateSettings = useCallback(async (partial: Partial<UserSettings>) => {
    try {
      await updatePrivateLibrarySettings(session, partial);
      if (!session.signal.aborted) setSettingsError(false);
      await refreshShelves();
    } catch (error) {
      if (!session.signal.aborted) { setSettingsError(true); await fail(); }
      throw error;
    }
  }, [session, refreshShelves, fail]);
  const removeBooks = useCallback(async (ids: string[]) => {
    try { await deletePrivateBooks(session, ids); } finally { await Promise.all([refreshBooks(), refreshShelves()]); }
  }, [session, refreshBooks, refreshShelves]);
  const removeBook = useCallback((id: string) => removeBooks([id]), [removeBooks]);
  const patch = useCallback(async (id: string, changes: Parameters<typeof operations.patchBook>[1]) => {
    try { await operations.patchBook(id, { ...changes, updatedAt: Date.now() }); await refreshBooks(); }
    catch { if (!session.signal.aborted) { setRefreshFailed(true); await fail(); } }
  }, [operations, refreshBooks, session, fail]);
  const library = useMemo<PrivateLibraryEnvironment['library']>(() => ({
    books, loading: false, error: refreshFailed ? 'Could not refresh the private library.' : null, refreshBooks, removeBooks, removeBook,
    toggleFavorite: (id) => patch(id, { favorite: !books.find((book) => book.id === id)?.favorite }),
    toggleArchive: (id) => patch(id, { archived: !books.find((book) => book.id === id)?.archived }),
    updateReadingStatus: (id, readingStatus: ReadingStatus) => patch(id, { readingStatus }),
  }), [books, refreshFailed, refreshBooks, removeBooks, removeBook, patch]);

  const run = useCallback(async (task: ImportTask) => {
    if (work.current || session.signal.aborted) return;
    const controller = new AbortController();
    work.current = controller;
    const request = controller.signal;
    const active = () => work.current === controller && !session.signal.aborted;
    setPicker(false);
    setSummary('');
    setErrors([]);
    setRefreshFailed(false);
    let completed = 0;
    let kept = 0;
    let alreadyRemoved = 0;
    let cancelledWithCopy = 0;
    let placementFailed = 0;
    let needsReview = 0;
    let failed = 0;
    const issues = new Set<string>();
    const total = task.operation === 'file' ? task.files.length : task.ids.length;
    const addToShelf = async (id: string) => {
      request.throwIfAborted();
      if (shelfId) await operations.addBookToShelfFromRoot(shelfId, id);
    };
    try {
      if (total) setProgress({ item: 1, total, phase: 'preparing' });
      for (let index = 0; index < total && !request.aborted && active(); index++) {
        const report = (phase: ImportPhase, fraction?: number) => {
          if (active() && !request.aborted) setProgress({ item: index + 1, total, phase, fraction });
        };
        try {
          if (task.operation === 'file') {
            await addToShelf(await importPrivateFile(session, task.files[index], request, report));
            completed++;
          } else {
            const result = await transferLibraryBook(session, task.ids[index], task.operation, request, report, addToShelf);
            switch (result) {
              case 'copied':
              case 'moved': completed++; break;
              case 'original-kept': kept++; break;
              case 'original-missing': alreadyRemoved++; break;
              case 'cancelled': break;
              case 'cancelled-with-copy': cancelledWithCopy++; break;
              case 'shelf-placement-failed': placementFailed++; break;
              case 'destination-needs-review': needsReview++; break;
              case 'verification-failed':
                failed++;
                issues.add('Could not verify the private copy. The original was kept.');
                break;
              case 'staging-cleanup-pending':
                if (!request.aborted) failed++;
                issues.add('The original was kept. Unpublished encrypted data will be cleared at a later authorized import.');
                break;
            }
          }
        } catch (error) {
          if (error instanceof VaultConflictError && active()) { callbacks.current.onInvalidated(); return; }
          if (!request.aborted && active()) { failed++; issues.add(privateImportMessage(error)); }
        }
      }
      if (!active()) return;
      setProgress({ item: 0, total: 0, phase: 'refreshing' });
      await Promise.all([refreshBooks(), refreshShelves()]);
    } finally {
      if (task.operation === 'move') void callbacks.current.onOrdinaryChange?.().catch(() => {});
      if (active()) {
        work.current = null;
        setProgress(undefined);
        const verb = task.operation === 'move' ? 'moved' : task.operation === 'copy' ? 'copied' : 'imported';
        const results = [`${completed} ${verb}`];
        if (kept) results.push(`${kept} copied with the originals kept`);
        if (alreadyRemoved) results.push(`${alreadyRemoved} copied after the originals were removed elsewhere`);
        if (cancelledWithCopy) results.push(`${cancelledWithCopy} kept as verified private ${cancelledWithCopy === 1 ? 'copy' : 'copies'} after cancellation`);
        if (placementFailed) results.push(`${placementFailed} copied to the Private Library outside the selected Shelf`);
        if (needsReview) {
          results.push(`${needsReview} private ${needsReview === 1 ? 'destination needs' : 'destinations need'} review`);
          issues.add('A private entry was published before an integrity check failed. The original was kept. Check the entry before retrying.');
        }
        if (failed) results.push(`${failed} failed`);
        setSummary(`${results.join(', ')}.${request.aborted ? ' Import cancelled.' : ''}`);
        setErrors([...issues]);
      }
    }
  }, [session, shelfId, operations, refreshBooks, refreshShelves]);

  const openShelf = useCallback((id?: string) => {
    if (session.signal.aborted) return;
    setShelfId(id);
    setQuery(viewState.getLibraryViewState(id).searchQuery);
  }, [session, viewState]);
  const setLibrarySearch = useCallback((value: string) => {
    if (session.signal.aborted) return;
    setQuery(value);
    viewState.saveLibraryViewState({ searchQuery: value, scrollY: 0, lastOpenedBookId: null }, shelfId);
  }, [session, viewState, shelfId]);
  const openBook = useCallback((id: string, orderedIds: string[]) => {
    if (session.signal.aborted) return;
    viewState.saveLibraryViewState({ scrollY: Math.max(0, window.scrollY), lastOpenedBookId: id }, shelfId);
    callbacks.current.onOpen(id, orderedIds);
  }, [session, viewState, shelfId]);
  const openImport = useCallback(() => { if (!work.current && !session.signal.aborted) fileInput.current?.click(); }, [session]);
  const importFromLibrary = useCallback(() => { if (!work.current && !session.signal.aborted) setPicker(true); }, [session]);
  const dropFiles = useCallback((files: File[]) => { void run({ operation: 'file', files }); }, [run]);
  const lockAndExit = useCallback(() => { if (!session.signal.aborted) callbacks.current.onLockAndExit(); }, [session]);
  const environment = useMemo<PrivateLibraryEnvironment>(() => ({
    library, shelves, shelvesLoading, shelvesError, refreshShelves, settings, updateSettings, operations, viewState,
    shelfId, openShelf, librarySearch: query, setLibrarySearch, openBook, openImport, importFromLibrary, dropFiles,
    importBusy: !!progress, signal: session.signal, onLockAndExit: lockAndExit,
  }), [library, shelves, shelvesLoading, shelvesError, refreshShelves, settings, updateSettings, operations, viewState, shelfId,
    openShelf, query, setLibrarySearch, openBook, openImport, importFromLibrary, dropFiles, progress, session, lockAndExit]);
  useLayoutEffect(() => {
    if (!session.signal.aborted) register?.(environment);
    return () => register?.(undefined);
  }, [register, environment, session]);

  if (session.signal.aborted) return null;
  return <OverlayThemeContext.Provider value={theme.theme}>
    {children ?? <LibraryView key={shelfId ?? 'root'} shelfId={shelfId} privateEnvironment={environment} extraContent={<>
      {progress && <div className={styles.progress}>
        <p role="status">{progress.phase === 'refreshing' ? 'Refreshing private library…' : progress.phase === 'cancelling' ? 'Cancelling import…' : `${progress.phase === 'preparing' ? 'Preparing' : progress.phase === 'verifying' ? 'Verifying' : 'Encrypting'} book ${progress.item} of ${progress.total}…`}</p>
        {progress.phase !== 'refreshing' && progress.phase !== 'cancelling' && <>
          <progress aria-label="Encryption progress" max={1} value={progress.fraction} />
          <Button type="button" onClick={() => { work.current?.abort(); setProgress({ ...progress, phase: 'cancelling' }); }}>Cancel import</Button>
        </>}
      </div>}
      {summary && <p className={styles.message} role="status">{summary}</p>}
      {errors.length > 0 && <div className={styles.error} role="alert">{errors.map((error) => <p key={error}>{error}</p>)}</div>}
      {settingsError && <p className={styles.error} role="alert">Could not save private library preferences.</p>}
      {(refreshFailed || catalog.unavailable > 0) && <div className={styles.warning}>
        <p role="alert">{refreshFailed ? 'Could not refresh the private library.' : `${catalog.unavailable} private book(s) could not be opened.`}</p>
        <Button onClick={() => void refreshBooks()} disabled={!!progress}>Retry</Button>
      </div>}
    </>} />}
    <input ref={fileInput} type="file" hidden multiple accept={getAcceptAttribute()} aria-label="Private files" onChange={(event) => {
      const files = Array.from(event.currentTarget.files ?? []);
      event.currentTarget.value = '';
      if (files.length) dropFiles(files);
    }} />
    {picker && <PrivateLibraryTransfer signal={session.signal} onClose={() => setPicker(false)} onTransfer={(ids, operation) => void run({ ids, operation })} />}
  </OverlayThemeContext.Provider>;
}
