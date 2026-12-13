import { Check, ChevronRight } from 'lucide-react';
import type { MenuEntry, MenuItem } from './menu-items';
import styles from './MenuItems.module.css';

interface MenuItemsProps {
  entries: readonly MenuEntry[];
  expanded?: HTMLElement;
  submenuId?: string;
  tabIndex?: number;
  onActivate: (item: MenuItem, button: HTMLButtonElement, byKeyboard: boolean) => void;
  onHover?: (item: MenuItem, button: HTMLButtonElement) => void;
  onHoverEnd?: () => void;
}

export function MenuItems({ entries, expanded, submenuId, tabIndex = -1, onActivate, onHover, onHoverEnd }: MenuItemsProps) {
  return entries.map((item, index) => 'separator' in item
    ? <div key={index} className={styles.divider} role="separator" />
    : (
      <button
        key={item.label}
        className={`${styles.item} ${item.danger ? styles.danger : ''}`}
        data-menu-item={index}
        role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
        aria-checked={item.checked}
        aria-disabled={item.disabled || undefined}
        aria-haspopup={item.submenu ? 'menu' : undefined}
        aria-expanded={item.submenu ? expanded?.dataset.menuItem === String(index) : undefined}
        aria-controls={expanded?.dataset.menuItem === String(index) ? submenuId : undefined}
        tabIndex={tabIndex}
        type="button"
        onPointerEnter={(event) => onHover?.(item, event.currentTarget)}
        onPointerLeave={onHoverEnd}
        onClick={(event) => {
          event.stopPropagation();
          if (!item.disabled) onActivate(item, event.currentTarget, event.detail === 0);
        }}
      >
        {item.icon}
        <span className={styles.label}>{item.label}</span>
        {item.submenu && <ChevronRight size={14} aria-hidden="true" />}
        {item.checked && <Check className={styles.check} size={14} aria-hidden="true" />}
      </button>
    ));
}
