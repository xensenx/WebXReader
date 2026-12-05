import { memo } from 'react';
import { findReaderFragment, handleReaderLink } from '../../core/security/reader-links';

interface ChapterBodyProps {
  className: string;
  html: string;
  preserveAlignment: boolean;
}

export const ChapterBody = memo(function ChapterBody({ className, html, preserveAlignment }: ChapterBodyProps) {
  return (
    <div
      className={className}
      data-chapter-body="true"
      data-rtf-preserve-align={preserveAlignment ? 'true' : 'false'}
      onClick={(event) => handleReaderLink(event, (href) => {
        const hashIndex = href.indexOf('#');
        if (hashIndex < 0) return;
        const hash = href.slice(hashIndex);
        const chapter = event.currentTarget;
        const viewport = chapter.closest('[data-reader-viewport]');
        const target = findReaderFragment(chapter, hash) ??
          Array.from(viewport?.querySelectorAll('[data-chapter-body]') ?? [])
            .map((body) => findReaderFragment(body, hash)).find(Boolean);
        target?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      })}
      onAuxClick={(event) => handleReaderLink(event)}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});
