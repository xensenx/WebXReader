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

export function hasNativeContextMenu(target: Element) {
  return Boolean(target.closest(
    'a[href], button, input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])',
  )) || (target instanceof HTMLElement && target.isContentEditable);
}
