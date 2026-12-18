import { ChevronRight } from 'lucide-react';
import { Link } from 'react-router-dom';
import styles from './ShelfBreadcrumb.module.css';

interface ShelfBreadcrumbProps {
  shelfName: string;
  onNavigateRoot?: () => void;
  privateRoot?: () => void;
}

export function ShelfBreadcrumb({ shelfName, onNavigateRoot, privateRoot }: ShelfBreadcrumbProps) {
  return (
    <nav className={styles.breadcrumb} aria-label="Library location">
      {privateRoot ? <button type="button" className={styles.rootLink} onClick={() => { onNavigateRoot?.(); privateRoot(); }}>Library</button> : <Link className={styles.rootLink} to="/" onClick={onNavigateRoot}>
        Library
      </Link>}
      <ChevronRight size={16} className={styles.separator} aria-hidden="true" />
      <h1 className={styles.current} dir="auto" aria-current="page" title={shelfName}>
        {shelfName}
      </h1>
    </nav>
  );
}
