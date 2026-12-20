/**
 * Modal dialog component.
 * Uses portal-based overlay with focus trap, backdrop click, and Escape key support.
 */

import React, { useContext, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import styles from './Modal.module.css';
import { OverlayThemeContext } from './overlay-theme';

type ModalSize = 'sm' | 'md' | 'lg' | 'xl';

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  titleAddon?: React.ReactNode;
  children: React.ReactNode;
  size?: ModalSize;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  placement?: 'start' | 'end';
  id?: string;
  closeLabel?: string;
  restoreScroll?: boolean;
  className?: string;
}

const FOCUSABLE_SELECTORS =
  'a[href], button:not([disabled]), summary, textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isElementFocusable(el: HTMLElement, container: HTMLElement): boolean {
  if (el.getAttribute('tabindex') === '-1') return false;
  if (el.hasAttribute('disabled') || el.closest('[hidden], [inert]')) return false;

  const closedDetails = el.closest('details:not([open])');
  if (closedDetails && (el.tagName !== 'SUMMARY' || el.parentElement !== closedDetails)) {
    return false;
  }

  if (window.getComputedStyle(el).visibility === 'hidden') return false;
  for (let node: HTMLElement | null = el; node && node !== container; node = node.parentElement) {
    if (window.getComputedStyle(node).display === 'none') return false;
  }

  if (el instanceof HTMLInputElement && el.type === 'radio' && el.name) {
    const scope = el.form ?? container;
    const checked = Array.from(scope.querySelectorAll<HTMLInputElement>('input[type="radio"]')).find(
      (radio) => radio.name === el.name && !radio.disabled && radio.checked
    );
    if (checked) return el === checked;
  }

  return true;
}

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS)).filter((el) =>
    isElementFocusable(el, container)
  );
}

let bodyScrollLockCount = 0;
let previousBodyOverflow = '';

export function Modal({
  isOpen, onClose, title, titleAddon, children, size = 'md', initialFocusRef, returnFocusRef,
  placement, id, closeLabel = 'Close dialog', restoreScroll = true, className,
}: ModalProps) {
  const overlayTheme = useContext(OverlayThemeContext);
  const overlayRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  // Save and restore focus
  useEffect(() => {
    if (isOpen) {
      previousFocusRef.current = returnFocusRef?.current ?? document.activeElement as HTMLElement;
    } else if (previousFocusRef.current) {
      previousFocusRef.current.focus({ preventScroll: true });
      previousFocusRef.current = null;
    }
  }, [isOpen, returnFocusRef]);

  useEffect(() => {
    if (!isOpen) return;
    const focusFrame = requestAnimationFrame(() => {
      const target = initialFocusRef?.current;
      if (target) target.focus();
      else if (!contentRef.current?.contains(document.activeElement)) {
        getFocusableElements(contentRef.current)[0]?.focus();
      }
    });
    return () => cancelAnimationFrame(focusFrame);
  }, [isOpen, initialFocusRef, title]);

  // Lock body scroll
  useEffect(() => {
    if (isOpen) {
      const scrollY = window.scrollY;
      if (bodyScrollLockCount === 0) {
        previousBodyOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
      }
      bodyScrollLockCount += 1;
      return () => {
        bodyScrollLockCount -= 1;
        if (bodyScrollLockCount === 0) {
          document.body.style.overflow = previousBodyOverflow;
        }
        if (restoreScroll && window.scrollY !== scrollY) window.scrollTo(0, scrollY);
      };
    }
  }, [isOpen, restoreScroll]);

  // Escape key handler
  useEffect(() => {
    if (!isOpen) return;

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    }

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Focus trap (native listener captures events from portalled descendants too)
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!isOpen || !overlay) return;

    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.key !== 'Tab') return;

      const focusableElements = getFocusableElements(contentRef.current);
      if (focusableElements.length === 0) return;

      const firstElement = focusableElements[0];
      const lastElement = focusableElements[focusableElements.length - 1];

      if (e.shiftKey) {
        if (document.activeElement === firstElement || !contentRef.current?.contains(document.activeElement)) {
          e.preventDefault();
          lastElement.focus();
        }
      } else if (document.activeElement === lastElement || !contentRef.current?.contains(document.activeElement)) {
        e.preventDefault();
        firstElement.focus();
      }
    }

    overlay.addEventListener('keydown', handleKeyDown);
    return () => overlay.removeEventListener('keydown', handleKeyDown);
  }, [isOpen]);

  // Backdrop click
  const handleBackdropClick = useCallback(
    (e: React.MouseEvent) => {
      if (e.target === overlayRef.current) {
        onClose();
      }
    },
    [onClose]
  );

  if (!isOpen) return null;

  const overlayClass = placement === 'start'
    ? `${styles.overlay} ${styles.drawerOverlay} ${styles.startOverlay}`
    : placement === 'end'
      ? `${styles.overlay} ${styles.drawerOverlay} ${styles.endOverlay}`
      : styles.overlay;

  return createPortal(
    <div
      className={[overlayClass, overlayTheme, className].filter(Boolean).join(' ')}
      ref={overlayRef}
      onClick={handleBackdropClick}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      id={id}
      tabIndex={-1}
    >
      <div
        className={`${styles.content} ${styles[size]}`}
        ref={contentRef}
      >
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <h2 className={styles.title}>{title}</h2>
            {titleAddon}
          </div>
          <button
            className={styles.closeButton}
            onClick={onClose}
            aria-label={closeLabel}
            type="button"
          >
            <X size={18} />
          </button>
        </div>
        <div className={styles.body}>{children}</div>
      </div>
    </div>,
    document.body
  );
}
