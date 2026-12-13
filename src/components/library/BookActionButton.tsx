import type { Book } from '../../types/book';
import type { BookMenuActions } from './book-item-props';
import { getBookMenuItems } from './book-menu-items';
import { CardActionButton } from './CardActionButton';

export function BookActionButton({ book, actions, ...style }: {
  book: Book;
  actions: BookMenuActions;
  buttonClassName: string;
  dropdownClassName: string;
  iconSize: number;
}) {
  return <CardActionButton label={`Actions for ${book.title}`} getEntries={() => getBookMenuItems(book, actions)} {...style} />;
}
