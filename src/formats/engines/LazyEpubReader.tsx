import { lazy, useEffect, type ComponentProps, type ComponentType } from 'react';
import type { EpubReader } from './EpubReader';

type Props = ComponentProps<typeof EpubReader> & { onLoadFailure: () => void };

function UnavailableEpubReader({ onLoadFailure }: Props) {
  useEffect(() => onLoadFailure(), [onLoadFailure]);
  return null;
}

// Handle module loading separately from rendering. Suspense only handles the pending import.
export const LazyEpubReader = lazy<ComponentType<Props>>(async () => {
  try {
    const { EpubReader: Reader } = await import('./EpubReader');
    return {
      default: function LoadedEpubReader({ onLoadFailure: _onLoadFailure, ...props }: Props) {
        return <Reader {...props} />;
      },
    };
  } catch {
    return { default: UnavailableEpubReader };
  }
});
