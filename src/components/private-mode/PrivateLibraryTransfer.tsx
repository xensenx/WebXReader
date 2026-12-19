import { useEffect, useRef, useState } from 'react';
import { listBooks } from '../../core/storage/database';
import { privateCover } from '../../features/private-mode/private-library';
import type { LibraryBook } from '../../hooks/useBooks';
import { BookPicker } from '../common/BookPicker';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import styles from './PrivateLibrary.module.css';
import theme from './PrivateModeTheme.module.css';

export function PrivateLibraryTransfer({ signal, onClose, onTransfer }: {
  signal: AbortSignal;
  onClose: () => void;
  onTransfer: (ids: string[], operation: 'copy' | 'move') => void;
}) {
  const [books, setBooks] = useState<LibraryBook[]>();
  const [error, setError] = useState(false);
  const [moveIds, setMoveIds] = useState<string[]>();
  const backButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const lifetime = new AbortController();
    const active = AbortSignal.any([signal, lifetime.signal]);
    void listBooks().then((records) => {
      if (active.aborted) return;
      setBooks(records.map((book) => ({ ...book, readingProgress: book.readingStatus === 'completed' ? 1 : 0,
        coverImage: privateCover(book.coverImage), originalCoverImage: privateCover(book.originalCoverImage) })));
    }).catch(() => { if (!active.aborted) setError(true); });
    return () => lifetime.abort();
  }, [signal]);

  function close() {
    if (moveIds) setMoveIds(undefined);
    else onClose();
  }

  return <Modal isOpen onClose={close} title={moveIds ? 'Move books to Private Mode?' : 'Import from Library'}
    size="xl" className={theme.theme} initialFocusRef={moveIds ? backButton : undefined}>
    {error && <p className={styles.dialogText} role="alert">Could not load the ordinary Library.</p>}
    {!error && !books && <p className={styles.dialogText} role="status">Loading books…</p>}
    {books && <div className={styles.picker} hidden={Boolean(moveIds)}>
      <BookPicker books={books} selectedIds={[]} initialLayout="grid" requireSelection privateMode
        applyLabel="Copy to Private Mode" onApply={(ids) => onTransfer(ids, 'copy')} onCancel={onClose}
        secondaryApplyLabel="Move to Private Mode" onSecondaryApply={setMoveIds} />
    </div>}
    {moveIds && <div className={styles.dialogText}>
      <p>{moveIds.length === 1 ? 'The selected book will be encrypted and verified before its ordinary Library original is removed.' :
        `Each of the ${moveIds.length} selected books will be encrypted and verified before its ordinary Library original is removed.`}</p>
      <p>Books assigned to a Shelf or Series can be copied. Moving removes the ordinary Library copy and cannot guarantee secure erasure of older browser storage or backups. Private copies are not included in ordinary Library backups, and Private Mode backups are currently unavailable.</p>
      <div className={styles.actions}>
        <Button ref={backButton} onClick={close}>Back</Button>
        <Button variant="danger" onClick={() => onTransfer(moveIds, 'move')}>Confirm Move</Button>
      </div>
    </div>}
  </Modal>;
}
