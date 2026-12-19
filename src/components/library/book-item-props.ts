import type { PointerEvent } from 'react';
import type { Book, ReadingStatus } from '../../types/book';

export interface BookMenuActions {
  onAddToSeries?: (id: string) => void;
  onEdit: (book: Book) => void;
  onToggleFavorite: (id: string) => void;
  onUpdateStatus: (id: string, status: ReadingStatus) => void;
  onToggleArchive: (id: string) => void;
  onExport?: (id: string) => void;
  onDelete: (book: Book) => void;
  onMoveToShelf?: (id: string) => void;
  onRemoveFromShelf?: (id: string) => void;
}

export interface BookItemProps {
  book: Book;
  progress?: number;
  volumeLabel?: string;
  shelfLabel?: string;
  reorderId?: string;
  onOpen?: (id: string) => void;
  actions?: BookMenuActions;
  selectionMode?: boolean;
  selected?: boolean;
  selectionIndex?: number;
  showSourceDetails?: boolean;
  selectionDisabled?: boolean;
  onToggleSelection?: (id: string) => void;
  isDragging?: boolean;
  isGroupingPending?: boolean;
  isGroupingTarget?: boolean;
  onPointerDown?: (event: PointerEvent<HTMLDivElement>, id: string) => void;
  shouldSuppressClick?: () => boolean;
}
