import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Library, Upload } from 'lucide-react';
import { VaultConflictError } from '../../core/private-storage/vault-storage';
import type { VaultSession } from '../../core/private-storage/vault-session';
import { getAcceptAttribute } from '../../formats';
import { DEFAULT_LIBRARY_FILTERS, filterLibraryBooks, READING_STATUSES } from '../../features/library/library-filters';
import { importPrivateFile, privateImportMessage, transferLibraryBook } from '../../features/private-mode/private-import';
import { loadPrivateCatalog, type PrivateCatalog } from '../../features/private-mode/private-library';
import type { BookFormat, LibraryLayout, ReadingStatus } from '../../types/book';
import { Button } from '../common/Button';
import { EmptyState } from '../common/EmptyState';
import { SearchInput } from '../common/SearchInput';
import { BookCard } from '../library/BookCard';
import { BookList } from '../library/BookList';
import { LibraryLayoutControls } from '../library/LibraryLayoutControls';
import library from '../library/LibraryView.module.css';
import { PrivateLibraryTransfer } from './PrivateLibraryTransfer';
import styles from './PrivateLibrary.module.css';

type ImportTask = { operation: 'file'; files: File[] } | { operation: 'copy' | 'move'; ids: string[] };
type ImportPhase = 'preparing' | 'encrypting' | 'verifying';
type ImportProgress = { item: number; total: number; phase: ImportPhase | 'cancelling' | 'refreshing'; fraction?: number };

