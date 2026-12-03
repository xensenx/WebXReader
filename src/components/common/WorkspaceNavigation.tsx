import type { Ref } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  ArrowRight,
  BarChart3,
  BookMarked,
  BookOpen,
  ExternalLink,
  FileText,
  Info,
  Layers,
  PanelBottomOpen,
  Settings,
  ShieldCheck,
} from 'lucide-react';
import { getAppNavigationState, getAppTab } from '../../app/navigation';
import { PRIVACY_PATH, TERMS_PATH, WELCOME_PATH } from '../../app/legal';
import type { LibraryBook } from '../../hooks/useBooks';
import { BookCoverImage } from '../library/BookCoverImage';
import { Button } from './Button';
import { IncognitoIcon } from './IncognitoIcon';
import { KoFiIcon } from './KoFiIcon';
import styles from './WorkspaceNavigation.module.css';

const primary = [
  { path: '/', label: 'Library', icon: <BookOpen size={18} /> },
  { path: '/series', label: 'Series', icon: <Layers size={18} /> },
  { path: '/stats', label: 'Stats', icon: <BarChart3 size={18} /> },
  { path: '/private-mode', label: 'Private mode', icon: <IncognitoIcon size={18} /> },
];

const secondary = [
  { path: '/settings', label: 'Settings', icon: <Settings size={18} /> },
  { path: PRIVACY_PATH, label: 'Privacy Policy', icon: <ShieldCheck size={18} /> },
  { path: TERMS_PATH, label: 'Terms of Use', icon: <FileText size={18} /> },
  { path: '/about', label: 'About', icon: <Info size={18} /> },
];

interface WorkspaceNavigationProps {
  collapsed?: boolean;
  onNavigate?: () => void;
  onDonate: () => void;
  donateRef?: Ref<HTMLButtonElement>;
  retractedBook?: LibraryBook;
  onResumeBook?: () => void;
  onRestoreStrip?: () => void;
  retractHighlight?: boolean;
}

export function WorkspaceNavigation({
  collapsed,
  onNavigate,
  onDonate,
  donateRef,
  retractedBook,
  onResumeBook,
  onRestoreStrip,
  retractHighlight = false,
}: WorkspaceNavigationProps) {
  const { pathname } = useLocation();
  const activeTab = pathname === WELCOME_PATH ? '/' : getAppTab(pathname);
  const resumeProgress = retractedBook && Number.isFinite(retractedBook.readingProgress) && retractedBook.readingProgress > 0
    ? Math.min(1, retractedBook.readingProgress)
    : undefined;

  function links(destinations: typeof primary, isPrimary: boolean) {
    return destinations.map(({ path, label, icon }) => {
      const active = (isPrimary ? activeTab : pathname) === path;
      return (
        <Link
          key={path}
          to={path}
          state={isPrimary ? undefined : getAppNavigationState(pathname)}
          className={styles.item}
          aria-current={active ? 'page' : undefined}
          title={collapsed ? label : undefined}
          onClick={(event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
            if (pathname === path) event.preventDefault();
            onNavigate?.();
          }}
        >
          <span className={styles.icon} aria-hidden="true">{icon}</span>
          <span className={styles.label}>{label}</span>
        </Link>
      );
    });
  }

  return (
    <nav className={styles.navigation} aria-label="Main navigation" data-collapsed={collapsed || undefined}>
      <div className={styles.group}>{links(primary, true)}</div>
      <div className={styles.group}>
        {links(secondary, false)}
        <button
          className={styles.item}
          onClick={onDonate}
          ref={donateRef}
          type="button"
          aria-haspopup="dialog"
          title={collapsed ? 'Donate' : undefined}
        >
          <span className={`${styles.icon} ${styles.donateIcon}`} aria-hidden="true"><KoFiIcon /></span>
          <span className={styles.label}>Donate</span>
        </button>
      </div>

      {retractedBook && (
        <div className={styles.resumeDock}>
          {collapsed ? (
            <button
              type="button"
              className={`${styles.item} ${styles.collapsedResumeItem}`}
              data-highlight={retractHighlight || undefined}
              onClick={onRestoreStrip}
              title={`Show Continue Reading bar: ${retractedBook.title}`}
              aria-label={`Show Continue Reading bar: ${retractedBook.title}`}
            >
              <span className={styles.icon} aria-hidden="true">
                <BookMarked size={18} />
              </span>
              <span className={styles.label}>Continue Reading</span>
            </button>
          ) : (
            <section
              className={styles.resumeCard}
              aria-label="Continue Reading"
              data-highlight={retractHighlight || undefined}
            >
              <div className={styles.resumeCardHeader}>
                <span className={styles.resumeEyebrow}>Continue reading</span>
                <button
                  type="button"
                  className={styles.restoreButton}
                  onClick={() => {
                    onRestoreStrip?.();
                    onNavigate?.();
                  }}
                  title="Restore bottom Continue Reading bar"
                  aria-label="Restore bottom Continue Reading bar"
                >
                  <PanelBottomOpen size={15} aria-hidden="true" />
                </button>
              </div>

              <div className={styles.resumeCoverWrap}>
                <BookCoverImage
                  book={retractedBook}
                  alt=""
                  className={styles.resumeCover}
                  placeholder={
                    <span className={styles.resumePlaceholder} aria-hidden="true">
                      <BookOpen size={24} />
                    </span>
                  }
                />
                {resumeProgress !== undefined && (
                  <span className={styles.resumeProgressTrack} aria-hidden="true">
                    <span
                      className={styles.resumeProgressFill}
                      style={{ width: `${resumeProgress * 100}%` }}
                    />
                  </span>
                )}
              </div>

              <div className={styles.resumeMeta}>
                <div className={styles.resumeTitle} title={retractedBook.title} dir="auto">
                  {retractedBook.title}
                </div>
                {retractedBook.author && (
                  <div className={styles.resumeAuthor} title={retractedBook.author} dir="auto">
                    {retractedBook.author}
                  </div>
                )}
              </div>

              <Button
                type="button"
                size="sm"
                variant="primary"
                className={styles.resumeAction}
                icon={<ArrowRight size={14} />}
                onClick={() => {
                  onResumeBook?.();
                  onNavigate?.();
                }}
              >
                Resume
              </Button>
            </section>
          )}
        </div>
      )}
    </nav>
  );
}

export function DonationDetails({ onSupport }: { onSupport: () => void }) {
  return (
    <div className={styles.donateDetails}>
      <p>WebXReader is 100% free and open source. A small donation helps fund development and maintenance.</p>
      <p>Ko-fi allows guest donations, so no sign-up is needed.</p>
      <a href="https://ko-fi.com/xensenx" onClick={onSupport}>
        Support on Ko-fi <ExternalLink size={15} aria-hidden="true" />
      </a>
    </div>
  );
}
