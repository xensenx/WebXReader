/**
 * LibraryView component: the primary home screen of WebXReader.
 */

import {
  useCallback,
  useState,
  useMemo,
  useEffect,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type PointerEvent,
} from 'react';
import { ordinaryLibraryOperations, ordinaryLibraryViewState, type PrivateLibraryEnvironment } from '../../features/library/library-environment';
import { countLibraryFilters, DEFAULT_LIBRARY_FILTERS, filterLibraryBooks, type LibraryFilters } from '../../features/library/library-filters';
import { getLibrarySortField } from '../../features/library/library-sort-options';
import { displayedBookRange, sameSelection } from '../../features/library/library-selection';
import {
  groupRootOrder,
  indexShelves,
  mergeLibraryOrder,
  removeFromRootOrder,
  sortLibraryEntries,
  type LibraryEntry,
} from '../../features/library/shelf-entries';
import { bookEntryId, getShelfPath } from '../../features/library/shelf-path';
import { useNavigate, useOutletContext } from 'react-router-dom';
import type { WorkspaceContext } from '../../app/workspace-context';
import {
  BookOpen,
  BookX,
  FolderOpen,
  SearchX,
} from 'lucide-react';
import { useSettingsContext } from '../../app/providers/SettingsContext';
import { normalizeLibraryName } from '../../features/library/library-name';
import type { LibraryBook } from '../../hooks/useBooks';
import { downloadOriginalBook } from '../../features/export/backup-service';
import type {
  Book,
  BookShelf,
  SortField,
} from '../../types/book';

import { BookCard } from './BookCard';
import { BookList } from './BookList';
import { LibraryCanvas } from './LibraryCanvas';
import { LibraryToolsPanel } from './LibraryToolsPanel';
import { BookDetailsDialog } from './BookDetailsDialog';
import { ConfirmDialog } from '../common/ConfirmDialog';
import { EmptyState } from '../common/EmptyState';
import { useFilterCategoryExpansion } from '../common/useFilterCategoryExpansion';
import { AddToSeriesDialog } from '../series/AddToSeriesDialog';
import { ShelfBreadcrumb } from './ShelfBreadcrumb';
import { ShelfCard, ShelfCover } from './ShelfCard';
import { ShelfDialog, type ShelfDialogRequest } from './ShelfDialog';
import type { ShelfMenuActions } from './shelf-menu-items';

import { BookReorderPreview, ReorderCoverPreview } from './BookReorderPreview';
import { DEFAULT_DRAG_THRESHOLDS } from './drag-thresholds';
import { useBookReorder } from './useBookReorder';
import styles from './LibraryView.module.css';

