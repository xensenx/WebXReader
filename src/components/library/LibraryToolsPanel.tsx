import { useId, useMemo } from 'react';
import {
  Archive,
  ArrowDownUp,
  CheckCircle,
  CheckSquare,
  Circle,
  FolderInput,
  FolderOutput,
  FolderPlus,
  Layers,
  LayoutGrid,
  List,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_LIBRARY_FILTERS,
  FORMAT_OPTIONS,
  METADATA_FIELDS,
  READING_STATUSES,
  getLibraryFilterOptions,
  type LibraryFilters,
} from '../../features/library/library-filters';
import type { Book, LibraryLayout, SortDirection, SortField } from '../../types/book';
import { getSortDirectionLabel, LIBRARY_SORT_OPTIONS } from '../../features/library/library-sort-options';
import { Button } from '../common/Button';
import { DropdownSelect } from '../common/DropdownSelect';
import {
  CategoryFieldset,
  FilterCategory,
  FilterChipGroup,
  FiltersHeader,
  WorkspaceToolsPortal,
  summarizeMultiSelection,
  summarizeSingleSelection,
} from '../common/WorkspaceToolsPanel';
import styles from '../common/WorkspaceToolsPanel.module.css';

interface FilterExpansionProps {
  allExpanded: boolean;
  isExpanded: (key: string) => boolean;
  setCategoryExpanded: (key: string, open: boolean) => void;
  toggleAll: () => void;
}

interface LibraryToolsPanelProps {
  books: readonly Book[];
  filters: LibraryFilters;
  onFilterChange: (filters: LibraryFilters) => void;
  activeFilterCount: number;
  resultCount: number;
  sortField: SortField;
  onSortFieldChange: (field: SortField) => void;
  sortDirection: SortDirection;
  onToggleSortDirection: () => void;
  layout: LibraryLayout;
  onLayoutChange: (layout: LibraryLayout) => void;
  selectionMode: boolean;
  onToggleSelectionMode: () => void;
  selectedCount: number;
  allVisibleSelected: boolean;
  hasVisibleBooks: boolean;
  allSelectedArchived: boolean;
  canMarkCompleted: boolean;
  canMarkUnread: boolean;
  onToggleVisibleSelection: () => void;
  onArchiveSelected: () => void;
  onMarkCompleted: () => void;
  onMarkUnread: () => void;
  onAddSelectedToSeries?: () => void;
  onCreateShelf?: () => void;
  onMoveToShelf: () => void;
  onRemoveFromShelf?: () => void;
  onDeleteSelected: () => void;
  onClearSelection: () => void;
  filterExpansion: FilterExpansionProps;
}

const ARCHIVE_OPTIONS = [
  { value: 'active', label: 'All books' },
  { value: 'archived', label: 'Archived' },
  { value: 'all', label: 'Include archived' },
] as const;

const RATING_OPTIONS = [
  { value: '', label: 'Any' },
  { value: 'unrated', label: 'Unrated' },
  ...[5, 4, 3, 2, 1].map((rating) => ({
    value: String(rating),
    label: rating === 1 ? '1 star' : `${rating} stars`,
  })),
];

