import { FolderOpen, FolderPlus, Info, Pencil, Unlink } from 'lucide-react';
import type { BookShelf } from '../../types/book';
import type { MenuEntry } from '../common/menu-items';

export interface ShelfMenuActions {
  onOpen: (id: string) => void;
  onRename: (id: string) => void;
  onAddBooks: (id: string) => void;
  onDetails: (id: string) => void;
  onDissolve: (id: string) => void;
}

export function getShelfMenuItems(shelf: BookShelf, actions: ShelfMenuActions): MenuEntry[] {
  return [
    { label: 'Open shelf', icon: <FolderOpen size={14} />, action: () => actions.onOpen(shelf.id) },
    { label: 'Rename shelf', icon: <Pencil size={14} />, action: () => actions.onRename(shelf.id) },
    { label: 'Add books', icon: <FolderPlus size={14} />, action: () => actions.onAddBooks(shelf.id) },
    { label: 'Shelf details', icon: <Info size={14} />, action: () => actions.onDetails(shelf.id) },
    { separator: true },
    { label: 'Dissolve shelf', icon: <Unlink size={14} />, action: () => actions.onDissolve(shelf.id) },
  ];
}
