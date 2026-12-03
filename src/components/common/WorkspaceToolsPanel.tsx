import { createContext, useContext, useId, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import { useWorkspace } from '../../app/workspace-context';
import { Button } from './Button';
import styles from './WorkspaceToolsPanel.module.css';

const FilterCategoryLabelContext = createContext<string | undefined>(undefined);

interface WorkspaceToolsPortalProps {
  title: string;
  countLabel: string;
  children: ReactNode;
}

export function WorkspaceToolsPortal({ title, countLabel, children }: WorkspaceToolsPortalProps) {
  const workspace = useWorkspace();
  const headingId = useId();

  if (!workspace?.toolsOpen || !workspace.toolsHost) return null;

  return createPortal(
    <section
      className={styles.panel}
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.stopPropagation();
          workspace.closeTools({ restoreFocus: true });
        }
      }}
    >
      <div className={styles.panelHeader}>
        <h2 id={headingId} className={styles.panelTitle}>{title}</h2>
        <span className={styles.resultCount} role="status">{countLabel}</span>
      </div>
      <div className={styles.sections}>{children}</div>
    </section>,
    workspace.toolsHost
  );
}

interface FiltersHeaderProps {
  allExpanded: boolean;
  onToggleAll: () => void;
  activeFilterCount: number;
  onClearFilters: () => void;
}

export function FiltersHeader({
  allExpanded,
  onToggleAll,
  activeFilterCount,
  onClearFilters,
}: FiltersHeaderProps) {
  const toggleLabel = allExpanded ? 'Collapse all filters' : 'Expand all filters';

  return (
    <div className={styles.sectionHeader}>
      <h3 className={styles.sectionHeading}>Filters</h3>
      <div className={styles.filterHeaderActions}>
        <button
          type="button"
          className={styles.expandAllButton}
          onClick={onToggleAll}
          aria-label={toggleLabel}
          title={toggleLabel}
        >
          {allExpanded ? (
            <ChevronsDownUp size={15} aria-hidden="true" />
          ) : (
            <ChevronsUpDown size={15} aria-hidden="true" />
          )}
        </button>
        <Button
          className={styles.clearButton}
          type="button"
          size="sm"
          variant="ghost"
          disabled={!activeFilterCount}
          onClick={onClearFilters}
        >
          Clear filters
        </Button>
      </div>
    </div>
  );
}

interface FilterCategoryProps {
  label: string;
  summary: string;
  active?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}

export function FilterCategory({
  label,
  summary,
  active = false,
  open,
  onOpenChange,
  children,
}: FilterCategoryProps) {
  const labelId = useId();

  return (
    <details className={styles.category} open={open}>
      <summary
        className={styles.categorySummary}
        data-active={active || undefined}
        onClick={(event) => {
          event.preventDefault();
          onOpenChange(!open);
        }}
      >
        <span id={labelId} className={styles.categoryLabel}>{label}</span>
        <span className={styles.categoryMeta}>
          <span className={styles.categoryValue} title={summary}>{summary}</span>
          <ChevronDown size={14} className={styles.chevron} aria-hidden="true" />
        </span>
      </summary>
      <div className={styles.categoryBody}>
        <FilterCategoryLabelContext.Provider value={labelId}>
          {children}
        </FilterCategoryLabelContext.Provider>
      </div>
    </details>
  );
}

export function CategoryFieldset({ label, children }: { label: string; children: ReactNode }) {
  const categoryLabelId = useContext(FilterCategoryLabelContext);
  return (
    <fieldset className={styles.group} aria-labelledby={categoryLabelId}>
      {!categoryLabelId && <legend className={styles.srOnlyLegend}>{label}</legend>}
      {children}
    </fieldset>
  );
}

export interface FilterChipOption<T extends string> {
  value: T;
  label: string;
  title?: string;
}

interface FilterChipGroupProps<T extends string> {
  label: string;
  options: readonly FilterChipOption<T>[];
  selected: readonly T[];
  onChange: (next: T[]) => void;
  hideLegend?: boolean;
}

export function FilterChipGroup<T extends string>({
  label,
  options,
  selected,
  onChange,
  hideLegend = true,
}: FilterChipGroupProps<T>) {
  const categoryLabelId = useContext(FilterCategoryLabelContext);

  return (
    <fieldset className={styles.group} aria-labelledby={categoryLabelId}>
      {!categoryLabelId && (
        <legend className={hideLegend ? styles.srOnlyLegend : styles.groupLegend}>{label}</legend>
      )}
      <div className={styles.chips}>
        {options.map(({ value, label: optionLabel, title }) => {
          const checked = selected.includes(value);
          return (
            <label className={styles.chip} key={value} title={title}>
              <input
                type="checkbox"
                checked={checked}
                onChange={() =>
                  onChange(checked ? selected.filter((item) => item !== value) : [...selected, value])
                }
              />
              <span>{optionLabel}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function summarizeMultiSelection(
  selected: readonly string[],
  options: readonly { value: string; label: string }[],
  emptyLabel = 'Any',
): string {
  if (selected.length === 0) return emptyLabel;
  if (selected.length === 1) {
    return options.find((option) => option.value === selected[0])?.label ?? selected[0];
  }
  return `${selected.length} selected`;
}

export function summarizeSingleSelection(
  selected: string,
  options: readonly { value: string; label: string }[],
  emptyLabel = 'All',
): string {
  if (!selected) return emptyLabel;
  return options.find((option) => option.value === selected)?.label ?? selected;
}
