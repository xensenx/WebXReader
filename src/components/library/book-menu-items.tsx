import { Archive, CheckCircle, Download, FolderInput, FolderOutput, Info, Layers, Star, Trash2 } from 'lucide-react';
import type { Book } from '../../types/book';
import type { MenuEntry } from '../common/menu-items';
import type { BookMenuActions } from './book-item-props';

export function getBookMenuItems(book: Book, actions: BookMenuActions): MenuEntry[] {
  const isCompleted = book.readingStatus === 'completed';
  return [
    ...(actions.onAddToSeries ? [{ label: 'Add to series', icon: <Layers size={14} />, action: () => actions.onAddToSeries?.(book.id) }] : []),
    ...(actions.onMoveToShelf ? [{ label: 'Move to shelf', icon: <FolderInput size={14} />, action: () => actions.onMoveToShelf?.(book.id) }] : []),
    ...(actions.onRemoveFromShelf ? [{ label: 'Remove from shelf', icon: <FolderOutput size={14} />, action: () => actions.onRemoveFromShelf?.(book.id) }] : []),
    { label: 'Edit Details', icon: <Info size={14} />, action: () => actions.onEdit(book) },
    {
      label: book.favorite ? 'Remove Favorite' : 'Favorite',
      icon: <Star size={14} fill={book.favorite ? '#f59e0b' : 'none'} color={book.favorite ? '#f59e0b' : 'currentColor'} />,
      action: () => actions.onToggleFavorite(book.id),
    },
    {
      label: isCompleted ? 'Mark as Unread' : 'Mark as Completed',
      icon: <CheckCircle size={14} />,
      action: () => actions.onUpdateStatus(book.id, isCompleted ? 'unread' : 'completed'),
    },
    {
      label: book.archived ? 'Unarchive' : 'Archive',
      icon: <Archive size={14} />,
      action: () => actions.onToggleArchive(book.id),
    },
    ...(actions.onExport ? [{ label: 'Export File', icon: <Download size={14} />, action: () => actions.onExport?.(book.id) }] : []),
    { separator: true },
    { label: 'Delete', icon: <Trash2 size={14} />, action: () => actions.onDelete(book), danger: true },
  ];
}