export function LibraryView({ onReady, shelfId, privateEnvironment, extraContent }: { onReady?: () => void; shelfId?: string; privateEnvironment?: PrivateLibraryEnvironment; extraContent?: React.ReactNode }) {
  const navigate = useNavigate();
  const workspace = useOutletContext<WorkspaceContext>();
  const {
    library,
    shelves,
    shelvesLoading,
    shelvesError,
    refreshShelves,
    librarySearch: searchQuery,
    setLibrarySearch,
    openImport,
  } = privateEnvironment ?? workspace;
  const {
    openTools,
    setToolsActiveFilters,
    setToolsHasSelectedBooks,
  } = workspace;
  const operations = privateEnvironment?.operations ?? ordinaryLibraryOperations;
  const { addBookToShelfFromRoot, groupBooksIntoShelf, patchBook, removeBooksFromShelfIfPresent,
    reorderShelf, revertCreatedShelf, sortShelf, updateBookAndCover } = operations;
  const { getLibraryViewState, saveLibraryViewState, updateLibraryScroll } = privateEnvironment?.viewState ?? ordinaryLibraryViewState;
  const { books, refreshBooks, removeBook, removeBooks, toggleFavorite, updateReadingStatus, toggleArchive } = library;
  const loading = library.loading || shelvesLoading;
  const isPrivateLibrary = !!privateEnvironment;
  const mainRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (isPrivateLibrary && !loading && document.activeElement === document.body) mainRef.current?.focus({ preventScroll: true });
  }, [isPrivateLibrary, loading]);
  const shelfIndex = useMemo(() => indexShelves(books, shelves), [books, shelves]);
  const shelf = shelfId ? shelfIndex.byId.get(shelfId)?.shelf : undefined;
  const ordinarySettings = useSettingsContext();
  const { settings, updateSettings } = privateEnvironment ?? ordinarySettings;

  useEffect(() => {
    if (loading || !onReady) return;

    // Let the browser paint the loaded library before opening Welcome over it.
    let nextFrame: number;
    const frame = requestAnimationFrame(() => {
      nextFrame = requestAnimationFrame(onReady);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (nextFrame !== undefined) cancelAnimationFrame(nextFrame);
    };
  }, [loading, onReady]);

  const applySettings = (partial: Parameters<typeof updateSettings>[0]) => {
    // The settings hook already logs persistence failures.
    void updateSettings(partial).catch(() => {});
  };

  // Synchronously load saved library state (survives reader visits, format switches & page refreshes)
  const [initialView] = useState(() => getLibraryViewState(shelfId));
  const isRestoredRef = useRef(false);
  const isNavigatingRef = useRef(false);
  const scrollRafRef = useRef<number | null>(null);
  const marqueeActiveRef = useRef(false);
  const deferredScrollRef = useRef(false);

  // Search, filter, and sort state
  const [filters, setFilters] = useState(initialView.filters);
  const activeFilterCount = countLibraryFilters(filters);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedBookIds, setSelectedBookIds] = useState<Set<string>>(() => new Set());
  const selectionAnchorRef = useRef<string | null>(null);

  useEffect(() => {
    setToolsActiveFilters(activeFilterCount > 0);
    return () => setToolsActiveFilters(false);
  }, [activeFilterCount, setToolsActiveFilters]);

  // Dialog states
  const [detailsBook, setDetailsBook] = useState<Book | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Book | null>(null);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [seriesBookIds, setSeriesBookIds] = useState<string[] | null>(null);
  const [seriesNotice, setSeriesNotice] = useState('');
  const [shelfDialog, setShelfDialog] = useState<ShelfDialogRequest | null>(null);
  const shelfDialogReturnFocus = useRef<HTMLElement | null>(null);
  const [shelfError, setShelfError] = useState('');
  const [groupingRecovery, setGroupingRecovery] = useState<{ retry: () => Promise<'reverted' | 'absent' | 'changed'> } | null>(null);
  const [recoveringGrouping, setRecoveringGrouping] = useState(false);
  const cancelMarqueeRef = useRef<(() => void) | null>(null);
  const openShelfDialog = useCallback((request: ShelfDialogRequest) => {
    shelfDialogReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setShelfDialog(request);
  }, []);

  useLayoutEffect(() => {
    if (!shelfDialog && shelfDialogReturnFocus.current) {
      shelfDialogReturnFocus.current.focus({ preventScroll: true });
      shelfDialogReturnFocus.current = null;
    }
  }, [shelfDialog]);

  const sortField = getLibrarySortField(shelf?.sortField ?? settings.librarySortField);
  const sortDirection = shelf?.sortDirection ?? settings.librarySortDirection;
  const updateShelfOrder = async (update: Promise<void>) => {
    try {
      setShelfError('');
      await update;
      await refreshShelves();
    } catch (error) {
      setShelfError(error instanceof Error ? error.message : 'Could not update shelf ordering.');
    }
  };
  const handleSortFieldChange = (field: SortField) => {
    if (shelf) void updateShelfOrder(sortShelf(shelf.id, field, sortDirection));
    else applySettings({ librarySortField: field });
  };
  const toggleSortDirection = () => {
    const direction = sortDirection === 'asc' ? 'desc' : 'asc';
    if (shelf) void updateShelfOrder(sortShelf(shelf.id, sortField, direction));
    else applySettings({ librarySortDirection: direction });
  };
  const customOrder = useMemo(() => shelf
    ? shelf.bookIds.map(bookEntryId)
    : settings.customLibraryOrder ?? (settings.customBookOrder ?? []).map(bookEntryId),
  [shelf, settings.customLibraryOrder, settings.customBookOrder]);

  // Layout & density preferences
  const libraryName = normalizeLibraryName(settings.libraryName);
  const layout = settings.libraryLayout || 'grid';
  const gridColumns = settings.libraryGridColumns ?? 4;
  const handleLayoutChange = (newLayout: 'grid' | 'list') => {
    applySettings({ libraryLayout: newLayout });
  };

  const scopedBooks = useMemo(() => shelfId ? books.filter(({ id }) => shelfIndex.byBook.get(id)?.id === shelfId) : books,
    [books, shelfId, shelfIndex.byBook]);
  const showRootShelves = !shelfId && !activeFilterCount && !searchQuery.trim();
  const matchingBooks = useMemo(() => filterLibraryBooks(scopedBooks, filters, searchQuery), [scopedBooks, filters, searchQuery]);
  const filteredBooks = useMemo(() => {
    if (!showRootShelves) return matchingBooks;
    return shelvesError ? [] : matchingBooks.filter(({ id }) => !shelfIndex.byBook.has(id));
  }, [matchingBooks, showRootShelves, shelfIndex.byBook, shelvesError]);
  const entries = useMemo(() => {
    const items: LibraryEntry<LibraryBook>[] = filteredBooks.map((book) => ({ id: bookEntryId(book.id), kind: 'book', book }));
    if (showRootShelves && !shelvesError) for (const entry of shelfIndex.byId.values()) items.push(entry);
    return sortLibraryEntries(items, sortField, sortDirection, customOrder);
  }, [filteredBooks, showRootShelves, shelvesError, shelfIndex.byId, sortField, sortDirection, customOrder]);

  const groupingInFlightRef = useRef(false);
  const canGroupEntries = useCallback((sourceEntryId: string, targetEntryId: string) => {
    if (!showRootShelves || shelvesError || groupingRecovery || groupingInFlightRef.current) return false;
    if (!sourceEntryId.startsWith('book:') || sourceEntryId === targetEntryId) return false;
    const sourceBookId = sourceEntryId.slice('book:'.length);
    if (!shelfIndex.booksById.has(sourceBookId) || shelfIndex.byBook.has(sourceBookId)) return false;
    if (targetEntryId.startsWith('shelf:')) {
      return shelfIndex.byId.has(targetEntryId.slice('shelf:'.length));
    }
    if (targetEntryId.startsWith('book:')) {
      const targetBookId = targetEntryId.slice('book:'.length);
      return shelfIndex.booksById.has(targetBookId) && !shelfIndex.byBook.has(targetBookId);
    }
    return false;
  }, [showRootShelves, shelvesError, shelfIndex, groupingRecovery]);

  const handleGroupEntries = useCallback(async (sourceEntryId: string, targetEntryId: string) => {
    if (!canGroupEntries(sourceEntryId, targetEntryId)) return;
    groupingInFlightRef.current = true;
    setShelfError('');
    const sourceBookId = sourceEntryId.slice('book:'.length);
    const previousLibraryOrder = settings.customLibraryOrder;
    const previousBookOrder = settings.customBookOrder;
    const visibleIds = entries.map((entry) => entry.id);
    const canonicalVisible = sortDirection === 'desc' ? [...visibleIds].reverse() : visibleIds;
    let createdShelf: BookShelf | null = null;
    let addedShelfId: string | null = null;
    let wroteOrder = false;
    try {
      if (targetEntryId.startsWith('shelf:')) {
        const targetShelfId = targetEntryId.slice('shelf:'.length);
        await addBookToShelfFromRoot(targetShelfId, sourceBookId);
        addedShelfId = targetShelfId;
        if (previousLibraryOrder !== undefined || previousBookOrder !== undefined) {
          const nextOrder = removeFromRootOrder(customOrder, sourceEntryId);
          wroteOrder = true;
          await updateSettings({
            customLibraryOrder: nextOrder,
            customBookOrder: nextOrder.filter((id) => id.startsWith('book:')).map((id) => id.slice('book:'.length)),
          });
        }
      } else {
        const targetBookId = targetEntryId.slice('book:'.length);
        const created = await groupBooksIntoShelf(targetBookId, sourceBookId);
        createdShelf = created;
        const nextOrder = groupRootOrder(customOrder, canonicalVisible, sortField, targetEntryId, sourceEntryId, created.id);
        wroteOrder = true;
        await updateSettings({
          customLibraryOrder: nextOrder,
          customBookOrder: nextOrder.filter((id) => id.startsWith('book:')).map((id) => id.slice('book:'.length)),
        });
      }
      await refreshShelves();
    } catch (error) {
      const shelfToRevert = createdShelf;
      const targetShelfId = addedShelfId;
      const rollback = shelfToRevert
        ? { retry: () => revertCreatedShelf(shelfToRevert) }
        : targetShelfId
          ? { retry: () => removeBooksFromShelfIfPresent(targetShelfId, [sourceBookId]) }
          : null;
      if (rollback) {
        try {
          await rollback.retry();
        } catch {
          setGroupingRecovery(rollback);
        }
      }
      if (wroteOrder) {
        await updateSettings({
          customLibraryOrder: previousLibraryOrder,
          customBookOrder: previousBookOrder,
        }).catch(() => {});
      }
      await refreshShelves().catch(() => {});
      setShelfError(error instanceof Error ? error.message : 'Could not update shelf.');
    } finally {
      groupingInFlightRef.current = false;
    }
  }, [canGroupEntries, customOrder, entries, refreshShelves, settings.customBookOrder, settings.customLibraryOrder, sortDirection, sortField, updateSettings, addBookToShelfFromRoot, groupBooksIntoShelf, removeBooksFromShelfIfPresent, revertCreatedShelf]);

  const retryGroupingRecovery = async () => {
    if (!groupingRecovery || groupingInFlightRef.current) return;
    groupingInFlightRef.current = true;
    setRecoveringGrouping(true);
    try {
      const outcome = await groupingRecovery.retry();
      setGroupingRecovery(null);
      if (outcome === 'changed') setShelfError('This shelf was changed after grouping and was kept.');
    } catch {
      // Keep recovery available until the shelf write succeeds.
    } finally {
      await refreshShelves().catch(() => {});
      groupingInFlightRef.current = false;
      setRecoveringGrouping(false);
    }
  };

  const reorder = useBookReorder({
    books: entries, layout, enabled: !selectionMode,
    canGroup: canGroupEntries,
    onGroup: (sourceId, targetId) => { void handleGroupEntries(sourceId, targetId); },
    onCommit: (order) => {
      if (!shelf && groupingInFlightRef.current) return;
      const canonical = sortDirection === 'desc' ? [...order].reverse() : order;
      if (shelf) {
        void updateShelfOrder(reorderShelf(shelf.id, canonical.map((id) => id.slice('book:'.length))));
      } else {
        const nextOrder = mergeLibraryOrder(customOrder, canonical);
        applySettings({ librarySortField: 'custom', customLibraryOrder: nextOrder,
          customBookOrder: nextOrder.filter((id) => id.startsWith('book:')).map((id) => id.slice('book:'.length)) });
      }
    },
  });

  const handleReorderPointerDown = reorder.handleBookPointerDown;
  const handleBookPointerDown = useCallback((event: PointerEvent<HTMLDivElement>, id: string) => {
    if (!event.shiftKey && !event.ctrlKey && !event.metaKey) handleReorderPointerDown(id, event);
  }, [handleReorderPointerDown]);

  // The Series action appends volumes in the order the books were selected.
  const selectedBooks = useMemo(() => {
    const selected: LibraryBook[] = [];
    for (const id of selectedBookIds) {
      const book = shelfIndex.booksById.get(id);
      if (book && (!shelfId || shelfIndex.byBook.get(id)?.id === shelfId)) selected.push(book);
    }
    return selected;
  }, [selectedBookIds, shelfId, shelfIndex]);
  const hasSelectedBooks = selectionMode && selectedBooks.length > 0;
  useEffect(() => {
    setToolsHasSelectedBooks(hasSelectedBooks);
    return () => setToolsHasSelectedBooks(false);
  }, [hasSelectedBooks, setToolsHasSelectedBooks]);
  const allVisibleBooksSelected = filteredBooks.length > 0 &&
    filteredBooks.every((book) => selectedBookIds.has(book.id));
  const hasFilterTags = useMemo(
    () => filters.tags.length > 0 || scopedBooks.some((book) => (book.userTags?.length ?? 0) > 0),
    [scopedBooks, filters.tags.length]
  );
  const filterCategoryKeys = useMemo(
    () => [
      'collection',
      'status',
      'favorites',
      'formats',
      'initial',
      ...(hasFilterTags ? ['tags'] : []),
      'author',
      'language',
      'publisher',
      'rating',
    ],
    [hasFilterTags]
  );
  const filterExpansion = useFilterCategoryExpansion(filterCategoryKeys);

  const clearSelection = useCallback(() => {
    selectionAnchorRef.current = null;
    setSelectedBookIds((previous) => previous.size ? new Set() : previous);
  }, []);

  const exitSelectionMode = () => {
    cancelMarqueeRef.current?.();
    setSelectionMode(false);
    clearSelection();
  };

  const toggleSelectionMode = () => {
    if (selectionMode) exitSelectionMode();
    else setSelectionMode(true);
  };

  const toggleBookSelection = useCallback((id: string) => {
    selectionAnchorRef.current = id;
    setSelectedBookIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleModifiedBookClick = (id: string, range: boolean, additive: boolean) => {
    setSelectionMode(true);
    if (!range) {
      toggleBookSelection(id);
      return;
    }
    const anchor = selectionAnchorRef.current;
    const rangeIds = displayedBookRange(reorder.orderedBooks.flatMap((entry) => entry.kind === 'book' ? [entry.book] : []), anchor, id);
    if (!rangeIds.length) return;
    if (!anchor || !rangeIds.includes(anchor)) selectionAnchorRef.current = id;
    setSelectedBookIds((previous) => {
      const next = new Set(additive ? previous : undefined);
      rangeIds.forEach((bookId) => next.add(bookId));
      return sameSelection(previous, next) ? previous : next;
    });
  };

  const selectVisibleBooks = (mode: 'toggle' | 'replace') => {
    if (mode === 'replace') selectionAnchorRef.current = null;
    setSelectedBookIds((previous) => {
      const next = mode === 'replace' ? new Set<string>() : new Set(previous);
      if (mode === 'toggle' && allVisibleBooksSelected) filteredBooks.forEach((book) => next.delete(book.id));
      else filteredBooks.forEach((book) => next.add(book.id));
      return next;
    });
  };

  const startSelection = () => {
    setSelectionMode(true);
    openTools();
  };

  const openSeriesPicker = useCallback((bookIds: string[]) => {
    setSeriesNotice('');
    setSeriesBookIds(bookIds);
  }, []);

  const updateSelectedBooks = async (
    changes: Partial<Pick<Book, 'archived' | 'readingStatus'>>,
    clearAfterUpdate = true,
  ) => {
    try {
      const updatedAt = Date.now();
      for (const book of selectedBooks) await patchBook(book.id, { ...changes, updatedAt });
      if (clearAfterUpdate) clearSelection();
      await refreshBooks();
    } catch (err) {
      if (privateEnvironment?.signal.aborted) return;
      await refreshBooks();
      alert(`Could not update selected books: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteSelected = async () => {
    try {
      await removeBooks(selectedBooks.map((book) => book.id));
      await refreshShelves();
      clearSelection();
    } catch (err) {
      if (privateEnvironment?.signal.aborted) return;
      alert(`Could not delete selected books: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // Prevent browser's premature scroll snapping on navigation
  useEffect(() => {
    if (typeof window !== 'undefined' && 'scrollRestoration' in window.history) {
      window.history.scrollRestoration = 'manual';
    }
  }, []);

  const recordLibraryScroll = useCallback(() => {
    if (isNavigatingRef.current || !isRestoredRef.current) return;
    if (marqueeActiveRef.current) {
      deferredScrollRef.current = true;
      return;
    }
    deferredScrollRef.current = false;
    updateLibraryScroll(Math.max(window.scrollY || 0, document.documentElement.scrollTop || 0, document.body.scrollTop || 0), shelfId);
  }, [shelfId, updateLibraryScroll]);

  const handleMarqueeActivityChange = (active: boolean) => {
    marqueeActiveRef.current = active;
    if (!active && deferredScrollRef.current) recordLibraryScroll();
  };

  // Track window scroll position after restoration has completed
  useEffect(() => {
    isNavigatingRef.current = false;

    const onScroll = () => {
      if (isNavigatingRef.current || !isRestoredRef.current) return;
      if (marqueeActiveRef.current) {
        deferredScrollRef.current = true;
        return;
      }
      if (scrollRafRef.current !== null) return;

      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        recordLibraryScroll();
      });
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      isNavigatingRef.current = true;
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      window.removeEventListener('scroll', onScroll);
    };
  }, [recordLibraryScroll]);

  // Restore scroll position when books are ready
  useLayoutEffect(() => {
    if (loading) return;
    if (isRestoredRef.current) return;

    const targetY = initialView.scrollY;
    const targetBookId = initialView.lastOpenedBookId;

    // If target position is at the top (scrollY <= 0), stay at the top and do not scroll down
    if (targetY <= 0) {
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
      isRestoredRef.current = true;
      if (targetBookId) {
        saveLibraryViewState({ lastOpenedBookId: null }, shelfId);
      }
      return;
    }

    let frameId: number | null = null;
    let attempts = 0;
    const maxAttempts = 15;

    const attemptRestore = () => {
      attempts++;
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);

      if (maxScroll >= targetY) {
        window.scrollTo({ top: targetY, behavior: 'instant' as ScrollBehavior });
        isRestoredRef.current = true;
        if (targetBookId) {
          saveLibraryViewState({ lastOpenedBookId: null }, shelfId);
        }
        return;
      }

      if (maxScroll > 0) {
        window.scrollTo({ top: Math.min(targetY, maxScroll), behavior: 'instant' as ScrollBehavior });
      }

      if (attempts < maxAttempts) {
        frameId = requestAnimationFrame(attemptRestore);
      } else {
        const targetCard = targetBookId && Array.from(
          reorder.bookItemsRef.current?.querySelectorAll<HTMLElement>('[data-book-id]') ?? [],
        ).find((card) => card.dataset.bookId === targetBookId);
        if (targetCard) {
          targetCard.scrollIntoView({ block: 'center', behavior: 'instant' });
        } else {
          window.scrollTo({ top: Math.min(targetY, maxScroll), behavior: 'instant' as ScrollBehavior });
        }
        isRestoredRef.current = true;
        if (targetBookId) {
          saveLibraryViewState({ lastOpenedBookId: null }, shelfId);
        }
      }
    };

    attemptRestore();

    return () => {
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
      }
    };
  }, [loading, entries.length, initialView, shelfId, reorder.bookItemsRef, saveLibraryViewState]);

  const handleFilterChange = (next: LibraryFilters) => {
    setFilters(next);
    saveLibraryViewState({ filters: next, scrollY: 0, lastOpenedBookId: null }, shelfId);
  };

  // Book action handlers
  const handleOpenBook = useCallback((id: string) => {
    isNavigatingRef.current = true;
    isRestoredRef.current = false;
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }

    if (privateEnvironment) privateEnvironment.openBook(id, reorder.orderedBooks.flatMap((entry) => entry.kind === 'book' ? [entry.book.id] : []));
    else workspace.openBook(id);
  }, [privateEnvironment, workspace, reorder.orderedBooks]);

  const handleSaveBookDetails = async (updated: Book) => {
    const storedBook = { ...updated } as Book & { readingProgress?: number };
    delete storedBook.readingProgress;
    await updateBookAndCover(storedBook, storedBook.coverImage);
    await refreshBooks();
  };

  const handleExportBook = useCallback(async (id: string) => {
    try {
      await downloadOriginalBook(id);
    } catch (err) {
      alert(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, []);

  const handleDeleteConfirm = async () => {
    if (deleteTarget) {
      await removeBook(deleteTarget.id);
      await refreshShelves();
      setDeleteTarget(null);
    }
  };

  const openShelf = useCallback((id: string) => {
    recordLibraryScroll();
    isNavigatingRef.current = true;
    if (privateEnvironment) privateEnvironment.openShelf(id);
    else navigate(getShelfPath(id));
  }, [navigate, recordLibraryScroll, privateEnvironment]);

  const shelfActions = useMemo<ShelfMenuActions>(() => ({
    onOpen: openShelf,
    onEdit: (id) => openShelfDialog({ kind: 'edit', shelfId: id }),
    onAddBooks: (id) => openShelfDialog({ kind: 'add', shelfId: id }),
    onDetails: (id) => openShelfDialog({ kind: 'details', shelfId: id }),
    onDissolve: (id) => openShelfDialog({ kind: 'dissolve', shelfId: id }),
  }), [openShelf, openShelfDialog]);

  const bookActions = useMemo(() => ({
    onAddToSeries: privateEnvironment ? undefined : (id: string) => openSeriesPicker([id]),
    onEdit: setDetailsBook,
    onToggleFavorite: toggleFavorite,
    onUpdateStatus: updateReadingStatus,
    onToggleArchive: toggleArchive,
    onExport: privateEnvironment ? undefined : handleExportBook,
    onDelete: setDeleteTarget,
    onMoveToShelf: (id: string) => openShelfDialog({ kind: 'move', bookIds: [id] }),
    onRemoveFromShelf: shelfId ? (id: string) => openShelfDialog({ kind: 'remove', shelfId, bookIds: [id] }) : undefined,
  }), [privateEnvironment, openSeriesPicker, toggleFavorite, updateReadingStatus, toggleArchive, handleExportBook, shelfId, openShelfDialog]);

  if (shelfId && !loading && !shelf) {
    return <main className={styles.main} aria-label="Library">
      <EmptyState icon={FolderOpen} title="Shelf unavailable"
        description="This shelf could not be found in your library."
        action={{ label: 'Back to Library', onClick: () => privateEnvironment ? privateEnvironment.openShelf() : navigate('/', { replace: true }) }} />
    </main>;
  }

  const grid = layout === 'grid';
  const BookItem = grid ? BookCard : BookList;
  const preview = reorder.dragPreview;

  return (
    <LibraryCanvas
      className={styles.container}
      pointerHandlers={reorder.pointerHandlers}
      isDragActive={reorder.isDragActive}
      displayedOrder={reorder.orderedBooks}
      cancelMarqueeRef={cancelMarqueeRef}
      bookItemsRef={reorder.bookItemsRef}
      books={loading ? [] : filteredBooks}
      bookActions={bookActions}
      shelfEntries={shelfIndex.byId}
      shelfActions={shelfActions}
      shelfId={shelfId}
      onCreateShelf={() => openShelfDialog({ kind: 'create', bookIds: [] })}
      layout={layout}
      gridColumns={gridColumns}
      sortField={sortField}
      sortDirection={sortDirection}
      onLayoutChange={handleLayoutChange}
      onGridColumnsChange={(columns) => applySettings({ libraryGridColumns: columns })}
      onSortFieldChange={handleSortFieldChange}
      onToggleSortDirection={toggleSortDirection}
      onSelectBooks={startSelection}
      onSelectAll={() => { selectVisibleBooks('replace'); startSelection(); }}
      onDeselectAll={exitSelectionMode}
      allSelected={!loading && allVisibleBooksSelected}
      selectedIds={selectedBookIds}
      onSelectionChange={setSelectedBookIds}
      onModifiedBookClick={handleModifiedBookClick}
      onClearSelection={clearSelection}
      onExitSelection={exitSelectionMode}
      onMarqueeSelect={() => { selectionAnchorRef.current = null; startSelection(); }}
      onMarqueeActivityChange={handleMarqueeActivityChange}
      openImport={openImport}
      openTools={openTools}
    >
      <LibraryToolsPanel
        filters={filters}
        books={scopedBooks}
        resultCount={matchingBooks.length}
        activeFilterCount={activeFilterCount}
        onFilterChange={handleFilterChange}
        sortField={sortField}
        onSortFieldChange={handleSortFieldChange}
        sortDirection={sortDirection}
        onToggleSortDirection={toggleSortDirection}
        layout={layout}
        onLayoutChange={handleLayoutChange}
        selectionMode={selectionMode}
        onToggleSelectionMode={toggleSelectionMode}
        selectedCount={selectedBooks.length}
        allVisibleSelected={allVisibleBooksSelected}
        hasVisibleBooks={filteredBooks.length > 0}
        allSelectedArchived={selectedBooks.length > 0 && selectedBooks.every((book) => book.archived)}
        canMarkCompleted={selectedBooks.some((book) => book.readingStatus !== 'completed')}
        canMarkUnread={selectedBooks.some((book) => book.readingStatus !== 'unread')}
        onToggleVisibleSelection={() => selectVisibleBooks('toggle')}
        onArchiveSelected={() => void updateSelectedBooks({ archived: !selectedBooks.every((book) => book.archived) })}
        onMarkCompleted={() => void updateSelectedBooks({ readingStatus: 'completed' }, false)}
        onMarkUnread={() => void updateSelectedBooks({ readingStatus: 'unread' }, false)}
        onAddSelectedToSeries={privateEnvironment ? undefined : () => openSeriesPicker(selectedBooks.map(({ id }) => id))}
        onCreateShelf={() => openShelfDialog({ kind: 'create', bookIds: selectedBooks.map(({ id }) => id) })}
        onMoveToShelf={() => openShelfDialog({ kind: 'move', bookIds: selectedBooks.map(({ id }) => id) })}
        onRemoveFromShelf={shelfId ? () => openShelfDialog({ kind: 'remove', shelfId, bookIds: selectedBooks.map(({ id }) => id) }) : undefined}
        onDeleteSelected={() => setBulkDeleteOpen(true)}
        onClearSelection={clearSelection}
        filterExpansion={filterExpansion}
      />
      <main
        ref={mainRef}
        className={styles.main}
        aria-label={privateEnvironment ? 'Private Library' : 'Library'}
        tabIndex={0}
        aria-keyshortcuts="Shift+F10 ContextMenu"
        onClick={(event) => {
          if (event.detail > 0 && document.activeElement === event.currentTarget) event.currentTarget.blur();
        }}
      >
        {shelf ? (
          <ShelfBreadcrumb shelfName={shelf.name} onNavigateRoot={recordLibraryScroll} privateRoot={privateEnvironment ? () => privateEnvironment.openShelf() : undefined} />
        ) : libraryName && (
          <h1 className={styles.libraryTitle} dir="auto">
            {libraryName}
          </h1>
        )}
        {seriesNotice && <p className={styles.seriesNotice} role="status">{seriesNotice}</p>}
        {shelfError && <p role="alert">{shelfError}</p>}
        {groupingRecovery && (
          <div>
            <p role="alert">The shelf change could not be undone. Book membership may still be changed.</p>
            <button type="button" disabled={recoveringGrouping} onClick={() => void retryGroupingRecovery()}>
              Retry undoing shelf change
            </button>
          </div>
        )}
        {shelvesError && <p role="alert">Could not load shelves.</p>}
        {extraContent}

        {/* Books Content / Empty States */}
        {!loading && !shelvesError && !shelfId && books.length === 0 && entries.length === 0 && (
          <EmptyState
            icon={BookOpen}
            title={privateEnvironment ? 'Your private library is empty' : 'Your Library is Empty'}
            description="Import a book, comic, document, or image to get started. All items stay safely on your device."
            action={{
              label: 'Import First Book',
              onClick: openImport,
            }}
          />
        )}

        {!loading && shelf && scopedBooks.length === 0 && (
          <EmptyState icon={FolderOpen} title="This shelf is empty"
            description="Add books from your library or import files into this shelf."
            action={{ label: 'Add books', onClick: () => shelfActions.onAddBooks(shelf.id) }} />
        )}

        {!loading && scopedBooks.length > 0 && entries.length === 0 && searchQuery.trim() && (
          <EmptyState
            icon={SearchX}
            title="No Results Found"
            description={activeFilterCount
              ? 'No books match this search and the selected filters.'
              : `No books matched "${searchQuery}". Try another keyword.`}
            action={{
              label: 'Clear Search',
              onClick: () => setLibrarySearch(''),
            }}
          />
        )}

        {!loading && !(showRootShelves && shelvesError) && scopedBooks.length > 0 && entries.length === 0 && !searchQuery.trim() && (
          <EmptyState
            icon={BookX}
            title={activeFilterCount ? 'No Matching Books' : 'No Active Books'}
            description={activeFilterCount ? 'Try removing one or more filters.' : 'Your books are in the archive.'}
            action={{
              label: activeFilterCount ? 'Clear Filters' : 'Show Archived Books',
              onClick: () => handleFilterChange(activeFilterCount
                ? DEFAULT_LIBRARY_FILTERS
                : { ...DEFAULT_LIBRARY_FILTERS, archive: 'archived' }),
            }}
          />
        )}

        {!loading && entries.length > 0 && (
          <div
            ref={reorder.bookItemsRef}
            className={grid ? `${styles.bookGrid} ${styles.libraryBookGrid}` : styles.bookList}
            data-columns={grid ? gridColumns : undefined}
            data-drag-active={reorder.draggingBookId ? 'true' : undefined}
            style={{
              ...(grid ? { '--library-columns': String(gridColumns) } : {}),
              '--drag-surrounding-scale': String(DEFAULT_DRAG_THRESHOLDS.surroundingItemScale),
            } as CSSProperties}
            role="feed"
            aria-label="Book library"
          >
            {reorder.orderedBooks.map((entry) => {
              const dragging = reorder.draggingBookId === entry.id;
              const groupingPending = reorder.groupingPendingTargetId === entry.id;
              const groupingTarget = reorder.groupingTargetId === entry.id;
              const onPointerDown = selectionMode ? undefined : handleBookPointerDown;
              if (entry.kind === 'shelf') {
                return <ShelfCard key={entry.id} entry={entry} layout={layout} actions={shelfActions} dragging={dragging}
                  isGroupingPending={groupingPending} isGroupingTarget={groupingTarget} onPointerDown={onPointerDown} shouldSuppressClick={reorder.shouldSuppressBookClick} />;
              }
              const { book } = entry;
              const owner = !shelfId && !showRootShelves ? shelfIndex.byBook.get(book.id) : undefined;
              return (
                <BookItem
                  key={entry.id}
                  book={book}
                  reorderId={entry.id}
                  shelfLabel={owner ? `Shelf: ${owner.name}` : undefined}
                  progress={book.readingProgress}
                  onOpen={handleOpenBook}
                  actions={bookActions}
                  selectionMode={selectionMode}
                  selected={selectedBookIds.has(book.id)}
                  onToggleSelection={toggleBookSelection}
                  isDragging={dragging}
                  isGroupingPending={groupingPending}
                  isGroupingTarget={groupingTarget}
                  onPointerDown={onPointerDown}
                  shouldSuppressClick={reorder.shouldSuppressBookClick}
                />
              );
            })}
          </div>
        )}
      </main>

      {preview?.book.kind === 'shelf' ? (
        <ReorderCoverPreview preview={preview} previewRef={reorder.dragPreviewElementRef}>
          <ShelfCover entry={preview.book} />
        </ReorderCoverPreview>
      ) : preview?.book.kind === 'book' && (
        <BookReorderPreview preview={{ ...preview, book: preview.book.book }} previewRef={reorder.dragPreviewElementRef} />
      )}

      {shelfDialog && (
        <ShelfDialog operations={operations} privateMode={!!privateEnvironment} request={shelfDialog} books={books} membership={shelfIndex.byBook} shelves={shelves} layout={layout}
          onClose={() => setShelfDialog(null)}
          onSaved={async () => {
            if (shelfDialog.kind === 'move' || shelfDialog.kind === 'remove' || shelfDialog.kind === 'create') clearSelection();
            await refreshShelves();
          }} />
      )}

      {/* Book Details Dialog */}
      <BookDetailsDialog
        privateMode={!!privateEnvironment}
        book={detailsBook}
        isOpen={Boolean(detailsBook)}
        onClose={() => setDetailsBook(null)}
        onSave={handleSaveBookDetails}
      />

      {!privateEnvironment && <AddToSeriesDialog bookIds={seriesBookIds} onClose={() => setSeriesBookIds(null)}
        onAdded={(series) => {
          setSeriesBookIds(null);
          setSeriesNotice(`Added to ${series.title}.`);
        }}
        onCreateSeries={(bookIds) => navigate('/series', { state: { seriesBookIds: bookIds } })} />}

      {/* Delete Confirmation Dialog */}
      <ConfirmDialog
        isOpen={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDeleteConfirm}
        title="Delete Book"
        message={`Are you sure you want to delete "${deleteTarget?.title}"? All associated reading progress, bookmarks, and annotations will be permanently deleted from this device.`}
        confirmLabel="Delete Permanently"
        variant="danger"
      />

      <ConfirmDialog
        isOpen={bulkDeleteOpen}
        onClose={() => setBulkDeleteOpen(false)}
        onConfirm={handleDeleteSelected}
        title={`Delete ${selectedBooks.length} ${selectedBooks.length === 1 ? 'book' : 'books'}?`}
        message={`This will permanently delete ${selectedBooks.length === 1 ? 'this book' : 'these books'} and all associated reading progress, bookmarks, and annotations from this device.`}
        confirmLabel="Delete Permanently"
        variant="danger"
      />
    </LibraryCanvas>
  );
}

