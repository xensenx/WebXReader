import { Layers } from 'lucide-react';
import { useMemo, type ImgHTMLAttributes } from 'react';
import { getBookCoverSources, type BookCover } from '../../assets/covers/default-book-cover';
import { CoverImage } from '../library/BookCoverImage';
import { validSeriesCover } from '../../features/series/series';
import styles from './SeriesView.module.css';

interface SeriesCoverProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'onError'> {
  customCover?: string;
  firstVolume?: BookCover;
  decorative?: boolean;
}

export function SeriesCover({ customCover, firstVolume, decorative, className, ...props }: SeriesCoverProps) {
  const fallback = firstVolume ? getBookCoverSources(firstVolume) : [];
  const safeCover = useMemo(() => validSeriesCover(customCover), [customCover]);
  const sources = safeCover ? [safeCover, ...fallback.filter((source) => source !== safeCover)] : fallback;
  const placeholder = decorative ? null : <div className={`${className ?? ''} ${styles.coverFallback}`} aria-hidden="true"><Layers size={28} /></div>;

  return <CoverImage key={JSON.stringify(sources)} sources={sources} placeholder={placeholder} className={className} {...props} />;
}
