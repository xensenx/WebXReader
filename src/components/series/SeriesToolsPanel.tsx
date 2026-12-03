import { useId } from 'react';
import { ArrowDownUp, CheckSquare, GripVertical } from 'lucide-react';
import { FORMAT_OPTIONS, READING_STATUSES } from '../../features/library/library-filters';
import {
  DEFAULT_SERIES_FILTERS,
  SERIES_SORT_OPTIONS,
  getSeriesFilterOptions,
  type SeriesBrowserState,
  type SeriesEntry,
  type SeriesFilters,
  type SeriesSortField,
} from '../../features/series/series-browser';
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

interface SeriesToolsPanelProps {
  entries: readonly SeriesEntry[];
  state: SeriesBrowserState;
  onChange: (patch: Partial<SeriesBrowserState>) => void;
  count: number;
  activeCount: number;
  selectionMode: boolean;
  onSelect: () => void;
  reorderMode: boolean;
  onReorder: () => void;
  filterExpansion: FilterExpansionProps;
}

const sortOptions = [...SERIES_SORT_OPTIONS];

const ORDER_OPTIONS = [
  { value: '', label: 'Any' },
  { value: 'numbered', label: 'Volume numbers' },
  { value: 'custom', label: 'Custom order' },
];

const SIZE_OPTIONS = [
  { value: '', label: 'Any' },
  { value: 'empty', label: 'No volumes' },
  { value: 'short', label: '1–10 volumes' },
  { value: 'long', label: '11+ volumes' },
];