export function LibraryToolsPanel({
  books,
  filters,
  onFilterChange,
  activeFilterCount,
  resultCount,
  sortField,
  onSortFieldChange,
  sortDirection,
  onToggleSortDirection,
  layout,
  onLayoutChange,
  selectionMode,
  onToggleSelectionMode,
  selectedCount,
  allVisibleSelected,
  hasVisibleBooks,
  allSelectedArchived,
  canMarkCompleted,
  canMarkUnread,
  onToggleVisibleSelection,
  onArchiveSelected,
  onMarkCompleted,
  onMarkUnread,
  onAddSelectedToSeries,
  onCreateShelf,
  onMoveToShelf,
  onRemoveFromShelf,
  onDeleteSelected,
  onClearSelection,
  filterExpansion,
}: LibraryToolsPanelProps) {
  const id = useId();
  const options = useMemo(() => getLibraryFilterOptions(books, filters), [books, filters]);
  const set = <K extends keyof LibraryFilters>(key: K, value: LibraryFilters[K]) =>
    onFilterChange({ ...filters, [key]: value });

  const sortDirectionLabel = getSortDirectionLabel(sortField, sortDirection);

  const collectionSummary = ARCHIVE_OPTIONS.find((item) => item.value === filters.archive)?.label ?? 'All books';
  const statusSummary = summarizeMultiSelection(filters.statuses, READING_STATUSES);
  const favoritesSummary = filters.favorite ? 'Favorites only' : 'Any';
  const formatsSummary = summarizeMultiSelection(filters.formats, FORMAT_OPTIONS);
  const initialSummary = filters.initial || 'Any';
  const tagsSummary = summarizeMultiSelection(filters.tags, options.tags);
  const ratingSummary = summarizeSingleSelection(filters.rating, RATING_OPTIONS, 'Any');

  return (
    <WorkspaceToolsPortal
      title="Library tools"
      countLabel={`${resultCount} ${resultCount === 1 ? 'book' : 'books'}`}
    >
      <div className={styles.utilityBlock}>
        <div className={styles.inlineRow}>
          <span className={styles.rowLabel}>View</span>
          <div className={styles.viewCompact} role="group" aria-label="Library layout">
            <button
              className={styles.viewCompactButton}
              onClick={() => onLayoutChange('grid')}
              title="Grid view"
              aria-label="Grid view"
              aria-pressed={layout === 'grid'}
              type="button"
            >
              <LayoutGrid size={15} aria-hidden="true" />
            </button>
            <button
              className={styles.viewCompactButton}
              onClick={() => onLayoutChange('list')}
              title="List view"
              aria-label="List view"
              aria-pressed={layout === 'list'}
              type="button"
            >
              <List size={15} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className={styles.inlineRow}>
          <span className={styles.rowLabel}>Sort</span>
          <div className={styles.sortGroup} role="group" aria-label="Sorting">
            <DropdownSelect
              className={styles.sortSelect}
              value={sortField}
              options={LIBRARY_SORT_OPTIONS}
              onChange={(value) => onSortFieldChange(value as SortField)}
              ariaLabel="Sort books by"
            />
            <button
              className={styles.sortDirection}
              onClick={onToggleSortDirection}
              title={sortDirectionLabel}
              aria-label={sortDirectionLabel}
              type="button"
            >
              <ArrowDownUp size={15} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className={styles.inlineRow}>
          <span className={styles.rowLabel}>Selection</span>
          <div className={styles.compactActions}>
            <Button
              className={styles.compactActionButton}
              variant="secondary"
              size="sm"
              type="button"
              icon={<CheckSquare size={14} />}
              onClick={onToggleSelectionMode}
              aria-pressed={selectionMode}
              aria-label={selectionMode ? 'Done' : 'Select'}
              title={selectionMode ? 'Done selecting books' : 'Select books'}
            >
              {selectionMode ? 'Done' : 'Select'}
            </Button>
          </div>
        </div>
      </div>

      <div
        className={styles.selectionDrawerWrap}
        data-open={selectionMode || undefined}
        aria-hidden={!selectionMode || undefined}
        inert={!selectionMode}
      >
        <div className={styles.selectionDrawerInner}>
          <div className={styles.selectionPanel} role="toolbar" aria-label="Selected book actions">
            <div className={styles.selectionHeader}>
              <span className={styles.selectionCount} aria-live="polite">
                <strong>{selectedCount}</strong> {selectedCount === 1 ? 'book selected' : 'books selected'}
              </span>
              <div className={styles.selectionQuick}>
                <Button
                  className={styles.selectionQuickBtn}
                  size="sm"
                  variant="ghost"
                  onClick={onToggleVisibleSelection}
                  disabled={!hasVisibleBooks}
                >
                  {allVisibleSelected ? 'Deselect visible' : 'Select visible'}
                </Button>
                <Button
                  className={styles.selectionQuickBtn}
                  size="sm"
                  variant="ghost"
                  onClick={onClearSelection}
                  disabled={selectedCount === 0}
                >
                  Clear
                </Button>
              </div>
            </div>

            <div className={styles.selectionActionGrid}>
              <Button
                className={styles.selectionActionBtn}
                size="sm"
                variant="secondary"
                icon={<Archive size={14} />}
                onClick={onArchiveSelected}
                disabled={selectedCount === 0}
              >
                {allSelectedArchived ? 'Unarchive' : 'Archive'}
              </Button>
              {onAddSelectedToSeries && <Button
                className={styles.selectionActionBtn}
                size="sm"
                variant="secondary"
                icon={<Layers size={14} />}
                onClick={onAddSelectedToSeries}
                disabled={selectedCount === 0}
              >
                Add to series
              </Button>}
              {onCreateShelf && <Button className={styles.selectionActionBtn} size="sm" variant="secondary"
                icon={<FolderPlus size={14} />} onClick={onCreateShelf} disabled={!selectedCount}>Create shelf</Button>}
              <Button className={styles.selectionActionBtn} size="sm" variant="secondary"
                icon={<FolderInput size={14} />} onClick={onMoveToShelf} disabled={!selectedCount}>Move to shelf</Button>
              {onRemoveFromShelf && <Button className={styles.selectionActionBtn} size="sm" variant="secondary"
                icon={<FolderOutput size={14} />} onClick={onRemoveFromShelf} disabled={!selectedCount}>Remove from shelf</Button>}
              <Button
                className={styles.selectionActionBtn}
                size="sm"
                variant="secondary"
                icon={<CheckCircle size={14} />}
                onClick={onMarkCompleted}
                disabled={!canMarkCompleted}
              >
                Mark completed
              </Button>
              <Button
                className={styles.selectionActionBtn}
                size="sm"
                variant="secondary"
                icon={<Circle size={14} />}
                onClick={onMarkUnread}
                disabled={!canMarkUnread}
              >
                Mark unread
              </Button>
              <Button
                className={`${styles.selectionActionBtn} ${styles.selectionDangerBtn}`}
                size="sm"
                variant="secondary"
                icon={<Trash2 size={14} />}
                onClick={onDeleteSelected}
                disabled={selectedCount === 0}
              >
                Delete
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div className={styles.filtersSection}>
        <FiltersHeader
          allExpanded={filterExpansion.allExpanded}
          onToggleAll={filterExpansion.toggleAll}
          activeFilterCount={activeFilterCount}
          onClearFilters={() => onFilterChange(DEFAULT_LIBRARY_FILTERS)}
        />

        <div className={styles.categoryList}>
          <FilterCategory
            label="Collection"
            summary={collectionSummary}
            active={filters.archive !== 'active'}
            open={filterExpansion.isExpanded('collection')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('collection', open)}
          >
            <CategoryFieldset label="Collection">
              <div className={styles.chips}>
                {ARCHIVE_OPTIONS.map(({ value, label }) => (
                  <label className={styles.chip} key={value}>
                    <input
                      type="radio"
                      name={`${id}-archive`}
                      checked={filters.archive === value}
                      onChange={() => set('archive', value)}
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </CategoryFieldset>
          </FilterCategory>

          <FilterCategory
            label="Reading status"
            summary={statusSummary}
            active={filters.statuses.length > 0}
            open={filterExpansion.isExpanded('status')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('status', open)}
          >
            <FilterChipGroup
              label="Reading status"
              options={READING_STATUSES}
              selected={filters.statuses}
              onChange={(value) => set('statuses', value)}
            />
          </FilterCategory>

          <FilterCategory
            label="Favorites"
            summary={favoritesSummary}
            active={filters.favorite}
            open={filterExpansion.isExpanded('favorites')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('favorites', open)}
          >
            <CategoryFieldset label="Favorites">
              <div className={styles.chips}>
                <label className={styles.chip}>
                  <input
                    type="checkbox"
                    checked={filters.favorite}
                    onChange={(event) => set('favorite', event.target.checked)}
                  />
                  <span>Favorites only</span>
                </label>
              </div>
            </CategoryFieldset>
          </FilterCategory>

          <FilterCategory
            label="Formats"
            summary={formatsSummary}
            active={filters.formats.length > 0}
            open={filterExpansion.isExpanded('formats')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('formats', open)}
          >
            <FilterChipGroup
              label="Formats"
              options={FORMAT_OPTIONS}
              selected={filters.formats}
              onChange={(value) => set('formats', value)}
            />
          </FilterCategory>

          <FilterCategory
            label="Title starts with"
            summary={initialSummary}
            active={Boolean(filters.initial)}
            open={filterExpansion.isExpanded('initial')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('initial', open)}
          >
            <CategoryFieldset label="Title starts with">
              <div className={styles.chips}>
                {['', ...options.initials].map((initial) => (
                  <label className={`${styles.chip} ${styles.letter}`} key={initial}>
                    <input
                      type="radio"
                      name={`${id}-title-initial`}
                      checked={filters.initial === initial}
                      onChange={() => set('initial', initial)}
                      aria-label={initial === '#' ? 'Numbers and symbols' : initial || 'Any initial'}
                    />
                    <span>{initial || 'Any'}</span>
                  </label>
                ))}
              </div>
            </CategoryFieldset>
          </FilterCategory>

          {options.tags.length > 0 && (
            <FilterCategory
              label="Tags"
              summary={tagsSummary}
              active={filters.tags.length > 0}
              open={filterExpansion.isExpanded('tags')}
              onOpenChange={(open) => filterExpansion.setCategoryExpanded('tags', open)}
            >
              <FilterChipGroup
                label="Tags"
                options={options.tags}
                selected={filters.tags}
                onChange={(value) => set('tags', value)}
              />
            </FilterCategory>
          )}

          {METADATA_FIELDS.map(({ key, label }) => (
            <FilterCategory
              key={key}
              label={label}
              summary={summarizeSingleSelection(filters[key], options[key], 'All')}
              active={Boolean(filters[key])}
              open={filterExpansion.isExpanded(key)}
              onOpenChange={(open) => filterExpansion.setCategoryExpanded(key, open)}
            >
              <DropdownSelect
                ariaLabel={label}
                value={filters[key]}
                options={[{ value: '', label: 'All' }, ...options[key]]}
                onChange={(value) => set(key, value)}
              />
            </FilterCategory>
          ))}

          <FilterCategory
            label="Rating"
            summary={ratingSummary}
            active={Boolean(filters.rating)}
            open={filterExpansion.isExpanded('rating')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('rating', open)}
          >
            <DropdownSelect
              ariaLabel="Rating"
              value={filters.rating}
              options={RATING_OPTIONS}
              onChange={(value) => set('rating', value)}
            />
          </FilterCategory>
        </div>
      </div>
    </WorkspaceToolsPortal>
  );
}