export function PrivateLibrary({ session, initial, onInvalidated, onOrdinaryChange, onCatalogChange, onOpen }: {
  session: VaultSession;
  initial: PrivateCatalog;
  onInvalidated: () => void;
  onCatalogChange: (catalog: PrivateCatalog) => void;
  onOpen: (id: string, orderedIds: string[]) => void;
  onOrdinaryChange?: () => Promise<void>;
}) {
  const [catalog, setCatalog] = useState(initial);
  const [layout, setLayout] = useState<LibraryLayout>('grid');
  const [query, setQuery] = useState('');
  const [format, setFormat] = useState<BookFormat | ''>('');
  const [readingStatus, setReadingStatus] = useState<ReadingStatus | ''>('');
  const [sort, setSort] = useState('recent');
  const [picker, setPicker] = useState(false);
  const [progress, setProgress] = useState<ImportProgress>();
  const [summary, setSummary] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const libraryButton = useRef<HTMLButtonElement>(null);
  const work = useRef<AbortController | null>(null);
  const formats = useMemo(() => [...new Set(catalog.books.map((book) => book.sourceFormat))].sort(), [catalog.books]);

  const invalidate = useEffectEvent(onInvalidated);
  useLayoutEffect(() => {
    if (!progress && !picker && document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, [progress, picker]);
  useLayoutEffect(() => {
    const locked = () => invalidate();
    if (session.signal.aborted) locked();
    else session.signal.addEventListener('abort', locked, { once: true });
    return () => {
      session.signal.removeEventListener('abort', locked);
      const pending = work.current;
      work.current = null;
      pending?.abort();
    };
  }, [session]);

  async function run(task?: ImportTask) {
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
    let failed = 0;
    const issues = new Set<string>();
    try {
      const total = task ? task.operation === 'file' ? task.files.length : task.ids.length : 0;
      if (total) setProgress({ item: 1, total, phase: 'preparing' });
      for (let index = 0; index < total && !request.aborted && active(); index++) {
        const report = (phase: ImportPhase, fraction?: number) => {
          if (active() && !request.aborted) setProgress({ item: index + 1, total, phase, fraction });
        };
        try {
          if (task?.operation === 'file') {
            await importPrivateFile(session, task.files[index], request, report);
          } else if (task) {
            const result = await transferLibraryBook(session, task.ids[index], task.operation, request, report);
            if (result === 'original-kept') kept++;
          }
          completed++;
        } catch (error) {
          if (error instanceof VaultConflictError && active()) {
            onInvalidated();
            return;
          }
          if (!request.aborted && active()) {
            failed++;
            issues.add(privateImportMessage(error));
          }
        }
      }
      if (!active()) return;
      setProgress({ item: 0, total: 0, phase: 'refreshing' });
      // A cancellation may race with publication. Reload only the committed catalog.
      const next = await loadPrivateCatalog(session, session.signal);
      if (!active()) return;
      setCatalog(next);
      onCatalogChange(next);
      setFormat((current) => next.books.some((book) => book.sourceFormat === current) ? current : '');
    } catch {
      if (!active()) return;
      try {
        await session.checkAccess();
        if (active()) setRefreshFailed(true);
      } catch {
        if (active()) onInvalidated();
      }
    } finally {
      if (task?.operation === 'move') void onOrdinaryChange?.().catch(() => {});
      if (active()) {
        work.current = null;
        setProgress(undefined);
        if (task) {
          const verb = task.operation === 'move' ? 'moved' : task.operation === 'copy' ? 'copied' : 'imported';
          const count = completed - kept;
          setSummary(`${count} ${verb}${kept ? `, ${kept} copied without removing the originals` : ''}${failed ? `, ${failed} failed` : ''}.${request.aborted ? ' Import cancelled.' : ''}`);
          setErrors([...issues]);
        }
      }
    }
  }

  const visible = useMemo(() => {
    const filtered = filterLibraryBooks(catalog.books, {
      ...DEFAULT_LIBRARY_FILTERS, archive: 'all', formats: format ? [format] : [], statuses: readingStatus ? [readingStatus] : [],
    }, query);
    return filtered.sort((a, b) => sort === 'title' ? a.title.localeCompare(b.title)
      : sort === 'author' ? a.author.localeCompare(b.author) || a.title.localeCompare(b.title)
        : b.importedAt - a.importedAt);
  }, [catalog, format, query, readingStatus, sort]);
  const Item = layout === 'grid' ? BookCard : BookList;

  if (session.signal.aborted) return null;

  const importActions = <div className={styles.actions}>
    <Button variant="primary" icon={<Upload size={16} />} disabled={Boolean(progress)} onClick={() => fileInput.current?.click()}>Import Book</Button>
    <Button ref={libraryButton} icon={<Library size={16} />} disabled={Boolean(progress)} onClick={() => setPicker(true)}>Import from Library</Button>
  </div>;
  return <main className={`${library.main} ${styles.library}`} aria-labelledby="private-library-title">
    <div className={styles.header}>
      <h1 id="private-library-title" className={`${library.libraryTitle} ${styles.heading}`} ref={heading} tabIndex={-1}>Private Library</h1>
      {(catalog.books.length > 0 || refreshFailed || catalog.unavailable > 0) && importActions}
    </div>
    <input ref={fileInput} type="file" hidden multiple accept={getAcceptAttribute()} aria-label="Private files"
      onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = '';
        if (files.length) void run({ operation: 'file', files });
      }} />
    {progress && <div className={styles.progress}>
      <p role="status">{progress.phase === 'refreshing' ? 'Refreshing private library…'
        : progress.phase === 'cancelling' ? 'Cancelling import…' : `${
        progress.phase === 'preparing' ? 'Preparing' : progress.phase === 'verifying' ? 'Verifying' : 'Encrypting'
      } book ${progress.item} of ${progress.total}…`}</p>
      {progress.phase !== 'refreshing' && progress.phase !== 'cancelling' && <>
        <progress aria-label="Encryption progress" max={1} value={progress.fraction} />
        <Button type="button" onClick={() => {
          work.current?.abort();
          setProgress({ ...progress, phase: 'cancelling' });
        }}>Cancel import</Button>
      </>}
    </div>}
    {summary && <p className={styles.message} role="status">{summary}</p>}
    {errors.length > 0 && <div className={styles.error} role="alert">{errors.map((error) => <p key={error}>{error}</p>)}</div>}
    {(refreshFailed || catalog.unavailable > 0) && <div className={styles.warning}>
      <p role="alert">{refreshFailed ? 'Could not refresh the private library.' : `${catalog.unavailable} private book(s) could not be opened.`}</p>
      <Button onClick={() => void run()} disabled={Boolean(progress)}>Retry</Button>
    </div>}
    {catalog.books.length === 0 ? (!progress && !refreshFailed && catalog.unavailable === 0 && <EmptyState icon={BookOpen}
      title="Your private library is empty" description="Import a book or file to store it in Private Mode.">{importActions}</EmptyState>) : <>
      <div className={styles.toolbar}>
        <SearchInput privateMode value={query} onChange={setQuery} placeholder="Search private books" />
        <label>Format <select value={format} onChange={(event) => setFormat(event.target.value as BookFormat | '')}>
          <option value="">All formats</option>
          {formats.map((item) => <option key={item} value={item}>{item.toUpperCase()}</option>)}
        </select></label>
        <label>Status <select value={readingStatus} onChange={(event) => setReadingStatus(event.target.value as ReadingStatus | '')}>
          <option value="">Any status</option>
          {READING_STATUSES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label>Sort by <select value={sort} onChange={(event) => setSort(event.target.value)}>
          <option value="recent">Recently added</option><option value="title">Title</option><option value="author">Author</option>
        </select></label>
        <LibraryLayoutControls layout={layout} onLayoutChange={setLayout} />
      </div>
      {visible.length ? <div className={layout === 'grid' ? library.bookGrid : library.bookList}>
        {visible.map((book) => <Item key={book.id} book={book} progress={book.readingProgress}
          selectionDisabled={Boolean(progress)} onOpen={(id) => onOpen(id, visible.map((entry) => entry.id))} />)}
      </div> : <p className={styles.message} role="status">No private books match your search or filter.</p>}
    </>}
    {picker && <PrivateLibraryTransfer signal={session.signal} onClose={() => {
      setPicker(false);
      libraryButton.current?.focus({ preventScroll: true });
    }} onTransfer={(ids, operation) => void run({ ids, operation })} />}
  </main>;
}
