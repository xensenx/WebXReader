import { memo, type PointerEvent } from 'react';
import { FolderOpen } from 'lucide-react';
import { getShelfLabel } from '../../core/storage/shelf-record';
import type { LibraryLayout } from '../../types/book';
import type { ShelfEntry } from '../../features/library/shelf-entries';
import { BookCoverImage } from './BookCoverImage';
import { CardActionButton } from './CardActionButton';
import { getShelfMenuItems, type ShelfMenuActions } from './shelf-menu-items';
import card from './BookCard.module.css';
import row from './BookList.module.css';
import styles from './ShelfCard.module.css';

export const ShelfCover = memo(function ShelfCover({ entry }: { entry: ShelfEntry }) {
  const { covers } = entry;
  return (
    <div className={styles.composite} data-count={covers.length} aria-hidden="true">
      {covers.length ? covers.map((book) => (
        <BookCoverImage key={book.id} book={book} className={styles.image} alt="" loading="lazy" draggable={false}
          placeholder={<span className={styles.fallback}>{book.title.trim().charAt(0).toUpperCase()}</span>} />
      )) : <FolderOpen size={32} />}
    </div>
  );
});

export const ShelfCard = memo(function ShelfCard({ entry, layout, actions, dragging, isGroupingPending = false, isGroupingTarget = false, onPointerDown, shouldSuppressClick }: {
  entry: ShelfEntry;
  layout: LibraryLayout;
  actions: ShelfMenuActions;
  dragging: boolean;
  isGroupingPending?: boolean;
  isGroupingTarget?: boolean;
  onPointerDown?: (event: PointerEvent<HTMLDivElement>, id: string) => void;
  shouldSuppressClick: () => boolean;
}) {
  const { shelf, count } = entry;
  const grid = layout === 'grid';
  const itemStyles = grid ? card : row;
  const shelfLabel = getShelfLabel(shelf);
  const countLabel = `${count} ${count === 1 ? 'book' : 'books'}`;
  const open = () => { if (!shouldSuppressClick()) actions.onOpen(shelf.id); };
  const menu = <CardActionButton label={`Actions for shelf ${shelf.name}`} getEntries={() => getShelfMenuItems(shelf, actions)}
    buttonClassName={itemStyles.menuButton} dropdownClassName={itemStyles.dropdown} iconSize={grid ? 16 : 17} />;
  return (
    <div className={`${grid ? card.card : row.row} ${dragging ? grid ? card.cardDragging : row.rowDragging : ''} ${isGroupingPending && !isGroupingTarget ? grid ? card.cardGroupingPending : row.rowGroupingPending : ''} ${isGroupingTarget ? grid ? card.cardGroupingTarget : row.rowGroupingTarget : ''}`}
      data-shelf-id={shelf.id} data-reorder-id={entry.id}
      data-grouping-candidate={isGroupingPending ? 'true' : undefined}
      data-grouping-target={isGroupingTarget ? 'true' : undefined} role="button" tabIndex={0}
      aria-label={`Open shelf ${shelf.name}, ${countLabel}`} aria-keyshortcuts="Shift+F10 ContextMenu"
      onPointerDown={onPointerDown && ((event) => onPointerDown(event, entry.id))}
      onClick={open}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          open();
        }
      }}>
      <div className={grid ? card.cardSurface : row.rowSurface}>
        <div className={grid ? card.coverContainer : row.thumbnailContainer} data-drag-preview>
          <ShelfCover entry={entry} />
        </div>
        <div className={grid ? card.content : row.info}>
          {grid ? (
            <>
              <h4 className={card.title} dir="auto" title={shelf.name}>{shelf.name}</h4>
              <p className={card.author} dir="auto" title={shelfLabel}>{shelfLabel}</p>
            </>
          ) : (
            <div className={row.headerBlock}>
              <h4 className={row.title} dir="auto" title={shelf.name}>{shelf.name}</h4>
              <p className={row.author} dir="auto" title={shelfLabel}>{shelfLabel}</p>
            </div>
          )}
          <div className={grid ? card.footer : styles.listCount}>
            <span className={styles.count}><FolderOpen size={13} aria-hidden="true" /> {countLabel}</span>
            {grid && menu}
          </div>
        </div>
        {!grid && <div className={row.actionsCol}>{menu}</div>}
      </div>
    </div>
  );
});
