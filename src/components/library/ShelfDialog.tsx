import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Info } from 'lucide-react';
import { ordinaryLibraryOperations, type LibraryOperations } from '../../features/library/library-environment';
import {
  DEFAULT_SHELF_LABEL,
  getNextUntitledShelfName,
  getShelfLabel,
  MAX_SHELF_LABEL_LENGTH,
  MAX_SHELF_NAME_LENGTH,
} from '../../core/storage/shelf-record';
import type { LibraryBook } from '../../hooks/useBooks';
import type { BookShelf, LibraryLayout } from '../../types/book';
import { BookPicker } from '../common/BookPicker';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import styles from './ShelfDialog.module.css';

export type ShelfDialogRequest =
  | { kind: 'create' | 'move'; bookIds: readonly string[] }
  | { kind: 'add' | 'edit' | 'details' | 'dissolve'; shelfId: string }
  | { kind: 'remove'; shelfId: string; bookIds: readonly string[] };

const titles = {
  create: 'Create new shelf', add: 'Add books', move: 'Move to shelf', edit: 'Edit shelf',
  details: 'Shelf details', dissolve: 'Dissolve shelf', remove: 'Remove from shelf',
};
const SHELF_TOOLTIP_TEXT =
  'Shelves help organize your library into separate groups. A book can belong to only one shelf at a time. Removing a book from a shelf or dissolving a shelf does not delete its contents.';
const noBooks: string[] = [];

function ShelfInfoTooltip() {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const tooltipId = useId();
  const open = (hovered || focused) && !dismissed;

  return (
    <span
      className={styles.tooltipAnchor}
      onMouseEnter={() => { setDismissed(false); setHovered(true); }}
      onMouseLeave={() => { setHovered(false); setDismissed(false); }}
    >
      <button
        type="button"
        className={styles.infoButton}
        aria-label="About shelves"
        aria-describedby={open ? tooltipId : undefined}
        onFocus={() => { setDismissed(false); setFocused(true); }}
        onBlur={() => { setFocused(false); setDismissed(false); }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.stopPropagation();
            event.nativeEvent.stopPropagation();
            setDismissed(true);
          }
        }}
      >
        <Info size={16} aria-hidden="true" />
      </button>
      {open && (
        <span id={tooltipId} role="tooltip" className={styles.tooltip}>
          {SHELF_TOOLTIP_TEXT}
        </span>
      )}
    </span>
  );
}

