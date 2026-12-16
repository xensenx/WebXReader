/**
 * BookCard component for grid view in the library.
 */

import { memo } from 'react';
import {
  Star,
  Clock,
  Check,
} from 'lucide-react';
import type { BookItemProps } from './book-item-props';
import { formatDate } from '../../utils';
import { BookActionButton } from './BookActionButton';
import { BookCoverImage } from './BookCoverImage';
import styles from './BookCard.module.css';

export const BookCard = memo(function BookCard({
  book,
  progress,
  onOpen,
  actions,
  volumeLabel,
  shelfLabel,
  reorderId,
  selectionMode,
  selected,
  selectionIndex,
  showSourceDetails,
  onToggleSelection,
  selectionDisabled,
  isDragging,
  isGroupingPending,
  isGroupingTarget,
  onPointerDown,
  shouldSuppressClick,
}: BookItemProps) {
  const interactive = Boolean(selectionMode || onOpen);
  const handleCardClick = () => {
    if (selectionDisabled || shouldSuppressClick?.()) return;
    if (selectionMode) {
      onToggleSelection?.(book.id);
      return;
    }
    onOpen?.(book.id);
  };

  // Determine reading progress percentage if available
  const progressPercent = progress === undefined
    ? book.readingStatus === 'completed' ? 100 : book.readingStatus === 'unread' ? 0 : null
    : Math.round(Math.min(1, Math.max(0, progress)) * 100);

  return (
    <div
      className={`${styles.card} ${selected ? styles.cardSelected : ''} ${isDragging ? styles.cardDragging : ''} ${isGroupingPending && !isGroupingTarget ? styles.cardGroupingPending : ''} ${isGroupingTarget ? styles.cardGroupingTarget : ''} ${showSourceDetails ? styles.sourceDetails : ''}`}
      data-book-id={book.id}
      data-reorder-id={reorderId}
      data-grouping-candidate={isGroupingPending ? 'true' : undefined}
      data-grouping-target={isGroupingTarget ? 'true' : undefined}
      onPointerDown={onPointerDown && ((event) => onPointerDown(event, reorderId ?? book.id))}
      onClick={interactive ? handleCardClick : undefined}
      role={selectionMode ? 'checkbox' : interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      data-static={!interactive || undefined}
      aria-keyshortcuts={actions ? "Shift+F10 ContextMenu" : undefined}
      onKeyDown={(e) => {
        if (!interactive || e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleCardClick();
        }
      }}
      aria-label={`${book.title} by ${book.author || 'Unknown'}${showSourceDetails && book.originalFilename ? `, ${book.originalFilename}` : ''}${shelfLabel ? `, ${shelfLabel}` : ''}`}
      aria-checked={selectionMode ? selected : undefined}
      aria-disabled={selectionDisabled || undefined}
      aria-description={selectionIndex === undefined ? undefined : `Selection position ${selectionIndex}`}
    >
      <div className={styles.cardSurface}>
        <div className={styles.coverContainer} data-drag-preview>
        <BookCoverImage
          book={book}
          alt=""
          className={styles.coverImage}
          loading="lazy"
          draggable={false}
          placeholder={
            <div className={styles.fallbackCover}>
              <div className={styles.fallbackInitial}>
                {book.title.trim().charAt(0).toUpperCase()}
              </div>
              <span className={styles.fallbackFormat}>{book.sourceFormat}</span>
            </div>
          }
        />

        {selectionMode && (
          <span className={`${styles.selectionIndicator} ${selected ? styles.selectionIndicatorSelected : ''}`} aria-hidden="true">
            {selected && (selectionIndex ?? <Check size={14} />)}
          </span>
        )}

        <div className={`${styles.badges} ${selectionMode ? styles.badgesSelectionMode : ''}`}>
          <span className={styles.formatBadge}>{book.sourceFormat}</span>
          {volumeLabel && <span className={styles.formatBadge}>{volumeLabel}</span>}
        </div>

        {book.favorite && (
          <div className={styles.favoriteBadge} title="Favorite">
            <Star size={14} fill="#f59e0b" />
          </div>
        )}

        {progressPercent !== null && (
          <div className={styles.progressBarContainer}>
            <div
              className={styles.progressBarFill}
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        )}
      </div>

      <div className={styles.content}>
        <h4 className={styles.title} title={book.title}>
          {book.title}
        </h4>
        <p className={styles.author} title={book.author || 'Unknown Author'}>
          {book.author || 'Unknown Author'}
        </p>
        {showSourceDetails && book.originalFilename && <p className={styles.filename}>{book.originalFilename}</p>}
        {shelfLabel && <p className={styles.filename} title={shelfLabel}>{shelfLabel}</p>}

        <div className={styles.footer}>
          <div className={styles.metaInfo}>
            {book.lastOpenedAt ? (
              <>
                <Clock size={12} />
                <span>{formatDate(book.lastOpenedAt)}</span>
              </>
            ) : (
              <span>{book.readingStatus}</span>
            )}
          </div>
          {progressPercent !== null && progressPercent > 0 && progressPercent < 100 && (
            <span className={styles.progressLabel}>{progressPercent}%</span>
          )}

          {actions && !selectionMode && (
            <BookActionButton book={book} actions={actions} buttonClassName={styles.menuButton}
              dropdownClassName={styles.dropdown} iconSize={16} />
          )}
        </div>
      </div>
      </div>
    </div>
  );
});

