import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft } from 'lucide-react';
import { MenuItems } from './MenuItems';
import { claimMenu, type MenuEntry, type MenuItem } from './menu-items';
import itemStyles from './MenuItems.module.css';
import styles from './ContextMenu.module.css';

interface MenuPoint {
  x: number;
  y: number;
}

interface ContextMenuProps {
  label: string;
  entries: readonly MenuEntry[];
  point: MenuPoint;
  origin: HTMLElement;
  invokedByKeyboard: boolean;
  onDismiss: () => void;
}

const VIEWPORT_MARGIN = 4;
const HOVER_DELAY = 160;
const SUBMENU_DISMISS_DELAY = 200;
const KEYBOARD_MENU_KEYS = new Set(['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab', 'Enter', ' ']);

function menuButtons(menu: HTMLDivElement) {
  return [...menu.querySelectorAll<HTMLButtonElement>(':scope > button:not([aria-disabled="true"])')];
}

function focusFirst(menu: HTMLDivElement) {
  menu.removeAttribute('data-pointer-focus');
  (menuButtons(menu)[0] ?? menu).focus({ preventScroll: true });
}

function focusPane(menu: HTMLDivElement) {
  menu.setAttribute('data-pointer-focus', '');
  menu.focus({ preventScroll: true });
}

type OpeningFocus = 'item' | 'pane' | 'keep';

interface MenuPaneProps {
  id?: string;
  label: string;
  entries: readonly MenuEntry[];
  anchor: MenuPoint | HTMLButtonElement;
  openingFocus: OpeningFocus;
  onAction: (action: () => void, byKeyboard: boolean) => void;
  onDismiss: (restoreFocus: boolean) => void;
  onBack?: (byKeyboard: boolean) => void;
  onEnter?: () => void;
  onLeave?: () => void;
}

function MenuPane({ id, label, entries, anchor, openingFocus, onAction, onDismiss, onBack, onEnter, onLeave }: MenuPaneProps) {
  const paneRef = useRef<HTMLDivElement>(null);
  const [child, setChild] = useState<{ button: HTMLButtonElement; item: MenuItem; openingFocus: OpeningFocus }>();
  const [stacked, setStacked] = useState(false);
  const childId = useId();
  const hoverTimer = useRef(0);
  const cancelHover = () => window.clearTimeout(hoverTimer.current);

  useLayoutEffect(() => cancelHover, []);

  useLayoutEffect(() => {
    const pane = paneRef.current!;
    const viewport = window.visualViewport;
    const minX = (viewport?.offsetLeft ?? 0) + VIEWPORT_MARGIN;
    const minY = (viewport?.offsetTop ?? 0) + VIEWPORT_MARGIN;
    const maxX = minX + (viewport?.width ?? (document.documentElement.clientWidth || window.innerWidth)) - 2 * VIEWPORT_MARGIN;
    const maxY = minY + (viewport?.height ?? (document.documentElement.clientHeight || window.innerHeight)) - 2 * VIEWPORT_MARGIN;
    pane.style.minWidth = `min(176px, ${maxX - minX}px)`;
    pane.style.maxWidth = `${maxX - minX}px`;
    pane.style.maxHeight = `${maxY - minY}px`;
    const { width, height } = pane.getBoundingClientRect();
    const parent = anchor instanceof HTMLElement ? anchor.closest<HTMLDivElement>('[role="menu"]') : null;
    let coverParent = false;
    let x: number;
    let y: number;

    if (anchor instanceof HTMLElement && parent) {
      const row = anchor.getBoundingClientRect();
      const bounds = parent.getBoundingClientRect();
      coverParent = bounds.right + width > maxX && bounds.left - width < minX;
      x = coverParent ? bounds.left : bounds.right + width <= maxX ? bounds.right : bounds.left - width;
      y = coverParent ? bounds.top : row.top;
    } else if (!(anchor instanceof HTMLElement)) {
      x = anchor.x + width <= maxX ? anchor.x : anchor.x - width;
      y = anchor.y + height <= maxY ? anchor.y : anchor.y - height;
    } else {
      return;
    }

    pane.style.left = `${Math.max(minX, Math.min(x, maxX - width))}px`;
    pane.style.top = `${Math.max(minY, Math.min(y, maxY - height))}px`;
    if (openingFocus === 'item') focusFirst(pane);
    else if (openingFocus === 'pane' || coverParent) focusPane(pane);
    if (parent) {
      parent.inert = coverParent;
      parent.toggleAttribute('data-covered', coverParent);
    }
    setStacked(coverParent);
    return () => {
      parent?.removeAttribute('data-covered');
      if (parent) parent.inert = false;
    };
  }, [anchor, openingFocus, stacked]);

  function openChild(item: MenuItem, button: HTMLButtonElement, openingFocus: OpeningFocus) {
    if (child?.button === button) {
      const childPane = document.getElementById(childId);
      if (childPane instanceof HTMLDivElement) {
        if (openingFocus === 'item') focusFirst(childPane);
        else if (openingFocus === 'pane') focusPane(childPane);
      }
      return;
    }
    setChild({ button, item, openingFocus });
  }

  function closeChild(byKeyboard: boolean) {
    cancelHover();
    if (child) {
      const parent = paneRef.current!;
      parent.inert = false;
      parent.removeAttribute('data-covered');
      if (byKeyboard) child.button.focus({ preventScroll: true });
      else if (!parent.contains(document.activeElement)) focusPane(parent);
      setChild(undefined);
    }
  }

  function dismissChildAfterHover() {
    cancelHover();
    if (child) hoverTimer.current = window.setTimeout(() => closeChild(false), SUBMENU_DISMISS_DELAY);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const pane = event.currentTarget;
    const buttons = menuButtons(pane);
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const button = buttons[index];
    const entry = button ? entries[Number(button.dataset.menuItem)] : undefined;
    cancelHover();
    onEnter?.();
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
      case 'Home':
      case 'End': {
        const last = buttons.length - 1;
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
          : event.key === 'ArrowDown' ? (index === last ? 0 : index + 1) : (index <= 0 ? last : index - 1);
        setChild(undefined);
        buttons[next]?.focus();
        break;
      }
      case 'ArrowRight':
        if (entry && 'submenu' in entry && entry.submenu) openChild(entry, button, 'item');
        break;
      case 'ArrowLeft':
        onBack?.(true);
        break;
      case 'Escape':
        if (onBack) onBack(true);
        else onDismiss(true);
        break;
      case 'Tab':
        onDismiss(true);
        event.stopPropagation();
        return;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <>
      <div
        ref={paneRef}
        id={id}
        role="menu"
        aria-label={label}
        className={`${itemStyles.surface} ${styles.pane}`}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onPointerEnter={onEnter}
        onPointerLeave={onLeave}
        onScroll={() => closeChild(false)}
      >
        <MenuItems
          entries={entries}
          expanded={child?.button}
          submenuId={childId}
          onActivate={(item, button, byKeyboard) => {
            cancelHover();
            if (item.submenu) openChild(item, button, byKeyboard ? 'item' : 'pane');
            else if (item.action) onAction(item.action, byKeyboard);
          }}
          onHover={(item, button) => {
            cancelHover();
            if (child?.button === button) return;
            if (item.submenu && !item.disabled) {
              hoverTimer.current = window.setTimeout(() => {
                closeChild(false);
                openChild(item, button, 'keep');
              }, HOVER_DELAY);
            } else {
              dismissChildAfterHover();
            }
          }}
          onHoverEnd={dismissChildAfterHover}
        />
        {stacked && (
          <button className={itemStyles.item} type="button" role="menuitem" tabIndex={-1}
            onClick={(event) => onBack?.(event.detail === 0)}>
            <ChevronLeft size={14} aria-hidden="true" /> Back
          </button>
        )}
      </div>
      {child?.item.submenu && (
        <MenuPane
          key={child.item.label}
          id={childId}
          anchor={child.button}
          label={child.item.label}
          entries={child.item.submenu}
          openingFocus={child.openingFocus}
          onAction={onAction}
          onDismiss={onDismiss}
          onBack={closeChild}
          onEnter={() => { cancelHover(); onEnter?.(); }}
          onLeave={() => { dismissChildAfterHover(); onLeave?.(); }}
        />
      )}
    </>
  );
}