export function SeriesToolsPanel({
  entries,
  state,
  onChange,
  count,
  activeCount,
  selectionMode,
  onSelect,
  reorderMode,
  onReorder,
  filterExpansion,
}: SeriesToolsPanelProps) {
  const id = useId();
  const options = getSeriesFilterOptions(entries, state.filters);
  const setFilter = <K extends keyof SeriesFilters>(key: K, value: SeriesFilters[K]) =>
    onChange({ filters: { ...state.filters, [key]: value } });

  const direction = state.sortDirection === 'asc' ? 'desc' : 'asc';
  const directionLabel = state.sortField === 'custom'
    ? state.sortDirection === 'asc' ? 'Reverse custom order' : 'Use custom order'
    : `Sort ${direction === 'asc' ? 'ascending' : 'descending'}`;

  const statusSummary = summarizeMultiSelection(state.filters.statuses, READING_STATUSES);
  const formatSummary = summarizeMultiSelection(state.filters.formats, FORMAT_OPTIONS);
  const tagsSummary = summarizeMultiSelection(state.filters.tags, options.tags);
  const initialSummary = state.filters.initial || 'Any';
  const authorSummary = summarizeSingleSelection(state.filters.author, options.authors, 'All');
  const orderSummary = summarizeSingleSelection(state.filters.order, ORDER_OPTIONS, 'Any');
  const sizeSummary = summarizeSingleSelection(state.filters.size, SIZE_OPTIONS, 'Any');

  return (
    <WorkspaceToolsPortal title="Series tools" countLabel={`${count} series found`}>
      <div className={styles.utilityBlock}>
        <div className={styles.inlineRow}>
          <span className={styles.rowLabel}>Sort</span>
          <div className={styles.sortGroup} role="group" aria-label="Sorting">
            <DropdownSelect
              className={styles.sortSelect}
              value={state.sortField}
              options={sortOptions}
              onChange={(value) =>
                onChange({
                  sortField: value as SeriesSortField,
                  sortDirection: value === 'createdAt' ? 'desc' : 'asc',
                })
              }
              ariaLabel="Sort series by"
            />
            <button
              className={styles.sortDirection}
              type="button"
              aria-label={directionLabel}
              title={directionLabel}
              onClick={() => onChange({ sortDirection: direction })}
            >
              <ArrowDownUp size={15} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className={styles.inlineRow}>
          <span className={styles.rowLabel}>Actions</span>
          <div className={styles.compactActions}>
            <Button
              className={styles.compactActionButton}
              type="button"
              variant="secondary"
              size="sm"
              icon={<CheckSquare size={14} />}
              onClick={onSelect}
              aria-pressed={selectionMode}
              disabled={!count && !selectionMode}
            >
              {selectionMode ? 'Done' : 'Select'}
            </Button>
            {state.sortField === 'custom' && (
              <Button
                className={styles.compactActionButton}
                type="button"
                variant="secondary"
                size="sm"
                icon={<GripVertical size={14} />}
                onClick={onReorder}
                aria-pressed={reorderMode}
                disabled={count < 2 && !reorderMode}
              >
                {reorderMode ? 'Done reordering' : 'Reorder'}
              </Button>
            )}
          </div>
        </div>
      </div>

      <div className={styles.filtersSection}>
        <FiltersHeader
          allExpanded={filterExpansion.allExpanded}
          onToggleAll={filterExpansion.toggleAll}
          activeFilterCount={activeCount}
          onClearFilters={() => onChange({ filters: DEFAULT_SERIES_FILTERS })}
        />

        <div className={styles.categoryList}>
          <FilterCategory
            label="Series progress"
            summary={statusSummary}
            active={state.filters.statuses.length > 0}
            open={filterExpansion.isExpanded('status')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('status', open)}
          >
            <FilterChipGroup
              label="Series progress"
              options={READING_STATUSES}
              selected={state.filters.statuses}
              onChange={(value) => setFilter('statuses', value)}
            />
          </FilterCategory>

          <FilterCategory
            label="Volume formats"
            summary={formatSummary}
            active={state.filters.formats.length > 0}
            open={filterExpansion.isExpanded('formats')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('formats', open)}
          >
            <FilterChipGroup
              label="Volume formats"
              options={FORMAT_OPTIONS}
              selected={state.filters.formats}
              onChange={(value) => setFilter('formats', value)}
            />
          </FilterCategory>

          {options.tags.length > 0 && (
            <FilterCategory
              label="Series tags"
              summary={tagsSummary}
              active={state.filters.tags.length > 0}
              open={filterExpansion.isExpanded('tags')}
              onOpenChange={(open) => filterExpansion.setCategoryExpanded('tags', open)}
            >
              <FilterChipGroup
                label="Series tags"
                options={options.tags}
                selected={state.filters.tags}
                onChange={(value) => setFilter('tags', value)}
              />
            </FilterCategory>
          )}

          <FilterCategory
            label="Title starts with"
            summary={initialSummary}
            active={Boolean(state.filters.initial)}
            open={filterExpansion.isExpanded('initial')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('initial', open)}
          >
            <CategoryFieldset label="Title starts with">
              <div className={styles.chips}>
                {['', ...options.initials].map((initial) => (
                  <label className={`${styles.chip} ${styles.letter}`} key={initial}>
                    <input
                      type="radio"
                      name={`${id}-initial`}
                      checked={state.filters.initial === initial}
                      onChange={() => setFilter('initial', initial)}
                      aria-label={initial === '#' ? 'Numbers and symbols' : initial || 'Any initial'}
                    />
                    <span>{initial || 'Any'}</span>
                  </label>
                ))}
              </div>
            </CategoryFieldset>
          </FilterCategory>

          <FilterCategory
            label="Author"
            summary={authorSummary}
            active={Boolean(state.filters.author)}
            open={filterExpansion.isExpanded('author')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('author', open)}
          >
            <DropdownSelect
              ariaLabel="Filter series by author"
              value={state.filters.author}
              options={[{ value: '', label: 'All' }, ...options.authors]}
              onChange={(value) => setFilter('author', value)}
            />
          </FilterCategory>

          <FilterCategory
            label="Reading order"
            summary={orderSummary}
            active={Boolean(state.filters.order)}
            open={filterExpansion.isExpanded('order')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('order', open)}
          >
            <DropdownSelect
              ariaLabel="Filter series by reading order"
              value={state.filters.order}
              options={ORDER_OPTIONS}
              onChange={(value) => setFilter('order', value as SeriesFilters['order'])}
            />
          </FilterCategory>

          <FilterCategory
            label="Volume count"
            summary={sizeSummary}
            active={Boolean(state.filters.size)}
            open={filterExpansion.isExpanded('size')}
            onOpenChange={(open) => filterExpansion.setCategoryExpanded('size', open)}
          >
            <DropdownSelect
              ariaLabel="Filter series by volume count"
              value={state.filters.size}
              options={SIZE_OPTIONS}
              onChange={(value) => setFilter('size', value as SeriesFilters['size'])}
            />
          </FilterCategory>
        </div>
      </div>
    </WorkspaceToolsPortal>
  );
}
