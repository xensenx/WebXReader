import { BookOpen, Play, X } from 'lucide-react';
import type { LibraryBook } from '../../hooks/useBooks';
import { BookCoverImage } from './BookCoverImage';
import styles from './ContinueReadingStrip.module.css';

export type ContinueReadingTransition = 'idle' | 'retracting' | 'restoring';

interface ContinueReadingStripProps {
  book: LibraryBook;
  onResume: () => void;
  onRetract: () => void;
  transitionState?: ContinueReadingTransition;
}

export function ContinueReadingStrip({
  book,
  onResume,
  onRetract,
  transitionState = 'idle',
}: ContinueReadingStripProps) {
  const progress = Number.isFinite(book.readingProgress) && book.readingProgress > 0
    ? Math.min(1, book.readingProgress)
    : undefined;
  const isRetracting = transitionState === 'retracting';

  return (
    <footer
      className={styles.strip}
      aria-label="Continue Reading"
      data-transition={transitionState === 'idle' ? undefined : transitionState}
      aria-hidden={isRetracting || undefined}
      inert={isRetracting}
    >
      {progress !== undefined && (
        <span
          className={styles.progress}
          style={{ width: `${progress * 100}%` }}
          role="progressbar"
          aria-label="Reading progress"
          aria-valuenow={Math.round(progress * 100)}
        />
      )}

      <div className={styles.spacer} aria-hidden="true" />

      <div className={styles.center}>
        <BookCoverImage
          book={book}
          alt=""
          className={styles.cover}
          placeholder={
            <span className={styles.placeholder} aria-hidden="true">
              <BookOpen size={18} />
            </span>
          }
        />
        <div className={styles.details}>
          <div className={styles.title} title={book.title} dir="auto">{book.title}</div>
          {book.author && (
            <div className={styles.author} title={book.author} dir="auto">{book.author}</div>
          )}
        </div>
        <button
          type="button"
          className={styles.playButton}
          onClick={onResume}
          title="Resume reading"
          aria-label="Resume reading"
          tabIndex={isRetracting ? -1 : undefined}
        >
          <Play size={14} fill="currentColor" aria-hidden="true" />
        </button>
      </div>

      <div className={styles.end}>
        {progress !== undefined && (
          <span className={styles.percentage} aria-hidden="true">
            {Math.round(progress * 100)}%
          </span>
        )}
        <button
          type="button"
          className={styles.retract}
          onClick={onRetract}
          title="Hide Continue Reading bar"
          aria-label="Hide Continue Reading bar"
          tabIndex={isRetracting ? -1 : undefined}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </footer>
  );
}