export function ContextMenu({ label, entries, point, origin, invokedByKeyboard, onDismiss }: ContextMenuProps) {
  const layerRef = useRef<HTMLDivElement>(null);
  const usingKeyboard = useRef(invokedByKeyboard);

  const dismiss = useCallback((restoreFocus: boolean) => {
    onDismiss();
    if (restoreFocus && usingKeyboard.current && origin.isConnected) origin.focus({ preventScroll: true });
  }, [onDismiss, origin]);

  useLayoutEffect(() => {
    const outside = (event: Event) => !(event.target instanceof Node) || !layerRef.current?.contains(event.target);
    const close = () => dismiss(false);
    const closeOutside = (event: Event) => { if (outside(event)) close(); };
    let dismissPointer: number | null = null;
    let releaseTimer = 0;

    // Consume the entire dismissal click so a card underneath cannot open or start a drag.
    const onPointerDown = (event: PointerEvent) => {
      if (!outside(event) || event.button === 2) return;
      event.preventDefault();
      event.stopPropagation();
      dismissPointer = event.pointerId;
    };
    const onPointerUp = (event: PointerEvent) => {
      if (dismissPointer === null || dismissPointer !== event.pointerId) return;
      event.stopPropagation();
      releaseTimer = window.setTimeout(close, 0);
    };
    const onClick = (event: MouseEvent) => {
      if (event.button === 2 || (dismissPointer === null && !outside(event))) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (dismissPointer !== null && dismissPointer === event.pointerId) close();
    };

    const release = claimMenu(close);
    const viewport = window.visualViewport;
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('auxclick', onClick, true);
    window.addEventListener('contextmenu', closeOutside, true);
    window.addEventListener('focusin', closeOutside, true);
    window.addEventListener('scroll', closeOutside, true);
    window.addEventListener('dragenter', close, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    viewport?.addEventListener('resize', close);
    viewport?.addEventListener('scroll', close);

    return () => {
      release();
      window.clearTimeout(releaseTimer);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('auxclick', onClick, true);
      window.removeEventListener('contextmenu', closeOutside, true);
      window.removeEventListener('focusin', closeOutside, true);
      window.removeEventListener('scroll', closeOutside, true);
      window.removeEventListener('dragenter', close, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
      viewport?.removeEventListener('resize', close);
      viewport?.removeEventListener('scroll', close);
    };
  }, [dismiss]);

  return createPortal(
    <div
      ref={layerRef}
      onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onKeyDownCapture={(event) => {
        if (KEYBOARD_MENU_KEYS.has(event.key)) usingKeyboard.current = true;
      }}
    >
      <MenuPane
        label={label}
        entries={entries}
        anchor={point}
        openingFocus={invokedByKeyboard ? 'item' : 'pane'}
        onAction={(action, byKeyboard) => { dismiss(byKeyboard); action(); }}
        onDismiss={dismiss}
      />
    </div>,
    document.body,
  );
}
