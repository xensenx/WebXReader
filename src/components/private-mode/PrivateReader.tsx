import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { VaultSession } from '../../core/private-storage/vault-session';
import { VaultConflictError } from '../../core/private-storage/vault-storage';
import { openPrivateReader, PrivateReaderOpenError } from '../../features/private-mode/private-reader-data';
import { ReaderPrivacy } from '../../features/reader/reader-privacy';
import { clearTransientSearchHighlight } from '../../utils/transient-search-highlight';
import { Button } from '../common/Button';
import { ReaderSurface } from '../reader/ReaderView';
import { guardPrivateReader } from './private-reader-privacy';
import styles from './PrivateMode.module.css';

export function PrivateReader({ session, bookId, onBack, onAdjacent, canGoPrevious, canGoNext, onKeyDown, onInvalidated }: {
  session: VaultSession;
  bookId: string;
  onBack: () => void;
  onAdjacent: (direction: -1 | 1) => void;
  canGoPrevious: boolean;
  canGoNext: boolean;
  onKeyDown: (event: KeyboardEvent) => void;
  onInvalidated: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState<{ bookId: string; session: VaultSession; handle: Awaited<ReturnType<typeof openPrivateReader>> }>();
  const [error, setError] = useState('');
  const [writeError, setWriteError] = useState('');
  const disposeReader = useRef<() => void>(undefined);
  const activeSignal = useRef<AbortSignal | undefined>(undefined);
  const closing = useRef(false);
  const invalidated = useRef(onInvalidated);
  useLayoutEffect(() => { invalidated.current = onInvalidated; }, [onInvalidated]);
  const onEpubLoadFailure = useCallback(() => {
    disposeReader.current?.();
    setOpened(undefined);
    setError('Could not load the EPUB reader.');
  }, []);

  useLayoutEffect(() => {
    const node = root.current;
    if (node) return guardPrivateReader(node, onKeyDown);
  }, [onKeyDown]);

  useEffect(() => {
    const lifetime = new AbortController();
    const active = AbortSignal.any([lifetime.signal, session.signal]);
    activeSignal.current = active;
    closing.current = false;
    let release: (() => void) | undefined;
    void openPrivateReader(session, bookId, active, (failure) => {
      if (active.aborted) return;
      if (failure instanceof VaultConflictError) invalidated.current();
      else setWriteError('Could not save a private reading change.');
    }).then((next) => {
      if (active.aborted) { next.release(); return; }
      release = next.release;
      setOpened({ bookId, session, handle: next });
    }).catch((failure) => {
      if (active.aborted) return;
      if (failure instanceof VaultConflictError) invalidated.current();
      else setError(failure instanceof PrivateReaderOpenError ? failure.message : 'Could not authenticate or read this private book.');
    });
    const dispose = () => {
      lifetime.abort();
      clearTransientSearchHighlight();
      release?.();
      release = undefined;
    };
    disposeReader.current = dispose;
    return () => {
      dispose();
      if (disposeReader.current === dispose) disposeReader.current = undefined;
      if (activeSignal.current === active) activeSignal.current = undefined;
    };
  }, [bookId, session]);

  const current = opened && opened.bookId === bookId && opened.session === session ? opened.handle : undefined;
  const closeReader = useCallback((navigate: () => void) => {
    if (closing.current) return;
    if (!current || !current.hasPendingWrites()) {
      current?.release();
      navigate();
      return;
    }
    const active = activeSignal.current;
    closing.current = true;
    void current.close().then((outcome) => {
      closing.current = false;
      if (outcome !== 'aborted' && !active?.aborted) navigate();
    });
  }, [current]);

  const backLabel = 'Back to Private Library';
  const loading = <main className={styles.readerMessage}>
    <p role="status">Opening private book…</p>
    <Button onClick={onBack}>{backLabel}</Button>
  </main>;
  return <div ref={root} className={styles.privateReader}>
    {writeError && <p className={styles.readerNotice} role="alert">{writeError}</p>}
    {error ? <main className={styles.readerMessage}>
      <p role="alert">{error}</p><Button onClick={onBack}>{backLabel}</Button>
    </main> : current ? <ReaderPrivacy.Provider value={true}>
      <ReaderSurface bookId={bookId} data={current.data} goBack={() => closeReader(onBack)} backLabel={backLabel}
        onAdjacent={(direction) => closeReader(() => onAdjacent(direction))} canGoPrevious={canGoPrevious} canGoNext={canGoNext} onEpubLoadFailure={onEpubLoadFailure} />
    </ReaderPrivacy.Provider> : loading}
  </div>;
}
