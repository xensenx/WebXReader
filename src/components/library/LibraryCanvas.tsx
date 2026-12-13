import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type RefObject } from 'react';
import { useLocation } from 'react-router-dom';
import { ArrowDownUp, CheckSquare, Columns3, FolderPlus, LayoutGrid, List, ListChecks, Pencil, Plus, SlidersHorizontal, Upload } from 'lucide-react';
import { LIBRARY_GRID_COLUMN_OPTIONS, type Book, type LibraryGridColumns, type LibraryLayout, type SortDirection, type SortField } from '../../types/book';
import { getSortDirectionLabel, LIBRARY_SORT_OPTIONS } from '../../features/library/library-sort-options';
import type { ShelfEntriesById } from '../../features/library/shelf-entries';
import { ContextMenu } from '../common/ContextMenu';
import { hasNativeContextMenu, hasOpenPopup, type MenuEntry } from '../common/menu-items';
import type { BookMenuActions } from './book-item-props';
import { getBookMenuItems } from './book-menu-items';
import { getShelfMenuItems, type ShelfMenuActions } from './shelf-menu-items';
import { useLibraryMarquee } from './useLibraryMarquee';
import styles from './LibraryView.module.css';

interface LibraryCanvasProps extends Pick<ComponentPropsWithoutRef<'div'>, 'className' | 'children'> {
  pointerHandlers: Pick<ComponentPropsWithoutRef<'div'>, 'onPointerMove' | 'onPointerUp' | 'onPointerCancel' | 'onContextMenu'>;
  isDragActive: () => boolean;
  displayedOrder: readonly { id: string }[];
  cancelMarqueeRef: RefObject<(() => void) | null>;
  bookItemsRef: RefObject<HTMLDivElement | null>;
  books: readonly Book[];
  bookActions: BookMenuActions;
  shelfEntries: ShelfEntriesById;
  shelfActions: ShelfMenuActions;
  shelfId?: string;
  onCreateShelf: () => void;
  layout: LibraryLayout;
  gridColumns: LibraryGridColumns;
  sortField: SortField;
  sortDirection: SortDirection;
  onLayoutChange: (layout: LibraryLayout) => void;
  onGridColumnsChange: (columns: LibraryGridColumns) => void;
  onSortFieldChange: (field: SortField) => void;
  onToggleSortDirection: () => void;
  onSelectBooks: () => void;
  onSelectAll: () => void;
  onDeselectAll: () => void;
  allSelected: boolean;
  selectedIds: ReadonlySet<string>;
  onSelectionChange: (ids: Set<string>) => void;
  onModifiedBookClick: (id: string, range: boolean, additive: boolean) => void;
  onClearSelection: () => void;
  onExitSelection: () => void;
  onMarqueeSelect: () => void;
  onMarqueeActivityChange: (active: boolean) => void;
  openImport: () => void;
  openTools: () => void;
}

interface Invocation {
  id: number;
  locationKey: string;
  layout: LibraryLayout;
  origin: HTMLElement;
  invokedByKeyboard: boolean;
  point: { x: number; y: number };
}

function libraryMenuItems(props: LibraryCanvasProps): MenuEntry[] {
  const { layout, gridColumns, sortField, sortDirection, books } = props;
  return [
    ...(props.shelfId ? [
      { label: 'Add books', icon: <FolderPlus size={14} />, action: () => props.shelfActions.onAddBooks(props.shelfId!) },
      { label: 'Edit shelf', icon: <Pencil size={14} />, action: () => props.shelfActions.onEdit(props.shelfId!) },
    ] : [{ label: 'Create new shelf', icon: <Plus size={14} />, action: props.onCreateShelf }]),
    { separator: true },
    {
      label: 'View', icon: <LayoutGrid size={14} />,
      submenu: [
        { label: 'Grid', icon: <LayoutGrid size={14} />, checked: layout === 'grid', action: () => props.onLayoutChange('grid') },
        { label: 'List', icon: <List size={14} />, checked: layout === 'list', action: () => props.onLayoutChange('list') },
      ],
    },
    {
      label: 'Books per row', icon: <Columns3 size={14} />, disabled: layout === 'list',
      submenu: LIBRARY_GRID_COLUMN_OPTIONS.map(({ value, label }) => ({
        label, checked: gridColumns === value, action: () => props.onGridColumnsChange(value),
      })),
    },
    {
      label: 'Sort by', icon: <ArrowDownUp size={14} />,
      submenu: [
        ...LIBRARY_SORT_OPTIONS.map(({ value, label }) => ({
          label, checked: sortField === value, action: () => props.onSortFieldChange(value),
        })),
        { separator: true },
        { label: getSortDirectionLabel(sortField, sortDirection), icon: <ArrowDownUp size={14} />, action: props.onToggleSortDirection },
      ],
    },
    { separator: true },
    { label: 'Select books', icon: <CheckSquare size={14} />, disabled: !books.length, action: props.onSelectBooks },
    {
      label: props.allSelected ? 'Deselect all' : 'Select all',
      icon: <ListChecks size={14} />,
      disabled: !books.length,
      action: props.allSelected ? props.onDeselectAll : props.onSelectAll,
    },
    { separator: true },
    { label: 'Import books', icon: <Upload size={14} />, action: props.openImport },
    { label: 'Library tools', icon: <SlidersHorizontal size={14} />, action: props.openTools },
  ];
}

