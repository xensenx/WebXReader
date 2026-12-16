import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_LIBRARY_FILTERS, filterLibraryBooks } from '../../features/library/library-filters';
import type { LibraryBook } from '../../hooks/useBooks';
import type { LibraryLayout } from '../../types/book';
import { BookCard } from '../library/BookCard';
import { BookList } from '../library/BookList';
import { LibraryLayoutControls } from '../library/LibraryLayoutControls';
import { Button } from './Button';
import { SearchInput } from './SearchInput';
import styles from './BookPicker.module.css';

const pickerFilters = { ...DEFAULT_LIBRARY_FILTERS, archive: 'all' } as const;

export interface BookPickerProps {
  books: readonly LibraryBook[];
  selectedIds: readonly string[];
  initialLayout: LibraryLayout;
  requireSelection: boolean;
  onApply: (ids: string[]) => void;
  onCancel: () => void;
  getBadgeLabel?: (book: LibraryBook) => string | undefined;
  itemLabels?: ReadonlyMap<string, string>;
  applyLabel?: string;
  onSecondaryApply?: (ids: string[]) => void;
  secondaryApplyLabel?: string;
  privateMode?: boolean;
  autoFocusSearch?: boolean;
  saving?: boolean;
}

export function BookPicker({
  books,
  selectedIds,
  initialLayout,
  requireSelection,
  onApply,
  onCancel,
  getBadgeLabel,
  itemLabels,
  applyLabel = 'Use selected books',
  onSecondaryApply,
  secondaryApplyLabel,
  privateMode,
  autoFocusSearch = true,
  saving = false,
}: BookPickerProps) {
  const [layout, setLayout] = useState(initialLayout);
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState(() => [...selectedIds]);
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const positions = useMemo(() => new Map(selection.map((id, index) => [id, index + 1])), [selection]);
  const visibleBooks = useMemo(() => filterLibraryBooks(books, pickerFilters, query), [books, query]);

  useLayoutEffect(() => {
    if (autoFocusSearch) searchRef.current?.focus();
  }, [autoFocusSearch]);

  function toggleBook(id: string) {
    if (saving) return;
    setSelection((current) => current.includes(id) ? current.filter((bookId) => bookId !== id) : [...current, id]);
  }

  const Item = layout === 'grid' ? BookCard : BookList;
  return (
    <div className={styles.panel}>
      <div className={styles.toolbar}>
        <SearchInput
          inputRef={searchRef}
          privateMode={privateMode}
          value={query}
          placeholder="Search title or filename"
          onChange={(value) => {
            setQuery(value);
            if (scrollRef.current) scrollRef.current.scrollTop = 0;
          }}
        />
        <LibraryLayoutControls layout={layout} onLayoutChange={setLayout} label="Book picker layout" />
      </div>
      <div className={styles.scroll} ref={scrollRef}>
        {visibleBooks.length ? (
          <div className={layout === 'grid' ? styles.grid : styles.list} role="group" aria-label="Available books">
            {visibleBooks.map((book) => {
              const position = positions.get(book.id);
              return (
                <Item
                  key={book.id}
                  book={book}
                  progress={book.readingProgress}
                  onOpen={toggleBook}
                  volumeLabel={getBadgeLabel?.(book)}
                  selectionMode
                  selectionDisabled={saving}
                  selected={position !== undefined}
                  selectionIndex={position}
                  showSourceDetails
                  shelfLabel={itemLabels?.get(book.id)}
                  onToggleSelection={toggleBook}
                />
              );
            })}
          </div>
        ) : <p className={styles.empty}>{query.trim() ? 'No matching books.' : 'No books available to select.'}</p>}
      </div>
      <div className={styles.footer}>
        <span className={styles.count} role="status">{selection.length} selected</span>
        <Button type="button" onClick={onCancel} disabled={saving}>Cancel</Button>
        {onSecondaryApply && (
          <Button type="button" disabled={saving || (requireSelection && !selection.length)}
            onClick={() => onSecondaryApply(selection)}>{secondaryApplyLabel}</Button>
        )}
        <Button
          type="button"
          variant="primary"
          disabled={requireSelection && selection.length === 0}
          loading={saving}
          onClick={() => onApply(selection)}
        >
          {applyLabel}
        </Button>
      </div>
    </div>
  );
}
