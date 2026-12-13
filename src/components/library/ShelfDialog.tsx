import { useMemo, useRef, useState, type FormEvent } from 'react';
import { createShelf, dissolveShelf, moveBooksToShelf, removeBooksFromShelf, renameShelf } from '../../core/storage/database';
import { MAX_SHELF_NAME_LENGTH } from '../../core/storage/shelf-record';
import type { LibraryBook } from '../../hooks/useBooks';
import type { BookShelf, LibraryLayout } from '../../types/book';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { SeriesBookPicker } from '../series/SeriesBookPicker';
import styles from './ShelfDialog.module.css';

export type ShelfDialogRequest =
  | { kind: 'create' | 'move'; bookIds: readonly string[] }
  | { kind: 'add' | 'rename' | 'details' | 'dissolve'; shelfId: string }
  | { kind: 'remove'; shelfId: string; bookIds: readonly string[] };

const titles = {
  create: 'Create new shelf', add: 'Add books', move: 'Move to shelf', rename: 'Rename shelf',
  details: 'Shelf details', dissolve: 'Dissolve shelf', remove: 'Remove from shelf',
};
const noBooks: string[] = [];

export function ShelfDialog({ request, books, membership, shelves, layout, onClose, onSaved }: {
  request: ShelfDialogRequest;
  books: readonly LibraryBook[];
  membership: ReadonlyMap<string, BookShelf>;
  shelves: readonly BookShelf[];
  layout: LibraryLayout;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { kind } = request;
  const shelf = 'shelfId' in request ? shelves.find(({ id }) => id === request.shelfId) : undefined;
  const [name, setName] = useState(shelf?.name ?? '');
  const [destination, setDestination] = useState('');
  const [picked, setPicked] = useState<readonly string[]>('bookIds' in request ? request.bookIds : noBooks);
  const [review, setReview] = useState<{ moves: Map<string, string>; names: string[] } | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const waiting = useRef(false);
  const wantsName = kind === 'create' || kind === 'rename';
  const wantsPicker = kind === 'create' || kind === 'add';
  const missing = 'shelfId' in request && !shelf;
  const target = kind === 'move' ? shelves.find(({ id }) => id === destination) : shelf;
  const booksById = useMemo(() => new Map(books.map((book) => [book.id, book])), [books]);
  const shelfLabels = useMemo(() => new Map(Array.from(membership, ([id, owner]) => [id, `Shelf: ${owner.name}`])), [membership]);
  const pickerBooks = useMemo(() => kind === 'add' && shelf ? books.filter(({ id }) => membership.get(id)?.id !== shelf.id) : books,
    [books, kind, membership, shelf]);
  const destinations = useMemo(() => [...shelves].sort((a, b) => a.name.localeCompare(b.name)), [shelves]);
  const count = useMemo(() => shelf?.bookIds.filter((id) => booksById.has(id)).length ?? 0, [shelf, booksById]);

  async function persist(ids: readonly string[], moves: ReadonlyMap<string, string> = new Map()) {
    if (waiting.current) return;
    waiting.current = true;
    setSaving(true);
    setError('');
    try {
      if (kind === 'create') await createShelf(name, ids, moves);
      else if (target) {
        if (kind === 'move' || kind === 'add') await moveBooksToShelf(target.id, ids, moves);
        else if (kind === 'rename') await renameShelf(target.id, name);
        else if (kind === 'dissolve') await dissolveShelf(target.id);
        else if (kind === 'remove') await removeBooksFromShelf(target.id, ids);
      }
      await onSaved();
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not update the shelf.');
    } finally {
      waiting.current = false;
      setSaving(false);
    }
  }

  function submit(ids: readonly string[]) {
    if (wantsName && !name.trim()) {
      setError('Enter a shelf name.');
      nameRef.current?.focus();
      return;
    }
    setPicked(ids);
    if (kind === 'create' || kind === 'move' || kind === 'add') {
      const moves = new Map<string, string>();
      const names = new Set<string>();
      for (const id of ids) {
        const owner = membership.get(id);
        if (!owner || owner.id === target?.id) continue;
        moves.set(id, owner.id);
        names.add(owner.name);
      }
      if (moves.size) {
        setError('');
        setReview({ moves, names: [...names] });
        return;
      }
    }
    void persist(ids);
  }

  function close() { if (!waiting.current) onClose(); }

  function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submit(picked);
  }

  const nameField = <label className={styles.field}>Shelf name
    <input ref={nameRef} className={styles.input} value={name} maxLength={MAX_SHELF_NAME_LENGTH}
      onChange={(event) => setName(event.target.value)} disabled={saving} />
  </label>;

  return (
    <Modal isOpen onClose={close} title={review ? 'Confirm move to shelf' : titles[kind]} size={wantsPicker && !review ? 'xl' : 'sm'}
      initialFocusRef={wantsName && !review ? nameRef : undefined}>
      <div className={styles.content}>
        {missing ? <p>This shelf is no longer available.</p> : review ? (
          <>
            <p>Move {review.moves.size} {review.moves.size === 1 ? 'book' : 'books'} out of {review.names.join(', ')}
              {' '}and into {target?.name ?? name.trim()}? Their reading data and Series memberships are preserved.</p>
            <div className={styles.actions}>
              <Button onClick={() => { setReview(null); setError(''); }} disabled={saving}>Back</Button>
              <Button variant="primary" loading={saving} onClick={() => void persist(picked, review.moves)}>
                {kind === 'create' ? 'Create shelf and move books' : 'Move books'}
              </Button>
            </div>
          </>
        ) : wantsPicker ? (
          <>
            {wantsName && nameField}
            <SeriesBookPicker books={pickerBooks} selectedIds={picked} initialLayout={layout} requireSelection={kind === 'add'}
              onApply={submit} onCancel={close} shelfLabels={shelfLabels} applyLabel={kind === 'create' ? 'Create shelf' : 'Add selected books'}
              autoFocusSearch={!wantsName} saving={saving} />
          </>
        ) : kind === 'details' ? (
          <>
            <h3 dir="auto">{shelf?.name}</h3>
            <p>{count} {count === 1 ? 'book' : 'books'}</p>
          </>
        ) : (
          <form className={styles.content} onSubmit={submitForm}>
            {kind === 'rename' && nameField}
            {kind === 'move' && (shelves.length ? (
              <label className={styles.field}>Destination shelf
                <select className={styles.input} value={destination} onChange={(event) => setDestination(event.target.value)} disabled={saving}>
                  <option value="">Choose a shelf</option>
                  {destinations.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>
              </label>
            ) : <p>Create a shelf before moving books.</p>)}
            {kind === 'dissolve' && <p>Dissolve “{shelf?.name}”? Its {count} {count === 1 ? 'book will' : 'books will'} return to the library root. Files and reading data are preserved.</p>}
            {kind === 'remove' && <p>Return the selected {picked.length === 1 ? 'book' : 'books'} to the library root? Files and reading data are preserved.</p>}
            <div className={styles.actions}>
              <Button type="button" onClick={close} disabled={saving}>Cancel</Button>
              <Button type="submit" variant="primary" loading={saving} disabled={kind === 'move' && !target}>
                {kind === 'rename' ? 'Save name' : kind === 'move' ? 'Move books' : titles[kind]}
              </Button>
            </div>
          </form>
        )}
        {error && <p className={styles.error} role="alert">{error}</p>}
      </div>
    </Modal>
  );
}