export function LibraryCanvas(props: LibraryCanvasProps) {
  const { className, children, pointerHandlers, books, bookActions, selectedIds, onClearSelection } = props;
  const { key: locationKey } = useLocation();
  const [invocation, setInvocation] = useState<Invocation | null>(null);
  const invocationId = useRef(0);
  const closeMenu = useCallback(() => setInvocation(null), []);
  const bookId = invocation?.origin.dataset.bookId;
  const book = bookId ? books.find(({ id }) => id === bookId) : undefined;
  const shelfId = invocation?.origin.dataset.shelfId;
  const shelf = shelfId ? props.shelfEntries.get(shelfId)?.shelf : undefined;
  const marquee = useLibraryMarquee({
    bookItemsRef: props.bookItemsRef, selectedIds, onChange: props.onSelectionChange,
    onSelect: props.onMarqueeSelect, onActivityChange: props.onMarqueeActivityChange,
  });
  const { cancel: cancelMarquee, isRunning: marqueeIsRunning } = marquee;

  const { cancelMarqueeRef } = props;
  useLayoutEffect(() => {
    cancelMarqueeRef.current = () => cancelMarquee(false);
    return () => { cancelMarqueeRef.current = null; };
  }, [cancelMarquee, cancelMarqueeRef]);

  useLayoutEffect(() => { cancelMarquee(); }, [props.displayedOrder, props.layout, props.gridColumns, locationKey, cancelMarquee]);

  const hasSelection = selectedIds.size > 0;
  useEffect(() => {
    function isSelectionEscape(event: KeyboardEvent) {
      return event.key === 'Escape' && !event.defaultPrevented && !event.repeat && !event.isComposing;
    }

    function cancelGestureOnEscape(event: KeyboardEvent) {
      if (!isSelectionEscape(event) || !marqueeIsRunning() || hasOpenPopup()) return;
      cancelMarquee();
      event.preventDefault();
      event.stopPropagation();
    }

    function handleEscape(event: KeyboardEvent) {
      if (!hasSelection || !isSelectionEscape(event) ||
          hasOpenPopup()) return;
      onClearSelection();
      event.preventDefault();
    }
    // The previous focus can still be in Library tools while the pointer is captured by the canvas.
    window.addEventListener('keydown', cancelGestureOnEscape, true);
    window.addEventListener('keydown', handleEscape);
    return () => {
      window.removeEventListener('keydown', cancelGestureOnEscape, true);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [cancelMarquee, marqueeIsRunning, hasSelection, onClearSelection]);

  if (invocation && (invocation.locationKey !== locationKey || invocation.layout !== props.layout || (bookId && !book) || (shelfId && !shelf))) {
    setInvocation(null);
  }

  function showMenu(origin: HTMLElement, x: number, y: number, invokedByKeyboard: boolean) {
    setInvocation({ id: ++invocationId.current, locationKey, layout: props.layout, origin, invokedByKeyboard, point: { x, y } });
  }

  return (
    <div
      className={className}
      {...pointerHandlers}
      onPointerDown={marquee.onPointerDown}
      onClickCapture={(event) => {
        if (marquee.suppressClick(event)) return;
        if (marquee.isEmptyClick(event)) {
          props.onExitSelection();
          return;
        }
        const additive = event.ctrlKey || event.metaKey;
        const target = event.target;
        if ((!additive && !event.shiftKey) || !(target instanceof Element) ||
            !event.currentTarget.contains(target) || hasNativeContextMenu(target) || target.closest('[role="menu"]')) return;
        const id = target.closest<HTMLElement>('[data-book-id]')?.dataset.bookId;
        if (!id || !props.bookItemsRef.current?.contains(target)) return;
        event.preventDefault();
        event.stopPropagation();
        props.onModifiedBookClick(id, event.shiftKey, additive);
      }}
      onDragStart={(event) => { if (marquee.isRunning()) event.preventDefault(); }}
      onContextMenu={(event) => {
        const canvas = event.currentTarget;
        const target = event.target;
        if (!(target instanceof Element) || !canvas.contains(target) || hasNativeContextMenu(target)) return;
        const main = canvas.querySelector<HTMLElement>(':scope > main');
        if (!main || (target !== canvas && !main.contains(target))) return;
        const card = target.closest<HTMLElement>('[data-book-id], [data-shelf-id]');
        if (!card && target.closest('h1, h2, h3, h4, p')) return;
        if (marquee.isRunning()) { event.preventDefault(); return; }
        pointerHandlers.onContextMenu?.(event);
        if (event.defaultPrevented) return;
        if ('pointerType' in event.nativeEvent && event.nativeEvent.pointerType === 'touch') {
          if (card) event.preventDefault();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        showMenu(card ?? main, event.clientX, event.clientY, false);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
        const target = event.target;
        if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target) ||
          !target.matches('main[aria-label="Library"], [data-book-id], [data-shelf-id]') || hasNativeContextMenu(target)) return;
        event.preventDefault();
        event.stopPropagation();
        if (marquee.isRunning() || props.isDragActive()) return;
        const rect = target.getBoundingClientRect();
        showMenu(target, rect.left + 8, Math.min(rect.bottom, Math.max(0, rect.top) + 24), true);
      }}
    >
      {children}
      <div className={styles.marquee} ref={marquee.rectangleRef} aria-hidden="true" />
      {invocation?.locationKey === locationKey && (!bookId || book) && (!shelfId || shelf) && (
        <ContextMenu
          key={invocation.id}
          label={book ? `Actions for ${book.title}` : shelf ? `Actions for shelf ${shelf.name}` : 'Library context menu'}
          entries={book ? getBookMenuItems(book, bookActions) : shelf ? getShelfMenuItems(shelf, props.shelfActions) : libraryMenuItems(props)}
          point={invocation.point}
          origin={invocation.origin}
          invokedByKeyboard={invocation.invokedByKeyboard}
          onDismiss={closeMenu}
        />
      )}
    </div>
  );
}
