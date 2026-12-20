import { useId, useState, type ReactNode } from 'react';
import styles from './TooltipButton.module.css';

export function TooltipButton({ label, tooltip, className, alignEnd, onClick, children }: {
  label: string;
  tooltip: string;
  className?: string;
  alignEnd?: boolean;
  onClick?: () => void;
  children: ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const id = useId();
  const open = (hovered || focused) && !dismissed;
  return <span className={`${styles.anchor} ${alignEnd ? styles.end : ''}`}
    onMouseEnter={() => { setDismissed(false); setHovered(true); }}
    onMouseLeave={() => { setHovered(false); setDismissed(false); }}>
    <button type="button" className={className} aria-label={label} aria-describedby={open ? id : undefined}
      onClick={onClick} onFocus={() => { setDismissed(false); setFocused(true); }}
      onBlur={() => { setFocused(false); setDismissed(false); }} onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          event.nativeEvent.stopPropagation();
          setDismissed(true);
        }
      }}>
      {children}
    </button>
    {open && <span id={id} role="tooltip" className={styles.tooltip}>{tooltip}</span>}
  </span>;
}