export function ShelfDialog({ request, books, membership, shelves, layout, onClose, onSaved, operations = ordinaryLibraryOperations, privateMode }: {
  operations?: LibraryOperations;
  privateMode?: boolean;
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
  const [label, setLabel] = useState(shelf?.label ?? '');
  const [destination, setDestination] = useState('');
  const [picked, setPicked] = useState<readonly string[]>('bookIds' in request ? request.bookIds : noBooks);
  const [review, setReview] = useState<{ moves: Map<string, string>; names: string[] } | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const labelRef = useRef<HTMLInputElement>(null);
  const waiting = useRef(false);
  const wantsMetadata = kind === 'create' || kind === 'edit';
  const wantsPicker = kind === 'create' || kind === 'add';
  const missing = 'shelfId' in request && !shelf;
  const target = kind === 'move' ? shelves.find(({ id }) => id === destination) : shelf;
  const booksById = useMemo(() => new Map(books.map((book) => [book.id, book])), [books]);
  const shelfLabels = useMemo(() => new Map(Array.from(membership, ([id, owner]) => [id, `Shelf: ${owner.name}`])), [membership]);
  const pickerBooks = useMemo(() => kind === 'add' && shelf ? books.filter(({ id }) => membership.get(id)?.id !== shelf.id) : books,
    [books, kind, membership, shelf]);
  const destinations = useMemo(() => [...shelves].sort((a, b) => a.name.localeCompare(b.name)), [shelves]);
  const defaultName = useMemo(() => getNextUntitledShelfName(shelves.map((item) => item.name)), [shelves]);
  const count = useMemo(() => shelf?.bookIds.filter((id) => booksById.has(id)).length ?? 0, [shelf, booksById]);

  async function persist(ids: readonly string[], moves: ReadonlyMap<string, string> = new Map()) {
    if (waiting.current) return;
    waiting.current = true;
    setSaving(true);
    setError('');
    try {
      if (kind === 'create') await operations.createShelf(name, ids, moves, label);
      else if (target) {
        if (kind === 'move' || kind === 'add') await operations.moveBooksToShelf(target.id, ids, moves);
        else if (kind === 'edit') await operations.editShelf(target.id, name, label);
        else if (kind === 'dissolve') await operations.dissolveShelf(target.id);
        else if (kind === 'remove') await operations.removeBooksFromShelf(target.id, ids);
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
    if (waiting.current) return;
    const trimmedName = name.trim();
    const normalizedLabel = label.replace(/[\r\n]+/g, ' ').trim();
    if (kind === 'edit' && !trimmedName) {
      setError('Enter a shelf name.');
      nameRef.current?.focus();
      return;
    }
    if (wantsMetadata && trimmedName.length > MAX_SHELF_NAME_LENGTH && (kind === 'create' || trimmedName !== shelf?.name)) {
      setError(`Shelf name must be ${MAX_SHELF_NAME_LENGTH} characters or fewer.`);
      nameRef.current?.focus();
      return;
    }
    if (wantsMetadata && normalizedLabel.length > MAX_SHELF_LABEL_LENGTH) {
      setError(`Shelf label must be ${MAX_SHELF_LABEL_LENGTH} characters or fewer.`);
      labelRef.current?.focus();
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

  const nameField = (
    <label className={styles.field}>
      Shelf name
      <input
        ref={nameRef}
        type="text"
        autoComplete={privateMode ? 'off' : undefined}
        spellCheck={privateMode ? false : undefined}
        className={styles.input}
        value={name}
        placeholder={kind === 'create' ? defaultName : undefined}
        maxLength={shelf && shelf.name.length > MAX_SHELF_NAME_LENGTH && name === shelf.name ? undefined : MAX_SHELF_NAME_LENGTH}
        onChange={(event) => {
          setName(event.target.value);
          if (error) setError('');
        }}
        disabled={saving}
      />
    </label>
  );

  const labelField = (
    <label className={styles.field}>
      Shelf label
      <input
        ref={labelRef}
        type="text"
        autoComplete={privateMode ? 'off' : undefined}
        spellCheck={privateMode ? false : undefined}
        className={styles.input}
        value={label}
        placeholder={DEFAULT_SHELF_LABEL}
        maxLength={MAX_SHELF_LABEL_LENGTH}
        onChange={(event) => {
          setLabel(event.target.value);
          if (error) setError('');
        }}
        disabled={saving}
      />
    </label>
  );

  return (
    <Modal
      isOpen
      onClose={close}
      title={review ? 'Confirm move to shelf' : titles[kind]}
      titleAddon={kind === 'create' && !review ? <ShelfInfoTooltip /> : undefined}
      size={wantsPicker && !review ? 'xl' : 'sm'}
      initialFocusRef={wantsMetadata && !review ? nameRef : undefined}
    >
      {missing ? (
        <div className={styles.content}>
          <p>This shelf is no longer available.</p>
        </div>
      ) : review ? (
        <div className={styles.content}>
          <p>
            Move {review.moves.size} {review.moves.size === 1 ? 'book' : 'books'} out of {review.names.join(', ')}
            {' '}and into {target?.name ?? (name.trim() || defaultName)}? Their reading data and Series memberships are preserved.
          </p>
          {error && <p className={styles.error} role="alert">{error}</p>}
          <div className={styles.actions}>
            <Button onClick={() => { setReview(null); setError(''); }} disabled={saving}>Back</Button>
            <Button variant="primary" loading={saving} onClick={() => void persist(picked, review.moves)}>
              {kind === 'create' ? 'Create shelf and move books' : 'Move books'}
            </Button>
          </div>
        </div>
      ) : wantsPicker ? (
        <div className={styles.pickerLayout}>
          {(wantsMetadata || error) && (
            <div className={styles.fieldsSection}>
              {wantsMetadata && nameField}
              {wantsMetadata && labelField}
              {error && <p className={styles.error} role="alert">{error}</p>}
            </div>
          )}
          <BookPicker
            privateMode={privateMode}
            books={pickerBooks}
            selectedIds={picked}
            initialLayout={layout}
            requireSelection={kind === 'add'}
            onApply={submit}
            onCancel={close}
            itemLabels={shelfLabels}
            applyLabel={kind === 'create' ? 'Create shelf' : 'Add selected books'}
            autoFocusSearch={!wantsMetadata}
            saving={saving}
          />
        </div>
      ) : kind === 'details' ? (
        <div className={styles.content}>
          <h3 dir="auto">{shelf?.name}</h3>
          <p className={styles.detailLabel} dir="auto">{getShelfLabel(shelf)}</p>
          <p>{count} {count === 1 ? 'book' : 'books'}</p>
        </div>
      ) : (
        <form className={styles.content} onSubmit={submitForm} autoComplete={privateMode ? 'off' : undefined} spellCheck={privateMode ? false : undefined}>
          {kind === 'edit' && nameField}
          {kind === 'edit' && labelField}
          {kind === 'move' && (shelves.length ? (
            <label className={styles.field}>Destination shelf
              <select className={styles.input} value={destination} onChange={(event) => setDestination(event.target.value)} disabled={saving}>
                <option value="">Choose a shelf</option>
                {destinations.map(({ id, name: optionName }) => <option key={id} value={id}>{optionName}</option>)}
              </select>
            </label>
          ) : <p>Create a shelf before moving books.</p>)}
          {kind === 'dissolve' && <p>Dissolve “{shelf?.name}”? Its {count} {count === 1 ? 'book will' : 'books will'} return to the library root. Files and reading data are preserved.</p>}
          {kind === 'remove' && <p>Return the selected {picked.length === 1 ? 'book' : 'books'} to the library root? Files and reading data are preserved.</p>}
          {error && <p className={styles.error} role="alert">{error}</p>}
          <div className={styles.actions}>
            <Button type="button" onClick={close} disabled={saving}>Cancel</Button>
            <Button type="submit" variant="primary" loading={saving} disabled={kind === 'move' && !target}>
              {kind === 'edit' ? 'Save changes' : kind === 'move' ? 'Move books' : titles[kind]}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
