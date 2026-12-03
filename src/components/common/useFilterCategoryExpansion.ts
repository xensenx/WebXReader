import { useCallback, useMemo, useState } from 'react';

export function useFilterCategoryExpansion(categoryKeys: readonly string[]) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const allExpanded = useMemo(
    () => categoryKeys.length > 0 && categoryKeys.every((key) => expanded.has(key)),
    [categoryKeys, expanded]
  );

  const isExpanded = useCallback((key: string) => expanded.has(key), [expanded]);

  const setCategoryExpanded = useCallback((key: string, open: boolean) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setExpanded((previous) => {
      const currentlyAllExpanded =
        categoryKeys.length > 0 && categoryKeys.every((key) => previous.has(key));
      return currentlyAllExpanded ? new Set() : new Set(categoryKeys);
    });
  }, [categoryKeys]);

  return {
    allExpanded,
    isExpanded,
    setCategoryExpanded,
    toggleAll,
  };
}
