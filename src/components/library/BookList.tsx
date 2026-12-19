/**
 * BookList component for list view in the library.
 */

import { memo } from 'react';
import {
  Star,
  Check,
  Clock,
} from 'lucide-react';
import type { BookItemProps } from './book-item-props';
import { formatDate } from '../../utils';
import { BookActionButton } from './BookActionButton';
import { BookCoverImage } from './BookCoverImage';
import styles from './BookList.module.css';

const MAX_LIST_TAGS = 2;

export const BookList = memo(function BookList({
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
  const handleRowClick = () => {
    if (selectionDisabled || shouldSuppressClick?.()) return;
    if (selectionMode) {
      onToggleSelection?.(book.id);
      return;
    }
    onOpen?.(book.id);
  };

  const getStatusClass = () => {
    switch (book.readingStatus) {
      case 'completed':
        return styles.statusCompleted;
      case 'reading':
        return styles.statusReading;
      default:
        return styles.statusUnread;
    }
  };

  const progressPercent = progress === undefined
    ? book.readingStatus === 'completed' ? 100 : book.readingStatus === 'unread' ? 0 : null
    : Math.round(Math.min(1, Math.max(0, progress)) * 100);
  const isCompleted = book.readingStatus === 'completed';
  const showProgressBar = progressPercent !== null && (progressPercent > 0 || book.readingStatus === 'reading');
  const tags = (book.userTags ?? []).map((t) => t.trim()).filter(Boolean);
  const visibleTags = tags.slice(0, MAX_LIST_TAGS);
  const extraTagCount = Math.max(0, tags.length - MAX_LIST_TAGS);
  const hasRating = typeof book.userRating === 'number' && book.userRating > 0;
  const activityLabel = book.lastOpenedAt
    ? `Opened ${formatDate(book.lastOpenedAt)}`
    : `Added ${formatDate(book.importedAt)}`;

  return (
    <div
      className={`${styles.row} ${selected ? styles.rowSelected : ''} ${isDragging ? styles.rowDragging : ''} ${isGroupingPending && !isGroupingTarget ? styles.rowGroupingPending : ''} ${isGroupingTarget ? styles.rowGroupingTarget : ''} ${showSourceDetails ? styles.sourceDetails : ''}`}
      data-book-id={book.id}
      data-reorder-id={reorderId}
      data-grouping-candidate={isGroupingPending ? 'true' : undefined}
      data-grouping-target={isGroupingTarget ? 'true' : undefined}
      onPointerDown={onPointerDown && ((event) => onPointerDown(event, reorderId ?? book.id))}
      onClick={interactive ? handleRowClick : undefined}
      role={selectionMode ? 'checkbox' : interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      data-static={!interactive || undefined}
      aria-keyshortcuts={actions ? "Shift+F10 ContextMenu" : undefined}
      onKeyDown={(e) => {
        if (!interactive || e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleRowClick();
        }
      }}
      aria-label={`${book.title} by ${book.author || 'Unknown'}${showSourceDetails && book.originalFilename ? `, ${book.originalFilename}` : ''}${shelfLabel ? `, ${shelfLabel}` : ''}`}
      aria-checked={selectionMode ? selected : undefined}
      aria-disabled={selectionDisabled || undefined}
      aria-description={selectionIndex === undefined ? undefined : `Selection position ${selectionIndex}`}
    >
      <div className={styles.rowSurface}>
        <div className={styles.leading}>
        {selectionMode && (
          <span
            className={`${styles.selectionIndicator} ${selected ? styles.selectionIndicatorSelected : ''}`}
            aria-hidden="true"
          >
            {selected && (selectionIndex ?? <Check size={14} />)}
          </span>
        )}
        <div className={styles.thumbnailContainer} data-drag-preview>
          <BookCoverImage
            book={book}
            alt=""
            className={styles.thumbnail}
            loading="lazy"
            decoding="async"
            draggable={false}
            placeholder={
              <div className={styles.fallbackCover}>
                <span className={styles.fallbackInitial}>
                  {book.title.trim().charAt(0).toUpperCase() || '?'}
                </span>
                <span className={styles.fallbackFormat}>{book.sourceFormat}</span>
              </div>
            }
          />
        </div>
      </div>

      <div className={styles.info}>
        <div className={styles.headerBlock}>
          {volumeLabel && <span className={styles.volumeLabel}>{volumeLabel}</span>}
          <div className={styles.titleRow}>
            <span className={styles.title} title={book.title} dir="auto">
              {book.title}
            </span>
            {book.favorite && (
              <Star
                size={14}
                fill="#f59e0b"
                color="#f59e0b"
                className={styles.favoriteIcon}
                aria-label="Favorite"
              />
            )}
          </div>
          <p className={styles.author} title={book.author || 'Unknown Author'} dir="auto">
            {book.author || 'Unknown Author'}
          </p>
          {showSourceDetails && book.originalFilename && (
            <span className={styles.filename}>{book.originalFilename}</span>
          )}
          {shelfLabel && <span className={styles.filename} title={shelfLabel}>{shelfLabel}</span>}
        </div>

        <div className={styles.metaGroup}>
          <span className={styles.formatTag}>{book.sourceFormat}</span>
          <span className={`${styles.statusTag} ${getStatusClass()}`}>
            {book.readingStatus}
          </span>
          {hasRating && (
            <span className={styles.ratingTag} aria-label={`Rated ${book.userRating} out of 5`}>
              <Star size={11} fill="currentColor" aria-hidden="true" />
              <span>{book.userRating}</span>
            </span>
          )}
          {visibleTags.map((tag) => (
            <span key={tag} className={styles.tagChip} dir="auto">
              {tag}
            </span>
          ))}
          {extraTagCount > 0 && <span className={styles.tagOverflow}>+{extraTagCount}</span>}
          <span className={styles.activityDate}>
            <Clock size={12} aria-hidden="true" />
            <span>{activityLabel}</span>
          </span>
        </div>

        {showProgressBar && (
          <div className={styles.progressRow}>
            <div className={styles.progressTrack} aria-hidden="true">
              <div
                className={`${styles.progressFill} ${isCompleted ? styles.progressFillCompleted : ''}`}
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <span className={styles.progressText}>{progressPercent}% read</span>
          </div>
        )}
      </div>

      {actions && !selectionMode && (
        <div className={styles.actionsCol}>
          <BookActionButton book={book} actions={actions} buttonClassName={styles.menuButton}
            dropdownClassName={styles.dropdown} iconSize={17} />
        </div>
      )}
      </div>
    </div>
  );
});
