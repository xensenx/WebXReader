import type { ReactNode } from 'react';

export type MenuEntry = { separator: true } | MenuItem;

export interface MenuItem {
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  checked?: boolean;
  danger?: boolean;
  action?: () => void;
  submenu?: readonly MenuEntry[];
}

let dismissActiveMenu: (() => void) | undefined;

export function claimMenu(dismiss: () => void) {
  dismissActiveMenu?.();
  dismissActiveMenu = dismiss;
  return () => {
    if (dismissActiveMenu === dismiss) dismissActiveMenu = undefined;
  };
}

export function hasOpenPopup() {
  return Array.from(document.querySelectorAll('[role="menu"], [role="listbox"], [aria-modal="true"]'))
    .some((popup) => !popup.closest('[aria-hidden="true"], [hidden], [inert]'));
}

export function hasNativeContextMenu(target: Element) {
  return Boolean(target.closest(
    'a[href], button, input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])',
  )) || (target instanceof HTMLElement && target.isContentEditable);
}

export function menuButtons(menu: HTMLDivElement) {
  return [...menu.querySelectorAll<HTMLButtonElement>(':scope > button:not([aria-disabled="true"])')];
}

export function focusFirst(menu: HTMLDivElement) {
  menu.removeAttribute('data-pointer-focus');
  (menuButtons(menu)[0] ?? menu).focus({ preventScroll: true });
}

export function moveMenuFocus(menu: HTMLDivElement, key: string, target: EventTarget) {
  const buttons = menuButtons(menu);
  const index = buttons.indexOf(target as HTMLButtonElement);
  const last = buttons.length - 1;
  const next = key === 'Home' ? 0 : key === 'End' ? last
    : key === 'ArrowDown' ? (index === last ? 0 : index + 1)
    : key === 'ArrowUp' ? (index <= 0 ? last : index - 1) : null;
  if (next === null) return false;
  buttons[next]?.focus();
  return true;
}
