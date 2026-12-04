/**
 * BookList component for list view in the library.
 */

import { useState, useRef, useEffect, type MouseEvent } from 'react';
import {
  MoreVertical,
  Layers,
  Info,
  Star,
  CheckCircle,
  Archive,
  Download,
  Trash2,
  Check,
  Clock,
} from 'lucide-react';
import type { BookItemProps } from './book-item-props';
import { formatDate } from '../../utils';
import { BookCoverImage } from './BookCoverImage';
import styles from './BookList.module.css';

const MAX_LIST_TAGS = 2;

export function BookList({
  book,
  progress,
  onOpen,
  actions,
  volumeLabel,
  selectionMode,
  selected,
  selectionIndex,
  showSourceDetails,
  onToggleSelection,
  isDragging,
  onPointerDown,
  shouldSuppressClick,
}: BookItemProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    function handleClickOutside(e: globalThis.MouseEvent) {
      if (
        menuRef.current &&
        !menuRef.current.contains(e.target as Node) &&
        buttonRef.current &&
        !buttonRef.current.contains(e.target as Node)
      ) {
        setMenuOpen(false);
      }
    }
    if (menuOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [menuOpen]);

  useEffect(() => {
    if (selectionMode) setMenuOpen(false);
  }, [selectionMode]);

  const handleMenuClick = (e: MouseEvent) => {
    e.stopPropagation();
    setMenuOpen((prev) => !prev);
  };

  const handleAction = (e: MouseEvent, action: () => void) => {
    e.stopPropagation();
    setMenuOpen(false);
    action();
  };

  const handleRowClick = () => {
    if (shouldSuppressClick?.()) return;
    if (selectionMode) {
      onToggleSelection?.(book.id);
      return;
    }
    onOpen(book.id);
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
      className={`${styles.row} ${selected ? styles.rowSelected : ''} ${isDragging ? styles.rowDragging : ''} ${showSourceDetails ? styles.sourceDetails : ''}`}
      data-book-id={book.id}
      onPointerDown={onPointerDown}
      onClick={handleRowClick}
      onContextMenu={(e) => e.preventDefault()}
      role={selectionMode ? 'checkbox' : 'button'}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleRowClick();
        }
      }}
      aria-label={`${book.title} by ${book.author || 'Unknown'}${showSourceDetails && book.originalFilename ? `, ${book.originalFilename}` : ''}`}
      aria-checked={selectionMode ? selected : undefined}
      aria-description={selectionIndex === undefined ? undefined : `Selection position ${selectionIndex}`}
    >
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
          <button
            ref={buttonRef}
            className={styles.menuButton}
            onClick={handleMenuClick}
            aria-label={`Actions for ${book.title}`}
            aria-expanded={menuOpen}
            type="button"
          >
            <MoreVertical size={17} aria-hidden="true" />
          </button>
        </div>
      )}

      {actions && menuOpen && !selectionMode && (
        <div ref={menuRef} className={styles.dropdown} role="menu">
          <button
            className={styles.menuItem}
            onClick={(e) => handleAction(e, () => {
              buttonRef.current?.focus();
              actions.onAddToSeries(book.id);
            })}
            role="menuitem"
            type="button"
          >
            <Layers size={14} />
            <span>Add to series</span>
          </button>

          <button
            className={styles.menuItem}
            onClick={(e) => handleAction(e, () => actions.onEdit(book))}
            role="menuitem"
            type="button"
          >
            <Info size={14} />
            <span>Edit Details</span>
          </button>

          <button
            className={styles.menuItem}
            onClick={(e) => handleAction(e, () => actions.onToggleFavorite(book.id))}
            role="menuitem"
            type="button"
          >
            <Star
              size={14}
              fill={book.favorite ? '#f59e0b' : 'none'}
              color={book.favorite ? '#f59e0b' : 'currentColor'}
            />
            <span>{book.favorite ? 'Remove Favorite' : 'Favorite'}</span>
          </button>

          <button
            className={styles.menuItem}
            onClick={(e) =>
              handleAction(e, () =>
                actions.onUpdateStatus(
                  book.id,
                  isCompleted ? 'unread' : 'completed'
                )
              )
            }
            role="menuitem"
            type="button"
          >
            <CheckCircle size={14} />
            <span>
              {isCompleted
                ? 'Mark as Unread'
                : 'Mark as Completed'}
            </span>
          </button>

          <button
            className={styles.menuItem}
            onClick={(e) => handleAction(e, () => actions.onToggleArchive(book.id))}
            role="menuitem"
            type="button"
          >
            <Archive size={14} />
            <span>{book.archived ? 'Unarchive' : 'Archive'}</span>
          </button>

          <button
            className={styles.menuItem}
            onClick={(e) => handleAction(e, () => actions.onExport(book.id))}
            role="menuitem"
            type="button"
          >
            <Download size={14} />
            <span>Export File</span>
          </button>

          <div className={styles.menuDivider} />

          <button
            className={`${styles.menuItem} ${styles.menuItemDanger}`}
            onClick={(e) => handleAction(e, () => actions.onDelete(book))}
            role="menuitem"
            type="button"
          >
            <Trash2 size={14} />
            <span>Delete</span>
          </button>
        </div>
      )}
    </div>
  );
}
