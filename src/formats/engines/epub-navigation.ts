import { documentFragmentId, resolveEpubPackagePath } from '../../core/security/url-policy';
import type { EpubResourceBook } from './EpubReader';

export function epubSpineDestination(book: EpubResourceBook, current: string, href: string): string | undefined {
  if (href.startsWith('#')) return current + href;
  const path = resolveEpubPackagePath(href, current);
  if (!path) return undefined;
  let destination: string | undefined;
  book.spine.each((section: { href: string }) => {
    if (resolveEpubPackagePath(section.href) === path && !destination) destination = section.href;
  });
  const hashIndex = href.indexOf('#');
  return destination && destination + (hashIndex >= 0 ? href.slice(hashIndex) : '');
}

export function measureEpubFragments(
  container: HTMLElement,
  columnWidth: number,
  columnCount: number,
): ReadonlyMap<string, number> {
  const fragments = new Map<string, number>();
  const left = container.getBoundingClientRect().left;
  for (const element of container.querySelectorAll('[id]')) {
    if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml' || fragments.has(element.id)) continue;
    const column = Math.floor((element.getBoundingClientRect().left - left) / columnWidth);
    fragments.set(element.id, Math.min(columnCount - 1, Math.max(0, column)));
  }
  return fragments;
}

type EpubLinkPage = {
  sectionHref: string;
  sectionIndex: number;
  columnPageIndex: number;
  fragments?: ReadonlyMap<string, number>;
};

export function epubLinkPage(pages: readonly EpubLinkPage[], index: number, href: string): number {
  const current = pages[index];
  if (!current) return -1;
  const hashIndex = href.indexOf('#');
  const hash = hashIndex >= 0 ? href.slice(hashIndex) : '';
  const path = href.startsWith('#') ? undefined : resolveEpubPackagePath(href, current.sectionHref);
  if (!href.startsWith('#') && !path) return -1;
  const first = pages.findIndex((page) => path
    ? resolveEpubPackagePath(page.sectionHref) === path
    : page.sectionIndex === current.sectionIndex);
  if (first < 0) return -1;
  const column = pages[first].fragments?.get(documentFragmentId(hash));
  if (column === undefined) return path ? first : index;
  return pages.findIndex((page) =>
    page.sectionIndex === pages[first].sectionIndex && page.columnPageIndex === column);
}
