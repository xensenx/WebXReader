import { useCallback, useEffect, useRef, useState } from 'react';
import { listShelves } from '../core/storage/database';
import type { BookShelf } from '../types/book';

export function useShelves(enabled: boolean) {
  const [shelves, setShelves] = useState<BookShelf[]>([]);
  const [shelvesLoading, setLoading] = useState(true);
  const [shelvesError, setError] = useState(false);
  const request = useRef(0);

  const refreshShelves = useCallback(async () => {
    const version = ++request.current;
    try {
      const items = await listShelves();
      if (version === request.current) {
        setShelves(items);
        setError(false);
      }
    } catch {
      if (version === request.current) setError(true);
    } finally {
      if (version === request.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const version = ++request.current;
    void listShelves().then(
      (items) => {
        if (!cancelled && version === request.current) {
          setShelves(items);
          setError(false);
          setLoading(false);
        }
      },
      () => {
        if (!cancelled && version === request.current) {
          setError(true);
          setLoading(false);
        }
      },
    );
    return () => { cancelled = true; };
  }, [enabled]);

  return { shelves, shelvesLoading, shelvesError, refreshShelves };
}
