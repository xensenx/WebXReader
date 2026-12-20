import { useState, type ReactNode, type Ref } from 'react';
import {
  ExternalLink,
  Menu,
  LockKeyhole,
  PanelLeftClose,
  PanelLeftOpen,
  SlidersHorizontal,
} from 'lucide-react';
import { endLogoDrag, startLogoDrag } from '../../features/easter-egg/logo-drag';
import { Modal } from './Modal';
import { TooltipButton } from './TooltipButton';
import styles from './MainPageHeader.module.css';

interface MainPageHeaderProps {
  mobile: boolean;
  expanded: boolean;
  navigationId: string;
  onToggleNavigation: () => void;
  toggleRef: Ref<HTMLButtonElement>;
  pageTitle?: string;
  showBrand?: boolean;
  dialogClassName?: string;
  search?: ReactNode;
  searchLabel?: string;
  actions?: ReactNode;
  toolsExpanded?: boolean;
  toolsId?: string;
  onToggleTools?: () => void;
  onLockAndExit?: () => void;
  toolsToggleRef?: Ref<HTMLButtonElement>;
  toolsHasActiveFilters?: boolean;
  toolsHasSelectedBooks?: boolean;
}

export function MainPageHeader({
  mobile,
  expanded,
  navigationId,
  onToggleNavigation,
  toggleRef,
  pageTitle,
  showBrand = true,
  dialogClassName,
  search,
  searchLabel = 'Search',
  actions,
  toolsExpanded = false,
  toolsId,
  onToggleTools,
  onLockAndExit,
  toolsToggleRef,
  toolsHasActiveFilters = false,
  toolsHasSelectedBooks = false,
}: MainPageHeaderProps) {
  const [betaOpen, setBetaOpen] = useState(false);
  const ToggleIcon = mobile ? Menu : expanded ? PanelLeftClose : PanelLeftOpen;
  const navigationLabel = mobile ? 'Open menu' : expanded ? 'Collapse sidebar' : 'Expand sidebar';
  const toolsLabel = toolsExpanded
    ? 'Close tools'
    : toolsHasActiveFilters
      ? 'Open tools (filters active)'
      : 'Open tools';
  const showToolsDot = !toolsExpanded && (toolsHasActiveFilters || toolsHasSelectedBooks);

  return (
    <header className={styles.header} data-private-lock={onLockAndExit ? true : undefined}>
      <div className={styles.leading}>
        <button
          ref={toggleRef}
          className={styles.toggle}
          onClick={onToggleNavigation}
          title={navigationLabel}
          aria-label={navigationLabel}
          aria-expanded={expanded}
          aria-controls={navigationId}
          aria-haspopup={mobile ? 'dialog' : undefined}
          type="button"
        >
          <ToggleIcon size={18} aria-hidden="true" />
        </button>

        {pageTitle ? (
          <h1 className={styles.pageTitle}>{pageTitle}</h1>
        ) : showBrand && (
          <div className={styles.brand}>
            <img
              src={`${import.meta.env.BASE_URL}webxreader.svg`}
              alt=""
              width={28}
              height={20}
              className={styles.brandLogo}
              draggable
              onDragStart={(event) => startLogoDrag(event.dataTransfer)}
              onDragEnd={endLogoDrag}
            />
            <span className={styles.brandName}>WebXReader</span>
            <button
              className={styles.betaBadge}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={betaOpen}
              onClick={() => setBetaOpen(true)}
            >
              Beta
            </button>
          </div>
        )}
      </div>

      {search && (
        <div className={styles.search} role="search" aria-label={searchLabel}>
          {search}
        </div>
      )}

      {(actions || onToggleTools || onLockAndExit) && (
        <div className={styles.actions}>
          {actions}
          {onLockAndExit && <TooltipButton className={styles.toggle} alignEnd label="Lock and exit Private Mode"
            tooltip="Lock and exit — Press Esc twice to lock and exit Private Mode." onClick={onLockAndExit}>
            <LockKeyhole size={18} aria-hidden="true" />
          </TooltipButton>}
          {onToggleTools && (
            <button
              ref={toolsToggleRef}
              className={styles.toggle}
              onClick={onToggleTools}
              title={toolsLabel}
              aria-label={toolsLabel}
              aria-description={!toolsExpanded && toolsHasSelectedBooks ? 'Books selected' : undefined}
              aria-expanded={toolsExpanded}
              aria-controls={toolsExpanded ? toolsId : undefined}
              type="button"
            >
              <SlidersHorizontal size={18} aria-hidden="true" />
              {showToolsDot && <span className={styles.toolsBadgeDot} aria-hidden="true" />}
            </button>
          )}
        </div>
      )}

      <Modal isOpen={betaOpen} onClose={() => setBetaOpen(false)} title="WebXReader Beta" className={dialogClassName}>
        <div className={styles.betaDetails}>
          <p><strong>This app is still a work in progress!</strong></p>
          <p>Many planned features are still being built, and we’re continuing to improve the reading experience.</p>
          <a href="https://github.com/xensenx/WebXReader/issues" target="_blank" rel="noreferrer">
            Report an issue on GitHub <ExternalLink size={15} aria-hidden="true" />
          </a>
          <div className={styles.betaContributing}>
            <p><strong>Contributors are welcome!</strong></p>
            <a href="https://github.com/xensenx/WebXReader/blob/main/CONTRIBUTING.md" target="_blank" rel="noreferrer">
              Read the contributing guide <ExternalLink size={15} aria-hidden="true" />
            </a>
          </div>
        </div>
      </Modal>
    </header>
  );
}
