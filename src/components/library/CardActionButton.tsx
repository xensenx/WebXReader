import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { MoreVertical } from 'lucide-react';
import { MenuItems } from '../common/MenuItems';
import { claimMenu, focusFirst, moveMenuFocus, type MenuEntry } from '../common/menu-items';
import menuStyles from '../common/MenuItems.module.css';

export function CardActionButton({ label, getEntries, buttonClassName, dropdownClassName, iconSize }: {
  label: string;
  getEntries: () => MenuEntry[];
  buttonClassName: string;
  dropdownClassName: string;
  iconSize: number;
}) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!host) return;
    const dismiss = () => setHost(null);
    const closeOutside = (event: Event) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target)) dismiss();
    };
    const release = claimMenu(dismiss);
    if (menuRef.current) focusFirst(menuRef.current);
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    document.addEventListener('contextmenu', dismiss);
    return () => {
      release();
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
      document.removeEventListener('contextmenu', dismiss);
    };
  }, [host]);

  function closeAndFocus() {
    setHost(null);
    buttonRef.current?.focus({ preventScroll: true });
  }

  function onEscape(event: KeyboardEvent) {
    if (event.key === 'Escape' && host) {
      event.stopPropagation();
      event.preventDefault();
      closeAndFocus();
    }
  }

  return (
    <>
      <button
        ref={buttonRef}
        className={buttonClassName}
        onClick={(event) => {
          event.stopPropagation();
          setHost(host ? null : event.currentTarget.closest<HTMLElement>('[data-book-id], [data-shelf-id]'));
        }}
        onKeyDown={onEscape}
        aria-label={label}
        aria-expanded={Boolean(host)}
        aria-haspopup="menu"
        type="button"
      >
        <MoreVertical size={iconSize} aria-hidden="true" />
      </button>
      {host && createPortal(
        <div ref={menuRef} className={`${menuStyles.surface} ${dropdownClassName}`} role="menu"
          aria-label={label} tabIndex={-1} onKeyDown={(event) => {
            if (moveMenuFocus(event.currentTarget, event.key, event.target)) {
              event.preventDefault();
              event.stopPropagation();
            } else {
              onEscape(event);
            }
          }} onClick={(event) => event.stopPropagation()}>
          <MenuItems entries={getEntries()} tabIndex={0} onActivate={(item) => {
            closeAndFocus();
            item.action?.();
          }} />
        </div>,
        host,
      )}
    </>
  );
}
